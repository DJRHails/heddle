import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type Failure, Pacer } from "../src/backends/pacer.ts";
import { limitsPath } from "../src/backends/saved-limits.ts";
import { classifyHttp } from "../src/backends/transport.ts";

/** A failed reply; the pacer only ever sees what `failureOf` makes of it. */
class Rejection extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.kind);
    this.failure = failure;
  }
}

const failureOf = (error: unknown): Failure => (error as Rejection).failure;
const nap = (ms: number) => new Promise((resolveNap) => setTimeout(resolveNap, ms));
const LATENCY_MS = 1000;

function send(pacer: Pacer, attempt: () => Promise<unknown>, signal?: AbortSignal) {
  return pacer.send({ attempt, failureOf, work: () => 1, signal });
}

/** Send `count` requests at once and run the clock until they settle; how long that took. */
async function sendAll(pacer: Pacer, count: number, attempt: () => Promise<unknown>) {
  const started = performance.now();
  let elapsedMs = Number.NaN;
  const sent = Promise.allSettled(Array.from({ length: count }, () => send(pacer, attempt)));
  void sent.then(() => (elapsedMs = performance.now() - started));
  await vi.runAllTimersAsync();
  const failed = (await sent).filter((outcome) => outcome.status === "rejected").length;
  return { failed, seconds: elapsedMs / 1000 };
}

/** Serves up to `capacity` at once and rejects the rest quickly. */
function hardCap(capacity: number) {
  const seen = { inFlight: 0, peak: 0, rejected: 0 };
  const attempt = async () => {
    if (seen.inFlight >= capacity) {
      seen.rejected += 1;
      await nap(50);
      throw new Rejection({ kind: "throttled" });
    }
    seen.inFlight += 1;
    seen.peak = Math.max(seen.peak, seen.inFlight);
    await nap(LATENCY_MS);
    seen.inFlight -= 1;
  };
  return { seen, attempt };
}

/** Refills `perSecond` up to `burst`, and asks a rejected caller to wait a second. */
function tokenBucket(perSecond: number, burst: number) {
  let level = burst;
  let served = 0;
  let filledAt = performance.now();
  return async () => {
    const now = performance.now();
    level = Math.min(burst, level + ((now - filledAt) / 1000) * perSecond);
    filledAt = now;
    if (level < 1) {
      await nap(50);
      throw new Rejection({ kind: "throttled", retryAfterMs: 1000 });
    }
    level -= 1;
    served += 1;
    await nap(LATENCY_MS / 2 + ((served * 617) % LATENCY_MS)); // varied, or all move in step
  };
}

