import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runEndingError } from "../src/errors.ts";
import { run, type Backend, type Usage, type Workflow } from "../src/index.ts";

const usage = (usd?: number): Usage => ({
  model: "m",
  inputTokens: 1,
  outputTokens: 1,
  ...(usd === undefined ? {} : { cost: { usd, source: "provider" as const } }),
});

/** Echoes after a tick, reporting `usd` per call, and records what was asked. */
function meteredBackend(usd?: number, paced = false) {
  const asked: string[] = [];
  const seen = { inFlight: 0, peak: 0 };
  const call: Backend = async ({ prompt, meter }) => {
    asked.push(prompt);
    seen.inFlight += 1;
    seen.peak = Math.max(seen.peak, seen.inFlight);
    await new Promise((resolveTick) => setTimeout(resolveTick, 1));
    seen.inFlight -= 1;
    meter?.(usage(usd));
    return `echo:${prompt}`;
  };
  return { backend: Object.assign(call, { paced }), asked, seen };
}

const fanOut = (count: number) => (w: Workflow) =>
  w.parallel(Array.from({ length: count }, (_, i) => () => w.agent(`call ${i}`)));

const scratchJournal = () => join(mkdtempSync(join(tmpdir(), "heddle-limits-run-")), "run.jsonl");

describe("no limit by default", () => {
  it("runs 1,200 calls without dropping any to null", async () => {
    const results = await run(fanOut(1200), { backend: meteredBackend().backend });
    expect(results).toHaveLength(1200);
    expect(results).not.toContain(null);
  });

  it("gives every call its own abort signal, so a large fan-out never piles onto one", async () => {
    const signals = new Set<AbortSignal | undefined>();
    const backend: Backend = async ({ signal }) => signals.add(signal);
    await run(fanOut(50), { backend });
    expect(signals.size).toBe(50);
    expect(signals).not.toContain(undefined);
  });

  it("leaves a paced backend to itself, and holds back one that is not", async () => {
    const paced = meteredBackend(undefined, true);
    await run(fanOut(100), { backend: paced.backend });
    expect(paced.seen.peak).toBe(100);
    const plain = meteredBackend();
    await run(fanOut(100), { backend: plain.backend });
    expect(plain.seen.peak).toBeLessThanOrEqual(16);
  });
});

describe("a limit that is reached ends the run, never a null", () => {
  it("maxAgents, inside parallel", async () => {
    const { backend, asked } = meteredBackend();
    await expect(run(fanOut(10), { backend, maxAgents: 4 })).rejects.toThrow(/cap reached/);
    expect(asked.length).toBeLessThanOrEqual(4);
  });

  it("maxUsd, keeping what was paid for so a resume can go on", async () => {
    const journalPath = scratchJournal();
    const first = meteredBackend(0.01);
    const spent = run(fanOut(20), {
      backend: first.backend, journalPath, concurrency: 1, maxUsd: 0.045,
    });
    await expect(spent).rejects.toThrow(/spend limit reached: \$0\.0500 of maxUsd \$0\.045/);
    expect(first.asked).toHaveLength(5);

    const second = meteredBackend(0.01);
    const results = await run(fanOut(20), {
      backend: second.backend, journalPath, resume: true, maxUsd: 1,
    });
    expect(results).not.toContain(null);
    expect(second.asked).toHaveLength(15);
  });

  it("maxUsd with a call that reports no cost, rather than counting it as free", async () => {
    const { backend } = meteredBackend();
    await expect(run(fanOut(2), { backend, maxUsd: 1 })).rejects.toThrow(/m reported no cost/);
    const unmetered: Backend = async () => "ok";
    await expect(run(fanOut(2), { backend: unmetered, maxUsd: 1 })).rejects.toThrow(/no usage/);
    await expect(run(fanOut(2), { backend, maxUsd: 0 })).rejects.toThrow(TypeError);
  });

  it("an account out of credit, stopping the calls still queued", async () => {
    const journalPath = scratchJournal();
    const backend = vi.fn<Backend>(async () => {
      throw runEndingError("OutOfCreditError", "out of credit: 402");
    });
    const broke = run(fanOut(50), { backend, journalPath, concurrency: 1 });
    await expect(broke).rejects.toThrow(/out of credit/);
    expect(backend).toHaveBeenCalledTimes(1);
    expect(readFileSync(journalPath, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("even when the script catches the error", async () => {
    const script = async (w: Workflow) => {
      try {
        for (let i = 0; i < 10; i += 1) await w.agent(`call ${i}`);
      } catch {
        return "looks finished";
      }
      return "finished";
    };
    const { backend } = meteredBackend();
    await expect(run(script, { backend, maxAgents: 3 })).rejects.toThrow(/cap reached/);
  });
});
