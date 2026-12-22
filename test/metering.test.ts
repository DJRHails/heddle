import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { llmJudge } from "../src/judges/llm.ts";
import { run, type Backend, type CallReport, type Usage, type Workflow } from "../src/index.ts";

const USAGE: Usage = {
  model: "stub-model", inputTokens: 100, outputTokens: 7,
  provider: "router", stage: "review", requestId: "req-1",
  cost: { usd: 0.002, source: "provider", basis: "response receipt" },
};

const URGENT = { type: "noul", instructions: "It is urgent." } as const;

/** A backend that meters one fixed usage per call and echoes the prompt. */
const meteredBackend: Backend = async ({ prompt, meter }) => {
  meter?.(USAGE);
  return `echo:${prompt}`;
};

describe("usage metering", () => {
  it("journals each call's usage and reports it live, then replayed from the journal", async () => {
    const journalPath = join(mkdtempSync(join(tmpdir(), "heddle-meter-")), "run.jsonl");
    const script = async (w: Workflow) => w.agent("hello");

    const live: CallReport[] = [];
    await run(script, { backend: meteredBackend, journalPath, onCall: (c) => live.push(c) });
    expect(live).toEqual([{ kind: "agent", status: "ok", replayed: false, usage: [USAGE] }]);
    const entry = JSON.parse(readFileSync(journalPath, "utf8").trim()) as { usage: Usage[] };
    expect(entry.usage).toEqual([USAGE]);

    const replayed: CallReport[] = [];
    const never: Backend = async () => {
      throw new Error("a replayed call must not reach the backend");
    };
    await run(script, {
      backend: never,
      journalPath,
      resume: true,
      onCall: (c) => replayed.push(c),
    });
    expect(replayed).toEqual([{ kind: "agent", status: "ok", replayed: true, usage: [USAGE] }]);
  });

  it("reports a failed call's usage as an error, and meters judgments via llmJudge", async () => {
    const failing: Backend = async ({ meter, schema }) => {
      meter?.(USAGE);
      if (!schema) throw new Error("scripted failure");
      return { q: { yes: 0.9 } };
    };
    const reports: CallReport[] = [];
    const script = async (w: Workflow) => [await w.agent("doomed"), await w.judge("s", URGENT)];
    const result = await run(script, {
      backend: failing,
      judge: llmJudge(failing),
      onCall: (c) => reports.push(c),
    });
    expect(result).toEqual([null, { type: "noul", noul: 0.9 }]);
    expect(reports).toEqual([
      { kind: "agent", status: "error", replayed: false, usage: [USAGE] },
      { kind: "judge", status: "ok", replayed: false, usage: [USAGE] },
    ]);
  });

  it("an onCall that throws fails the run, without turning the call into a failure", async () => {
    const journalPath = join(mkdtempSync(join(tmpdir(), "heddle-meter-")), "run.jsonl");
    const reports: CallReport[] = [];
    const script = async (w: Workflow) =>
      w.pipeline(["a"], (item) => w.parallel([() => w.agent(String(item))]));
    const observer = (call: CallReport) => {
      reports.push(call);
      throw new Error("pricing lookup failed");
    };
    await expect(run(script, { backend: meteredBackend, journalPath, onCall: observer })).rejects
      .toThrow(/onCall threw: pricing lookup failed/);
    expect(reports.map((c) => c.status)).toEqual(["ok"]);
    const entries = readFileSync(journalPath, "utf8").trim().split("\n");
    expect(entries.map((line) => (JSON.parse(line) as { status: string }).status)).toEqual(["ok"]);
  });
});
