/**
 * The runner: execute a script file (or function) and return its return value.
 *
 * A script is an ordinary ES module exporting `default async function (w) { ... }`; it receives
 * the api object `{ agent, parallel, pipeline, judge, rank, match, args }` (see `Workflow`) and
 * whatever it returns is run()'s result. Two model seams: `backend` writes (agent), `judge`
 * decides (judge/rank/match); when no judge is given, the backend emulates one through structured
 * output. There is no sandbox: the script is trusted code running in-process with real stack
 * traces and a debugger that works (see README — node:vm is not a security boundary, so it
 * bought nothing but bare-realm footguns). Determinism guards are installed for the duration:
 * Math.random(), Date.now(), bare Date() and argless new Date() throw; new Date(x) works.
 */

import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { installDeterminismGuards } from "./determinism.ts";
import { Journal } from "./journal.ts";
import { llmJudge } from "./judges/llm.ts";
import { makeApi } from "./primitives.ts";
import type { Backend, CallReport, Judge, Script } from "./types.ts";

export interface RunOptions<Args = unknown> {
  /** Writes: the model call behind `agent`. Required. */
  backend: Backend;
  /** Decides: Jev's `judge` (`heddle/judges/jev`), or omit to emulate one over the backend (`llmJudge`). */
  judge?: Judge;
  /** JSONL journal; omit to journal nothing. */
  journalPath?: string;
  /** Replay cached successes from the journal at `journalPath`. */
  resume?: boolean;
  /** Aborts at the next model-call boundary and in-flight requests; the run rejects with AbortError. */
  signal?: AbortSignal;
  /** Ends the run when it makes more live model calls than this, agents and judgments together. */
  maxAgents?: number;
  /**
   * Ends the run when its live calls have cost this much. Every call must report a cost (an
   * OpenRouter receipt, or a judge given its rate), or the run fails rather than guess. Calls in
   * flight when it is reached are cut off, and may still be billed.
   */
  maxUsd?: number;
  /**
   * The most model calls in flight. Omit it for heddle's own backends and judges: they find what
   * the provider sustains. Any other backend gets a ceiling from the CPU count, 16 at most.
   */
  concurrency?: number;
  /** Passed through to the script verbatim as `w.args`. */
  args?: Args;
  /**
   * Observes every settled model call, live or replayed, with its metered usage — the cost
   * readout. Called from the issuing call's async context, so AsyncLocalStorage set around a
   * script stage attributes the call to it. A throw here fails the run rather than the call.
   * A call cut short by `signal` is not reported.
   */
  onCall?: (call: CallReport) => void;
}

/** No ceiling when both seams pace themselves; else a cautious one, as nothing else holds back. */
function defaultConcurrency(backend: Backend, judge: Judge): number {
  if (backend.paced && judge.paced) return Number.POSITIVE_INFINITY;
  return Math.max(1, Math.min(16, availableParallelism() - 2));
}

/**
 * Run a script. Given a path, the module's default export is the script and the result is
 * `unknown`; given the function itself (handy in tests), the result is whatever it returns.
 */
export function run(script: string, options: RunOptions): Promise<unknown>;
export function run<Args, Result>(
  script: Script<Args, Result>,
  options: RunOptions<Args>,
): Promise<Result>;
export async function run(
  script: string | Script<unknown, unknown>,
  options: RunOptions,
): Promise<unknown> {
  const { backend, judge, maxUsd } = options ?? {};
  if (typeof backend !== "function") {
    throw new TypeError("run(script, {backend}): backend is required and must be a function");
  }
  if (judge !== undefined && typeof judge !== "function") {
    throw new TypeError("run(script, {judge}): judge must be a function when given");
  }
  if (maxUsd !== undefined && !(maxUsd > 0)) {
    throw new TypeError("run(script, {maxUsd}): maxUsd must be a positive number of dollars");
  }
  const decider = judge ?? llmJudge(backend);
  const stop = new AbortController();
  const journal = new Journal(options.journalPath ?? null, { resume: options.resume ?? false });
  const api = makeApi({
    backend,
    judge: decider,
    journal,
    signal: options.signal,
    stop,
    maxAgents: options.maxAgents,
    maxUsd,
    concurrency: options.concurrency ?? defaultConcurrency(backend, decider),
    args: options.args,
    onCall: options.onCall,
  });
  let entry: unknown = script;
  if (typeof script === "string") {
    const module: { default?: unknown } = await import(pathToFileURL(resolve(script)).href);
    entry = module.default;
  }
  if (typeof entry !== "function") {
    throw new TypeError("a heddle script must `export default async function (w) { ... }`");
  }
  const restore = installDeterminismGuards();
  try {
    const result = await (entry as Script)(api);
    // A script that caught the error that ended its run still has no complete result.
    stop.signal.throwIfAborted();
    return result;
  } finally {
    restore();
  }
}
