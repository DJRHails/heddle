import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { LanguageModelV4, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { aiSdkBackend } from "../src/backends/ai-sdk.ts";
import { limitsPath } from "../src/backends/saved-limits.ts";
import {
  run as start,
  type Backend,
  type Judge,
  type RunOptions,
  type Script,
  type Workflow,
} from "../src/index.ts";

/** Run a script with the clock turned as fast as its timers allow, so no backoff is waited out. */
async function run<Result>(script: Script<unknown, Result>, options: RunOptions): Promise<Result> {
  const [settled] = await Promise.all([
    Promise.allSettled([start(script, options)]),
    vi.runAllTimersAsync(),
  ]);
  if (settled[0].status === "rejected") throw settled[0].reason;
  return settled[0].value;
}

const nap = (ms: number) => new Promise((resolveNap) => setTimeout(resolveNap, ms));

const fanOut = (count: number, model?: string) => (w: Workflow) =>
  w.parallel(Array.from({ length: count }, (_, i) => () => w.agent(`call ${i}`, { model })));

function saveLimits(limits: Record<string, number>): void {
  mkdirSync(dirname(limitsPath()), { recursive: true });
  const saved = Object.entries(limits).map(([lane, limit]) => [lane, { limit, at: Date.now() }]);
  writeFileSync(limitsPath(), JSON.stringify(Object.fromEntries(saved)));
}

/** A provider that serves `capacity` at once, turning the rest away with whatever `reject` makes. */
function provider(capacity: number, reject = () => new Error("HTTP 429 for m: slow down")) {
  const seen = { inFlight: 0, peak: 0, rejected: 0 };
  const serve = async () => {
    if (seen.inFlight >= capacity) {
      seen.rejected += 1;
      throw reject();
    }
    seen.inFlight += 1;
    seen.peak = Math.max(seen.peak, seen.inFlight);
    await nap(10);
    seen.inFlight -= 1;
    return "ok";
  };
  return { seen, serve };
}

/** heddle's own backend over a model that answers with `reply`. */
function ownBackend(reply: (prompt: string) => Promise<unknown>): Backend {
  const languageModel = (modelId: string) =>
    ({
      specificationVersion: "v4",
      provider: "stub.chat",
      modelId,
      supportedUrls: {},
      doGenerate: async ({ prompt }) => {
        await reply(JSON.stringify(prompt));
        return {
          content: [{ type: "text", text: "ok" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          warnings: [],
        } as unknown as LanguageModelV4GenerateResult;
      },
    }) as Partial<LanguageModelV4> as LanguageModelV4;
  return aiSdkBackend({ provider: { languageModel }, defaultModel: "m" });
}

beforeEach(() => {
  // Not Date: a run swaps in a guarded Date of its own, and restoring both leaves neither.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubEnv("XDG_CACHE_HOME", mkdtempSync(join(tmpdir(), "heddle-paced-")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("a backend or judge heddle did not write", () => {
  it("is taken up to what its provider sustains, with no rejected call lost", async () => {
    const { seen, serve } = provider(60);
    const results = await run(fanOut(600), { backend: serve });
    expect(results).not.toContain(null);
    expect(seen.peak).toBeGreaterThan(30);
    expect(seen.rejected).toBeGreaterThan(0);
  });

  it("starts from the limit its model sustained last time", async () => {
    saveLimits({ "custom/m": 100 });
    const { seen, serve } = provider(1000);
    await run(fanOut(80, "m"), { backend: serve });
    expect(seen.peak).toBeGreaterThan(70);
  });

  it("has that limit saved when it names its model", async () => {
    await run(fanOut(600, "m"), { backend: provider(60).serve });
    const saved = JSON.parse(readFileSync(limitsPath(), "utf8")) as Record<string, unknown>;
    expect(Object.keys(saved)).toEqual(["custom/m"]);
  });

  it("is paced as a judge too", async () => {
    const { seen, serve } = provider(60);
    const judge: Judge = async ({ questions }) => {
      await serve();
      const answers = Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.5 }]);
      return { answers: Object.fromEntries(answers) };
    };
    const items = Array.from({ length: 600 }, (_, i) => i);
    const backend: Backend = async () => "unused";
    const { unscored } = await run((w) => w.rank(items, { even: "Even." }), { backend, judge });
    expect(unscored).toEqual([]);
    expect(seen.peak).toBeGreaterThan(30);
  });

  it("shares one limit between agent and the judge emulated over it", async () => {
    let started = 0;
    const backend: Backend = () => {
      started += 1;
      return new Promise(() => {}); // never answers, so only the cold start's 8 go out
    };
    const stop = new AbortController();
    const items = Array.from({ length: 20 }, (_, i) => i);
    const script = (w: Workflow) =>
      Promise.all([fanOut(20)(w), w.rank(items, { even: "Even." })]);
    setTimeout(() => stop.abort(), 20);
    const running = run(script, { backend, signal: stop.signal });
    await expect(running).rejects.toThrow(/aborted/);
    expect(started).toBe(8);
  });

  it.each([
    ["status and headers", { status: 429, headers: new Headers({ "retry-after-ms": "1" }) }],
    ["statusCode", { statusCode: 503 }],
    ["a cause", { cause: Object.assign(new Error("inner"), { status: 529 }) }],
    ["its message", { message: "OpenRouter HTTP 429 for m: slow down" }],
  ])("is sent again after a rate limit given by %s", async (_, fields) => {
    let calls = 0;
    const backend: Backend = async () => {
      calls += 1;
      if (calls <= 2) throw Object.assign(new Error("rejected"), fields);
      return "ok";
    };
    expect(await run((w) => w.agent("hi"), { backend })).toBe("ok");
    expect(calls).toBe(3);
  });

  it.each(["HTTP 500 for m", "could not parse the model's reply: HTTP 429 means slow down"])(
    "keeps its own say over any other failure: %s",
    async (message) => {
      const backend = vi.fn<Backend>().mockRejectedValue(new Error(message));
      expect(await run((w) => w.agent("hi"), { backend })).toBeNull();
      expect(backend).toHaveBeenCalledTimes(1);
    },
  );

  it("ends the run when its account is empty", async () => {
    const backend = vi.fn<Backend>().mockRejectedValue(new Error("HTTP 402: add credit"));
    await expect(run(fanOut(50), { backend })).rejects.toThrow(/out of credit/);
  });
});

describe("a backend with a pacer of its own", () => {
  it.each([
    ["itself", (backend: Backend) => backend],
    ["wrapped in a function", (backend: Backend): Backend => (request) => backend(request)],
  ])("is not held back by a second one: %s", async (_, wrap) => {
    saveLimits({ "stub.chat/m": 100 });
    const { seen, serve } = provider(1000);
    await run(fanOut(80), { backend: wrap(ownBackend(serve)) });
    expect(seen.peak).toBeGreaterThan(70);
  });

  it("does not hold up other calls while questions wait for their shared text", async () => {
    const chapter = "x".repeat(5000);
    let release = () => {};
    const others = new Promise<void>((resolveOthers) => (release = resolveOthers));
    const backend = ownBackend((prompt) => (prompt.includes(chapter) ? others : nap(1)));
    const script = async (w: Workflow) => {
      const ask = (i: number) => () => w.agent(`question ${i}`, { prefix: chapter });
      const questions = w.parallel(Array.from({ length: 20 }, (_, i) => ask(i)));
      await fanOut(20)(w);
      release();
      return questions;
    };
    expect(await run(script, { backend })).not.toContain(null);
  });
});
