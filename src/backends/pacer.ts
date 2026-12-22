/**
 * The pacer: how many requests one provider gets at once, found by asking for more until it
 * objects. heddle's own backends send every request through one, schema re-asks and retries
 * included; for any other backend or judge a whole call is the request (paced.ts).
 *
 * - Climb: start near what worked last time (else 8) and add one per success, which doubles the
 *   limit each round trip.
 * - Throttled (429/503/529): cut the limit once per batch of rejections, pause all new requests
 *   for `Retry-After` or a jittered backoff, then reopen gradually, rejected ones first. A
 *   throttled request has not failed, so it costs none of its retries. After a cut the limit
 *   climbs back to where it was cut to, then grows 4% a round to find the edge again.
 * - Plateaued: some providers queue instead of rejecting (Jev does). When two doublings in a row
 *   bring less than 20% more output per second, go back to the limit that was as good and stay
 *   there for 5 rounds before trying again. Reply times are noisy, so this is sometimes wrong at
 *   small limits; the short stay is what makes that cheap.
 *
 * The limit grows only while requests are waiting for it; a quiet run teaches nothing.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import {
  abortReason,
  errorMessage,
  isAbortError,
  OUT_OF_CREDIT_ERROR,
  runEndingError,
  THROTTLED_ERROR,
} from "../errors.ts";
import { saveLimit, startingLimit } from "./saved-limits.ts";

export const MAX_TRANSPORT_RETRIES = 3;
/** A request's fixed cost, in output tokens: a rough figure, so short replies still count. */
export const REQUEST_OVERHEAD_TOKENS = 100;

const COLD_START = 8;
const FIRST_CUT = 0.7; // the climb overshoots by up to a doubling
const LATER_CUT = 0.85;
const GROWTH_PER_ROUND = 0.04;
const PLATEAU_GAIN = 1.2;
const PLATEAU_ROUNDS = 2;
const HOLD_ROUNDS = 5;
const BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
/** How long a provider may turn a request away before giving up on it. */
const THROTTLE_PATIENCE_MS = 10 * 60 * 1000;

/** What a failed request means for the ones after it. */
export type Failure =
  | { kind: "throttled"; retryAfterMs?: number }
  | { kind: "transient" }
  | { kind: "out-of-credit" }
  | { kind: "permanent" };

export interface PacedRequest<Reply> {
  attempt: () => Promise<Reply>;
  failureOf: (error: unknown) => Failure;
  /** The reply's size, so a stage of longer replies does not read as a slower provider. */
  work: (reply: Reply) => number;
  signal: AbortSignal | undefined;
  /** Go before the requests already queued. */
  ahead?: boolean;
}

/** A request's place among those in flight. */
class Slot {
  #held = true;
  readonly #onRelease: () => void;

  constructor(onRelease: () => void) {
    this.#onRelease = onRelease;
  }

  get held(): boolean {
    return this.#held;
  }

  release(): void {
    if (!this.#held) return;
    this.#held = false;
    this.#onRelease();
  }
}

/** The slot the running request holds, for a pacer inside it to give back. */
const enclosingSlot = new AsyncLocalStorage<Slot>();

/**
 * Give back the place the enclosing request holds in an outer pacer: from here on it waits on
 * something else that decides when requests go out. The outer pacer then learns nothing from it
 * and does not retry it.
 */
export function leaveOuterPacer(): void {
  enclosingSlot.getStore()?.release();
}

/** Successes measured together: as many as the limit when the round began, 5x that in a hold. */
interface Round {
  size: number;
  successes: number;
  /** Summed over the successes, each counted as it started. */
  inFlight: number;
  work: number;
  ms: number;
}

/** The best round of the climb so far, and how many rounds have failed to beat it. */
interface Climb {
  bestRate: number;
  bestLimit: number;
  flatRounds: number;
}

/** Full jitter: anywhere up to the exponential bound, so parallel runs do not retry in step. */
function backoffMs(failures: number): number {
  return Math.random() * Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** failures);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted) return rejectSleep(abortReason(signal));
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener("abort", onAbort);
  });
}

export class Pacer {
  readonly #lane: string | undefined;
  #limit: number;
  /** Below this the limit grows one per success; above it, 4% a round. Infinite in a climb. */
  #knownGood = Number.POSITIVE_INFINITY;
  #climb: Climb = { bestRate: 0, bestLimit: 0, flatRounds: 0 };
  #holding = false;
  /** The first replies back are the fast ones, so the first round flatters the provider. */
  #firstRound = true;
  #round: Round;
  #inFlight = 0;
  // Sets, not arrays: first-in-first-out, and an aborted request leaves in constant time.
  /** Go before `#waiting`: rejected requests, and those sent `ahead`. */
  readonly #ahead = new Set<() => void>();
  readonly #waiting = new Set<() => void>();
  #lastCut = Number.NEGATIVE_INFINITY;
  #cutsSinceSuccess = 0;
  #lastSuccess = Number.NEGATIVE_INFINITY;
  #pausedUntil = 0;
  /** Requests in flight when the last pause ended, while the pacer is still reopening from it. */
  #reopenedAt: number | undefined;
  #typicalMs = 0;
  #wake: NodeJS.Timeout | undefined;
  /** The last limit written; 0 is also a climb with nothing measured yet, so it is never written. */
  #saved = 0;

