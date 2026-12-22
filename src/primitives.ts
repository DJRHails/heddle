/**
 * The primitives, bound to one run's scheduler.
 *
 * Generation:
 * - agent(prompt, opts) -> Promise<any>: one subagent call, over opts.prefix when it is given. Resolves the backend's result
 *   (structured object when opts.schema is set, final text otherwise), or null on terminal
 *   failure after the backend's bounded retries — a dead agent never kills a fan-out. Cached
 *   calls (same prompt + semantic opts, same occurrence) replay from the journal.
 * - parallel(thunks) -> Promise<array>: a barrier. Takes thunks, not promises — a promise is
 *   already running and cannot be throttled, so passing one is a loud TypeError. A thunk that
 *   throws resolves to null in the result array; the call itself never rejects (except abort).
 * - pipeline(items, ...stages) -> Promise<array>: NOT a barrier. Each item flows through all
 *   stages independently; item A can be in stage 3 while item B is in stage 1, so wall-clock is
 *   the slowest single chain. A stage that throws drops that item to null and skips its
 *   remaining stages. Stage callbacks receive (previous, originalItem, index).
 *
 * Memory (see contexts.ts):
 * - context(name, options) -> a context file: a leaf that rewrites its own live context across
 *   sequential steps. Each step is one agent call through the same scheduler, journaled with
 *   the context's name.
 *
 * Judgment (see decisions.ts for judge, rank and match):
 * - One judge request carries any number of typed questions about one state, answered with
 *   probabilities by the run's judge (Jev, or a text model emulating Jev's contract through
 *   structured output). Unlike agent(), a judgment that cannot be obtained THROWS: a script
 *   routes on the score, and there is no score that means "the call failed".
 *
 * Every model call — agent or judge — shares one scheduler: the journal (replay), the abort race,
 * the pacing (backends/paced.ts) and any limits the run was given (calls, spend, calls in
 * flight). An abort, a limit reached or a provider that has stopped serving ends the whole run: it
 * propagates through everything and stops the calls still queued, because none of them may read as
 * a null finding.
 */

import { paced } from "./backends/paced.ts";
import { makeContexts } from "./contexts.ts";
import { makeDecisions } from "./decisions.ts";
import { exemptFromGuards, realClock } from "./determinism.ts";
import {
  abortReason,
  CAP_ERROR,
  errorMessage,
  isAbortError,
  isFatal,
  isRunEnding,
  OBSERVER_ERROR,
  runEndingError,
  SPEND_ERROR,
} from "./errors.ts";
import { callKey, judgeKey, type Journal, type JournalRecord } from "./journal.ts";
import type {
  AgentOptions,
  AnswersFor,
  Backend,
  CallReport,
  Judge,
  Meter,
  Question,
  Stage,
  Thunk,
  Usage,
  Workflow,
} from "./types.ts";

export interface SchedulerOptions<Args> {
  backend: Backend;
  judge: Judge;
  journal: Journal;
  signal?: AbortSignal;
  /** Aborted here, with the reason, when something ends the run; `run()` rejects with it. */
  stop?: AbortController;
  maxAgents?: number;
  maxUsd?: number;
  concurrency?: number;
  args: Args;
  /** Observes every settled call, live or replayed (see `CallReport`). */
  onCall?: (call: CallReport) => void;
}

