/** The failures the primitives tell apart: which one unwinds a run, and which becomes `null`. */

export const OBSERVER_ERROR = "ObserverError";
export const CAP_ERROR = "CapError";
export const SPEND_ERROR = "SpendLimitError";
export const OUT_OF_CREDIT_ERROR = "OutOfCreditError";
export const THROTTLED_ERROR = "ThrottledError";

/** Conditions every later call would meet too, so carrying on only turns results into `null`. */
const RUN_ENDING = new Set([
  OBSERVER_ERROR,
  CAP_ERROR,
  SPEND_ERROR,
  OUT_OF_CREDIT_ERROR,
  THROTTLED_ERROR,
]);

/** An error that ends the run rather than one call; `name` is one of the constants above. */
export function runEndingError(name: string, message: string, cause?: unknown): Error {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.name = name;
  return error;
}

export function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbortError(error: unknown): boolean {
  return errorName(error) === "AbortError";
}

/** Why `signal` aborted: the run-ending error that stopped the run, else a plain AbortError. */
export function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (isRunEnding(reason)) return reason;
  const error = new Error("run aborted");
  error.name = "AbortError";
  return error;
}

export function isRunEnding(error: unknown): error is Error {
  return RUN_ENDING.has(errorName(error) ?? "");
}

/** Failures no primitive isolates to one item: an abort, and whatever ends the run. */
export function isFatal(error: unknown): boolean {
  return isAbortError(error) || isRunEnding(error);
}