  /**
   * @param lane the provider and model, naming the saved limit this starts from and updates;
   *   without one it starts cold and saves nothing.
   */
  constructor(lane: string | undefined) {
    this.#lane = lane;
    const saved = lane === undefined ? undefined : startingLimit(lane);
    this.#limit = Math.max(COLD_START, saved ?? COLD_START);
    this.#round = this.#newRound();
  }

  /** Requests allowed in flight at this moment. */
  get limit(): number {
    return Math.floor(this.#limit);
  }

  /** Send one request when there is room, retrying it as its failures allow. */
  async send<Reply>(request: PacedRequest<Reply>): Promise<Reply> {
    const { attempt, failureOf, work, signal, ahead = false } = request;
    leaveOuterPacer();
    let retries = 0;
    let throttledSince: number | undefined;
    for (;;) {
      await this.#admit(signal, ahead || throttledSince !== undefined);
      const started = performance.now();
      const inFlight = this.#inFlight;
      const slot = new Slot(() => {
        this.#inFlight -= 1;
        this.#admitWaiting();
      });
      try {
        const reply = await enclosingSlot.run(slot, attempt);
        if (slot.held) this.#succeeded(started, inFlight, work(reply));
        return reply;
      } catch (error) {
        if (!slot.held || isAbortError(error) || signal?.aborted) throw error;
        const failure = failureOf(error);
        if (failure.kind === "permanent") throw error;
        if (failure.kind === "out-of-credit") {
          throw runEndingError(OUT_OF_CREDIT_ERROR, `out of credit: ${errorMessage(error)}`, error);
        }
        if (failure.kind === "throttled") {
          throttledSince ??= started;
          this.#throttled(started, failure.retryAfterMs);
          this.#giveUpIfStuck(throttledSince, failure.retryAfterMs, error);
          continue;
        }
        if (retries >= MAX_TRANSPORT_RETRIES) throw error;
      } finally {
        slot.release();
      }
      await sleep(backoffMs(retries), signal);
      retries += 1;
    }
  }

  #admit(signal: AbortSignal | undefined, ahead: boolean): Promise<void> {
    return new Promise((resolveAdmit, rejectAdmit) => {
      if (signal?.aborted) return rejectAdmit(abortReason(signal));
      const queue = ahead ? this.#ahead : this.#waiting;
      const onAbort = () => {
        queue.delete(enter);
        rejectAdmit(abortReason(signal));
      };
      const enter = () => {
        signal?.removeEventListener("abort", onAbort);
        resolveAdmit();
      };
      signal?.addEventListener("abort", onAbort);
      queue.add(enter);
      this.#admitWaiting();
    });
  }

  #admitWaiting(): void {
    if (this.#ahead.size + this.#waiting.size === 0) return;
    const pauseMs = this.#pausedUntil - performance.now();
    if (pauseMs > 0) return this.#wakeIn(pauseMs);
    const room = this.#room(-pauseMs);
    if (room < this.limit) this.#wakeIn(this.#typicalMs / this.limit);
    for (const queue of [this.#ahead, this.#waiting]) {
      for (const enter of queue) {
        if (this.#inFlight >= room) return;
        queue.delete(enter);
        this.#inFlight += 1;
        enter();
      }
    }
  }

  #wakeIn(ms: number): void {
    if (this.#wake !== undefined) return;
    this.#wake = setTimeout(() => {
      this.#wake = undefined;
      this.#admitWaiting();
    }, ms);
  }