beforeEach(() => {
  vi.stubEnv("XDG_CACHE_HOME", mkdtempSync(join(tmpdir(), "heddle-limits-")));
  vi.useFakeTimers({ loopLimit: 100_000 }); // the longest test sends 12,000 requests
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("finding the limit", () => {
  it("climbs to a hard cap, stays near it, and loses nothing", async () => {
    const { seen, attempt } = hardCap(50);
    const { failed, seconds } = await sendAll(new Pacer("lane"), 1000, attempt);
    expect(failed).toBe(0);
    expect(seen.peak).toBe(50);
    expect(seen.rejected).toBeLessThan(100);
    expect(seconds).toBeLessThan(35); // 20 s is the cap run flat out; 8 at a time takes 125 s
  });

  it("stops climbing when a provider queues instead of rejecting, and stays close to it", async () => {
    let busy = 0;
    let sent = 0;
    const peaks = [0, 0]; // the first climb, then everything after it, re-tests included
    let inFlight = 0;
    const queue: Array<() => void> = [];
    const attempt = async () => {
      inFlight += 1;
      sent += 1;
      const phase = sent <= 2000 ? 0 : 1;
      peaks[phase] = Math.max(peaks[phase] ?? 0, inFlight);
      if (busy < 20) busy += 1;
      else await new Promise<void>((resolveTurn) => queue.push(resolveTurn));
      await nap(LATENCY_MS);
      const next = queue.shift();
      if (next) next();
      else busy -= 1;
      inFlight -= 1;
    };
    const { failed } = await sendAll(new Pacer("lane"), 12_000, attempt);
    expect(failed).toBe(0);
    expect(peaks[0]).toBeLessThan(300);
    expect(peaks[1]).toBeLessThan(150);
  });

  it.each([{ burst: 100 }, { burst: 20 }])(
    "keeps up with a token bucket whose burst is $burst",
    async ({ burst }) => {
      const { failed, seconds } = await sendAll(new Pacer("lane"), 1500, tokenBucket(100, burst));
      expect(failed).toBe(0);
      expect(seconds).toBeLessThan(40); // 15 s at the refill rate
    },
  );

  it("does not grow while nothing is waiting for room", async () => {
    const pacer = new Pacer("lane");
    for (let round = 0; round < 10; round += 1) await sendAll(pacer, 8, () => nap(LATENCY_MS));
    expect(pacer.limit).toBeLessThanOrEqual(16);
  });
});

describe("a request that goes through a pacer of its own", () => {
  it("is not sent again by the outer one once the inner one gives up", async () => {
    const attempt = vi.fn(async () => {
      throw new Rejection({ kind: "permanent" });
    });
    const outer = new Pacer("outer").send({
      attempt: () => send(new Pacer("inner"), attempt),
      failureOf: () => ({ kind: "throttled" }),
      work: () => 1,
      signal: undefined,
    });
    await expect(outer).rejects.toThrow("permanent");
    expect(attempt).toHaveBeenCalledTimes(1);
  });
});

describe("a request that fails", () => {
  it("is sent again after being throttled, more often than it has retries", async () => {
    let attempts = 0;
    const attempt = async () => {
      attempts += 1;
      if (attempts <= 6) throw new Rejection({ kind: "throttled" });
    };
    expect((await sendAll(new Pacer("lane"), 1, attempt)).failed).toBe(0);
    expect(attempts).toBe(7);
  });

  it("waits as long as Retry-After asks, and holds other requests back too", async () => {
    const pacer = new Pacer("lane");
    const at: number[] = [];
    const started = performance.now();
    const attempt = async () => {
      at.push(performance.now() - started);
      if (at.length === 1) throw new Rejection({ kind: "throttled", retryAfterMs: 5000 });
    };
    const first = send(pacer, attempt);
    await vi.advanceTimersByTimeAsync(100);
    const second = send(pacer, attempt);
    await vi.runAllTimersAsync();
    await Promise.all([first, second]);
    expect(at).toHaveLength(3);
    expect(Math.min(...at.slice(1))).toBeGreaterThanOrEqual(5000);
  });

  it("is retried three times when transient, then fails", async () => {
    const attempt = vi.fn(async () => {
      throw new Rejection({ kind: "transient" });
    });
    expect((await sendAll(new Pacer("lane"), 1, attempt)).failed).toBe(1);
    expect(attempt).toHaveBeenCalledTimes(4);
  });

  it("ends the run at once when the account is out of credit", async () => {
    const attempt = vi.fn(async () => {
      throw new Rejection({ kind: "out-of-credit" });
    });
    await expect(send(new Pacer("lane"), attempt)).rejects.toMatchObject({
      name: "OutOfCreditError",
    });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("ends the run when the provider asks for hours, or rejects everything for ten minutes", async () => {
    const hours = async () => {
      throw new Rejection({ kind: "throttled", retryAfterMs: 6 * 3600 * 1000 });
    };
    await expect(send(new Pacer("daily"), hours)).rejects.toMatchObject({ name: "ThrottledError" });

    const down = async () => {
      throw new Rejection({ kind: "throttled" });
    };
    const stuck = expect(send(new Pacer("down"), down)).rejects.toThrow(
      /down rejected every request for 1\d minutes/,
    );
    await vi.runAllTimersAsync();
    await stuck;
  });

  it("leaves the queue when aborted, unsent", async () => {
    const pacer = new Pacer("lane");
    const attempt = vi.fn(() => nap(LATENCY_MS));
    const controller = new AbortController();
    const running = Array.from({ length: 8 }, () => send(pacer, attempt));
    const queued = expect(send(pacer, attempt, controller.signal)).rejects.toThrow(/aborted/);
    controller.abort();
    await queued;
    await vi.runAllTimersAsync();
    await Promise.all(running);
    expect(attempt).toHaveBeenCalledTimes(8);
  });
});

describe("saved limits", () => {
  const WEEK_MS = 7 * 24 * 3600 * 1000;

  it("start the next run near what the last one sustained, and fade with age", async () => {
    await sendAll(new Pacer("lane"), 1000, hardCap(50).attempt);
    const saved = JSON.parse(readFileSync(limitsPath(), "utf8")).lane.limit;
    expect(saved).toBeGreaterThan(35);
    expect(saved).toBeLessThan(60);
    expect(new Pacer("lane").limit).toBe(Math.floor(saved * 0.8));
    expect(new Pacer("another lane").limit).toBe(8);
    const aWeekOld = { lane: { limit: saved, at: Date.now() - WEEK_MS } };
    writeFileSync(limitsPath(), JSON.stringify(aWeekOld));
    expect(new Pacer("lane").limit).toBe(Math.floor(saved * 0.4));
  });

  it("survive a run too short to learn a better one", async () => {
    await sendAll(new Pacer("lane"), 1000, hardCap(50).attempt);
    const start = new Pacer("lane").limit;
    await sendAll(new Pacer("lane"), start * 3 + 5, () => nap(LATENCY_MS)); // one full round
    expect(new Pacer("lane").limit).toBeGreaterThanOrEqual(start);
  });

  it("keep the limit from before an outage", async () => {
    const { attempt } = hardCap(50);
    const started = performance.now();
    const failing = async () => {
      const elapsed = performance.now() - started;
      if (elapsed > 10_000 && elapsed < 40_000) throw new Rejection({ kind: "throttled" });
      return attempt();
    };
    expect((await sendAll(new Pacer("lane"), 700, failing)).failed).toBe(0);
    expect(JSON.parse(readFileSync(limitsPath(), "utf8")).lane.limit).toBeGreaterThan(20);
  });

  it("that cannot be read are a warning and a cold start", () => {
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    mkdirSync(dirname(limitsPath()), { recursive: true });
    writeFileSync(limitsPath(), "{ half a fi");
    expect(new Pacer("lane").limit).toBe(8);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/could not read .*limits\.json/));
  });
});

describe("classifyHttp", () => {
  const classify = (status: number | undefined, body = "", headers = {}, retryable = false) =>
    classifyHttp({ status, body, headers, retryable });

  it("tells a rate limit from a fault, an empty account and a bad request", () => {
    for (const status of [429, 503, 529]) expect(classify(status).kind).toBe("throttled");
    for (const status of [408, 500, 502, 504]) expect(classify(status).kind).toBe("transient");
    for (const status of [400, 401, 422]) expect(classify(status).kind).toBe("permanent");
    expect(classify(undefined, "socket closed", {}, true).kind).toBe("transient");
    expect(classify(402).kind).toBe("out-of-credit");
    expect(classify(429, '{"code":"insufficient_quota"}').kind).toBe("out-of-credit");
    expect(classify(400, "Your credit balance is too low").kind).toBe("out-of-credit");
    expect(classify(403, "Key limit exceeded (total limit)").kind).toBe("out-of-credit");
  });

  it("reads Retry-After as seconds, a date, or milliseconds", () => {
    const wait = (headers: Record<string, string>) => classify(429, "", headers);
    expect(wait({ "retry-after": "2" })).toEqual({ kind: "throttled", retryAfterMs: 2000 });
    expect(wait({ "retry-after-ms": "250" })).toEqual({ kind: "throttled", retryAfterMs: 250 });
    const inTenSeconds = new Date(Date.now() + 10_000).toUTCString();
    expect(wait({ "retry-after": inTenSeconds })).toMatchObject({ kind: "throttled" });
    expect(wait({ "retry-after": "soon" })).toEqual({ kind: "throttled", retryAfterMs: undefined });
  });
});
