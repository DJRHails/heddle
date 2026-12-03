/**
 * Transient-failure retries for every remote seam: exponential backoff, bounded by
 * MAX_TRANSPORT_RETRIES, with abort honoured mid-sleep as well as mid-request. After the bound
 * the last error propagates, which agent()/judge() journal. `postJson` (the Jev judge) and the
 * AI SDK backend share the loop; each says which of its errors are transient.
 */

const RETRIABLE_STATUS = new Set([429, 500, 502, 503, 504, 529]);
export const MAX_TRANSPORT_RETRIES = 3;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolveSleep, rejectSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        const error = new Error("run aborted");
        error.name = "AbortError";
        rejectSleep(error);
      },
      { once: true },
    );
  });
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Run `attempt`, retrying while `isTransient` says its error is worth another try. */
export async function withRetries<T>(
  attempt: () => Promise<T>,
  isTransient: (error: unknown) => boolean,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (isAbort(error) || !isTransient(error) || tries >= MAX_TRANSPORT_RETRIES) throw error;
      await sleep(500 * 2 ** tries, signal);
    }
  }
}

/** A non-2xx reply, with the status and the start of the body for the journal. */
class HttpError extends Error {
  readonly transient: boolean;

  constructor(label: string, status: number, detail: string) {
    super(`${label} ${status}: ${detail}`);
    this.transient = RETRIABLE_STATUS.has(status);
  }
}

export interface JsonRequest {
  /** Sent verbatim; content-type is added. */
  headers: Record<string, string>;
  /** JSON-serialised. */
  body: unknown;
  signal?: AbortSignal;
  /** Names the service in error messages, e.g. "jev". */
  label: string;
}

/**
 * POST `body` as JSON and parse the reply as `Reply` — the shape the service documents.
 * Network errors and 429/5xx/529 are transient.
 */
export function postJson<Reply>(url: string, request: JsonRequest): Promise<Reply> {
  const { headers, body, signal, label } = request;
  const attempt = async (): Promise<Reply> => {
    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as Reply;
    throw new HttpError(label, response.status, (await response.text()).slice(0, 300));
  };
  const isTransient = (error: unknown) =>
    error instanceof HttpError ? error.transient : !(error instanceof SyntaxError);
  return withRetries(attempt, isTransient, signal);
}