export function makeApi<Args>({
  backend,
  judge,
  journal,
  signal: callerSignal,
  stop = new AbortController(),
  maxAgents = Number.POSITIVE_INFINITY,
  maxUsd = Number.POSITIVE_INFINITY,
  concurrency = Number.POSITIVE_INFINITY,
  args,
  onCall,
}: SchedulerOptions<Args>): Workflow<Args> {
  const write = paced(backend);
  const decide = paced(judge, judge.model);
  const signal = callerSignal ? AbortSignal.any([callerSignal, stop.signal]) : stop.signal;
  let inFlight = 0;
  let launched = 0;
  let spentUsd = 0;
  const inFlightCalls = new Set<AbortController>();
  signal.addEventListener("abort", () => {
    for (const call of inFlightCalls) call.abort(abortReason(signal));
  });
  const waiters: Array<() => void> = [];

  function acquire(): Promise<void> {
    if (inFlight < concurrency) {
      inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolveWaiter) => waiters.push(resolveWaiter));
  }

  function release(): void {
    const next = waiters.shift();
    if (next) {
      next(); // the slot transfers; inFlight is unchanged
      return;
    }
    inFlight -= 1;
  }

  /**
   * Make one call with its own abort signal, rejecting at the abort rather than waiting for the
   * call to notice. Its own, because a signal gets slower with every listener on it and `fetch`
   * leaves one behind per request: 40,000 calls sharing the run's signal spent 30 s on that.
   */
  async function abortable<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const own = new AbortController();
    inFlightCalls.add(own);
    try {
      return await new Promise<T>((resolveCall, rejectCall) => {
        own.signal.addEventListener("abort", () => rejectCall(abortReason(own.signal)));
        Promise.resolve(call(own.signal)).then(resolveCall, rejectCall);
      });
    } finally {
      inFlightCalls.delete(own);
    }
  }

  /** End the run with `error`: every call queued or in flight rejects with it too. */
  function endRun(error: Error): Error {
    stop.abort(error);
    return error;
  }

  /** Count a live call's cost against `maxUsd`. The call that crosses it is already journaled. */
  function charge(usage: Usage[], status: "ok" | "error"): void {
    if (maxUsd === Number.POSITIVE_INFINITY) return;
    const unpriced = usage.find((entry) => entry.cost === undefined);
    if (unpriced || (status === "ok" && usage.length === 0)) {
      const what = unpriced ? `${unpriced.model} reported no cost` : "a call reported no usage";
      throw endRun(runEndingError(SPEND_ERROR, `maxUsd cannot be enforced: ${what}`));
    }
    for (const entry of usage) spentUsd += entry.cost?.usd ?? 0;
    if (spentUsd < maxUsd) return;
    const message = `spend limit reached: $${spentUsd.toFixed(4)} of maxUsd $${maxUsd}`;
    throw endRun(runEndingError(SPEND_ERROR, `${message} — resume with a higher limit to go on`));
  }

  /**
   * Settle one model call through the shared scheduler: replay from the journal when cached,
   * else enforce the limits, take a slot, run `call`, and journal the outcome. Rethrows failures
   * (journaled as status "error"); callers decide whether that becomes null or propagates.
   * `record` is the journal entry's descriptive part (what was asked, and of whom). `call`
   * receives the meter its provider requests report usage to; the usage is journaled with the
   * outcome and reported to `onCall`.
   */
  async function settle(
    key: string,
    record: JournalRecord,
    call: (meter: Meter, signal: AbortSignal) => Promise<unknown>,
  ): Promise<unknown> {
    const occurrence = journal.nextOccurrence(key);
    const cached = journal.replay(key, occurrence);
    if (cached !== undefined) {
      observe({ kind: record.kind, status: "ok", replayed: true, usage: cached.usage });
      return cached.result;
    }
    if (signal.aborted) throw abortReason(signal);
    launched += 1;
    if (launched > maxAgents) {
      throw endRun(runEndingError(CAP_ERROR, `model-call cap reached (maxAgents ${maxAgents})`));
    }
    await acquire();
    const started = realClock.now();
    const usage: Usage[] = [];
    const metered = () => (usage.length > 0 ? { usage } : {});
    let result: unknown;
    try {
      if (signal.aborted) throw abortReason(signal);
      const meter: Meter = (entry) => usage.push(entry);
      result = await abortable((own) => exemptFromGuards(() => call(meter, own)));
      journal.append({
        key,
        occurrence,
        ...record,
        status: "ok",
        result,
        ms: realClock.now() - started,
        ...metered(),
      });
    } catch (error) {
      // A call stopped from outside has no outcome of its own to record.
      if (!isAbortError(error) && error !== stop.signal.reason) {
        journal.append({
          key,
          occurrence,
          ...record,
          status: "error",
          error: errorMessage(error),
          ms: realClock.now() - started,
          ...metered(),
        });
        if (isRunEnding(error)) endRun(error);
        observe({ kind: record.kind, status: "error", replayed: false, usage });
        charge(usage, "error");
      }
      throw error;
    } finally {
      release();
    }
    observe({ kind: record.kind, status: "ok", replayed: false, usage });
    charge(usage, "ok");
    return result;
  }

  /** Report to `onCall`; an observer that throws is a caller bug, so it fails the run. */
  function observe(report: CallReport): void {
    try {
      onCall?.(report);
    } catch (error) {
      throw endRun(
        runEndingError(OBSERVER_ERROR, `onCall threw: ${errorMessage(error)}`, error),
      );
    }
  }

  function agent(prompt: string, { prefix, ...opts }: AgentOptions = {}): Promise<unknown> {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new TypeError("agent(prompt, opts): prompt must be a non-empty string");
    }
    if (prefix === undefined) return agentCall(prompt, opts, undefined);
    if (typeof prefix !== "string" || !prefix.trim()) {
      throw new TypeError("agent(prompt, {prefix}): prefix must be a non-empty string when given");
    }
    return agentCall(`${prefix}\n\n${prompt}`, opts, undefined, prefix);
  }

  /** One agent call, journaled with the context file it belongs to when it is a step. */
  async function agentCall(
    prompt: string,
    opts: AgentOptions,
    context: string | undefined,
    sharedPrefix?: string,
  ): Promise<unknown> {
    const record: JournalRecord = {
      kind: "agent",
      prompt,
      opts: { ...opts },
      ...(context === undefined ? {} : { context }),
    };
    try {
      return await settle(callKey(prompt, opts), record, (meter, own) =>
        write({ ...opts, prompt, sharedPrefix, signal: own, meter }),
      );
    } catch (error) {
      if (isFatal(error)) throw error;
      return null; // terminal failure: the caller filters; the journal has the story
    }
  }

  async function askJudge<Questions extends Record<string, Question>>(
    state: unknown,
    questions: Questions,
  ): Promise<AnswersFor<Questions>> {
    if (state === undefined) {
      throw new TypeError("a judgment needs a state to judge (a string or JSON value)");
    }
    const record: JournalRecord = { kind: "judge", state, questions, model: judge.model ?? null };
    const key = judgeKey(state, questions, judge.model);
    const response = (await settle(key, record, (meter, own) =>
      decide({ state, questions, signal: own, meter }),
    )) as { answers?: Record<string, { type?: string }> } | null | undefined;
    for (const [id, question] of Object.entries(questions)) {
      if (response?.answers?.[id]?.type === question.type) continue;
      const got = JSON.stringify(response?.answers?.[id]) ?? "nothing";
      throw new Error(
        `judge returned no ${question.type} answer for question "${id}" — got ${got.slice(0, 200)}`,
      );
    }
    return response?.answers as AnswersFor<Questions>;
  }

  async function parallel<T>(thunks: ReadonlyArray<Thunk<T>>): Promise<Array<Awaited<T> | null>> {
    if (!Array.isArray(thunks)) {
      throw new TypeError("parallel(thunks): expected an array of () => Promise");
    }
    for (const [index, thunk] of thunks.entries()) {
      if (typeof thunk === "function") continue;
      const promiseLike = thunk as { then?: unknown } | null;
      const hint =
        promiseLike && typeof promiseLike.then === "function"
          ? "item is a promise — already running and unthrottleable; wrap it: () => yourCall()"
          : `item is ${typeof thunk}`;
      throw new TypeError(
        `parallel takes thunks (() => Promise), not promises: ${hint} at index ${index}`,
      );
    }
    return Promise.all(
      thunks.map(async (thunk) => {
        try {
          return await thunk();
        } catch (error) {
          if (isFatal(error)) throw error;
          return null;
        }
      }),
    );
  }

  async function pipeline<A>(
    items: readonly A[],
    ...stages: Array<Stage<unknown, A, unknown>>
  ): Promise<unknown[]> {
    if (!Array.isArray(items)) {
      throw new TypeError("pipeline(items, ...stages): expected an array of items");
    }
    for (const stage of stages) {
      if (typeof stage !== "function") {
        throw new TypeError("pipeline stages must be functions (previous, item, index) => value");
      }
    }
    return Promise.all(
      items.map(async (item, index) => {
        let value: unknown = item;
        for (const stage of stages) {
          try {
            value = await stage(value, item, index);
          } catch (error) {
            if (isFatal(error)) throw error;
            return null; // this item is dropped; other items' chains are untouched
          }
        }
        return value;
      }),
    );
  }

  return {
    // The Workflow overloads say what the backend returns for each call shape (text without a
    // schema, the schema's payload with one, per-stage types through a pipeline); the
    // implementations only know `unknown`, so they are asserted into the declared shapes here.
    agent: agent as Workflow<Args>["agent"],
    parallel,
    pipeline: pipeline as Workflow<Args>["pipeline"],
    ...makeDecisions(askJudge),
    context: makeContexts(agentCall),
    args,
  };
}