  /**
   * How many may be in flight. A pause drains what was, and refilling to the limit at once is a
   * burst that a rate-limited provider rejects again, so the pacer reopens over one typical
   * request time.
   */
  #room(sincePauseMs: number): number {
    if (this.#pausedUntil === 0) return this.limit;
    this.#reopenedAt ??= this.#inFlight;
    if (sincePauseMs >= this.#typicalMs) return this.limit;
    const opened = this.#reopenedAt + this.limit * (sincePauseMs / this.#typicalMs);
    return Math.min(this.limit, Math.max(1, Math.floor(opened)));
  }

  #succeeded(started: number, inFlight: number, work: number): void {
    const now = performance.now();
    this.#typicalMs += (now - started - this.#typicalMs) * (this.#typicalMs === 0 ? 1 : 0.1);
    this.#lastSuccess = now;
    if (started > this.#lastCut) this.#cutsSinceSuccess = 0;
    if (this.#ahead.size + this.#waiting.size === 0) return;
    this.#round.successes += 1;
    this.#round.inFlight += inFlight;
    this.#round.work += work;
    this.#round.ms += now - started;
    if (this.#limit < this.#knownGood) this.#limit += 1;
    if (this.#round.successes >= this.#round.size) this.#endRound();
  }

  #endRound(): void {
    const { successes, inFlight, work, ms } = this.#round;
    // Little's law: output per second = requests in flight x output per request-second. In flight
    // as each request started, since that is what a queueing provider makes it wait behind.
    const meanInFlight = inFlight / successes;
    const rate = (meanInFlight * work) / Math.max(ms, 1);
    if (this.#holding) {
      this.#holding = false;
      this.#knownGood = Number.POSITIVE_INFINITY;
      this.#climb = { bestRate: rate, bestLimit: this.#limit, flatRounds: 0 };
    } else if (this.#firstRound) {
      this.#firstRound = false;
    } else if (this.#knownGood === Number.POSITIVE_INFINITY) {
      this.#checkPlateau(rate, meanInFlight);
    } else if (this.#limit >= this.#knownGood) {
      this.#limit += Math.max(1, this.#limit * GROWTH_PER_ROUND);
      this.#knownGood = this.#limit;
    }
    this.#round = this.#newRound();
    this.#save();
  }

  #checkPlateau(rate: number, meanInFlight: number): void {
    const climb = this.#climb;
    if (rate >= climb.bestRate * PLATEAU_GAIN) {
      this.#climb = { bestRate: rate, bestLimit: meanInFlight, flatRounds: 0 };
      return;
    }
    climb.flatRounds += 1;
    if (climb.flatRounds < PLATEAU_ROUNDS) return;
    this.#limit = climb.bestLimit;
    this.#knownGood = climb.bestLimit;
    this.#holding = true;
  }

  #throttled(started: number, retryAfterMs: number | undefined): void {
    const now = performance.now();
    if (started > this.#lastCut) {
      const climbing = this.#knownGood === Number.POSITIVE_INFINITY;
      this.#limit = Math.max(1, this.#limit * (climbing ? FIRST_CUT : LATER_CUT));
      if (climbing) this.#knownGood = this.#limit;
      // Repeated cuts with no success between are an outage, not news about the limit.
      else if (this.#cutsSinceSuccess === 0) {
        this.#knownGood = Math.max(1, this.#knownGood * LATER_CUT);
      }
      this.#holding = false;
      this.#round = this.#newRound();
      this.#pausedUntil = now + backoffMs(this.#cutsSinceSuccess);
      this.#reopenedAt = undefined;
      this.#cutsSinceSuccess += 1;
      this.#lastCut = now;
      this.#save();
    }
    if (retryAfterMs === undefined) return;
    const jitter = Math.random() * Math.min(retryAfterMs, 1000);
    this.#pausedUntil = Math.max(this.#pausedUntil, now + retryAfterMs + jitter);
  }

  /** A provider that turns everything away ends the run; one that turns this away fails it. */
  #giveUpIfStuck(since: number, retryAfterMs: number | undefined, cause: unknown): void {
    const minutes = (ms: number) => `${Math.round(ms / 60_000)} minutes`;
    const waited = performance.now() - since;
    const who = this.#lane ?? "the provider";
    if (retryAfterMs !== undefined && retryAfterMs > THROTTLE_PATIENCE_MS) {
      const message = `${who} asks to wait ${minutes(retryAfterMs)}: ${errorMessage(cause)}`;
      throw runEndingError(THROTTLED_ERROR, message, cause);
    }
    if (waited <= THROTTLE_PATIENCE_MS) return;
    if (this.#lastSuccess >= since) throw cause;
    const message = `${who} rejected every request for ${minutes(waited)}`;
    throw runEndingError(THROTTLED_ERROR, `${message}: ${errorMessage(cause)}`, cause);
  }

  #newRound(): Round {
    const size = this.limit * (this.#holding ? HOLD_ROUNDS : 1);
    return { size, successes: 0, inFlight: 0, work: 0, ms: 0 };
  }

  #save(): void {
    if (this.#lane === undefined) return;
    // Not `#limit` itself: a climb has not yet shown its latest reach is any use, and an outage
    // drives the limit to 1, which is not worth remembering.
    const climbing = this.#knownGood === Number.POSITIVE_INFINITY;
    const limit = Math.floor(climbing ? this.#climb.bestLimit : this.#knownGood);
    if (limit === this.#saved) return;
    this.#saved = limit;
    saveLimit(this.#lane, limit);
  }
}
