/** The failures the primitives tell apart: which one unwinds a run, and which becomes `null`. */

export const OBSERVER_ERROR = "ObserverError";
export const CAP_ERROR = "CapError";

export function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbortError(error: unknown): boolean {
  return errorName(error) === "AbortError";
}

/** Failures no primitive isolates to one item: an abort, and an `onCall` observer that threw. */
export function isFatal(error: unknown): boolean {
  return isAbortError(error) || errorName(error) === OBSERVER_ERROR;
}
