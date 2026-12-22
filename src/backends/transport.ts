/**
 * HTTP as every remote seam sees it: what a failed reply means for the requests after it
 * (`classifyHttp`, shared with the AI SDK backend), and `postJson`, the JSON call the Jev judge
 * makes through its pacer.
 */

import { realClock } from "../determinism.ts";
import type { Failure, Pacer } from "./pacer.ts";

/** "Slow down": the request was turned away unread, and will be welcome later. */
const THROTTLED_STATUS = new Set([429, 503, 529]);
const TRANSIENT_STATUS = new Set([408, 409, 500, 502, 504]);

/** An empty account, for the providers that do not say it with a 402. */
const OUT_OF_CREDIT_BODIES = [
  "insufficient_quota", // OpenAI, as a 429
  "credit balance is too low", // Anthropic, as a 400
  "key limit exceeded", // OpenRouter, as a 403
];
const OUT_OF_CREDIT_STATUS = new Set([400, 403, 429]);

interface HttpFailure {
  /** Missing when no reply arrived. */
  status: number | undefined;
  /** Lower-case names. */
  headers: Record<string, string> | undefined;
  body: string;
  /** Whether an error outside the statuses named here is worth another try. */
  retryable: boolean;
}

/** `Retry-After` is seconds or an HTTP date; some providers send `retry-after-ms` too. */
function retryAfterMs(headers: Record<string, string> = {}): number | undefined {
  const ms = Number.parseFloat(headers["retry-after-ms"] ?? "");
  if (ms >= 0) return ms;
  const value = headers["retry-after"];
  if (!value) return undefined;
  const seconds = Number(value);
  if (seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - realClock.now());
}

export function classifyHttp({ status, headers, body, retryable }: HttpFailure): Failure {
  if (status !== undefined) {
    const text = body.toLowerCase();
    const saysEmpty = OUT_OF_CREDIT_BODIES.some((phrase) => text.includes(phrase));
    if (status === 402 || (OUT_OF_CREDIT_STATUS.has(status) && saysEmpty)) {
      return { kind: "out-of-credit" };
    }
    if (THROTTLED_STATUS.has(status)) {
      return { kind: "throttled", retryAfterMs: retryAfterMs(headers) };
    }
    if (TRANSIENT_STATUS.has(status)) return { kind: "transient" };
  }
  return { kind: retryable ? "transient" : "permanent" };
}

/** A non-2xx reply, with the status and the start of the body for the journal. */
class HttpError extends Error {
  readonly failure: Failure;

  constructor(label: string, response: Response, body: string) {
    super(`${label} ${response.status}: ${body.slice(0, 300)}`);
    const headers = Object.fromEntries(response.headers);
    this.failure = classifyHttp({ status: response.status, headers, body, retryable: false });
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
  /** Decides when the request goes out, and whether a failed one goes again. */
  pacer: Pacer;
}

function failureOf(error: unknown): Failure {
  if (error instanceof HttpError) return error.failure;
  // Not a reply: a network error, unless the body was not the JSON the service documents.
  return { kind: error instanceof SyntaxError ? "permanent" : "transient" };
}

/** POST `body` as JSON and parse the reply as `Reply` — the shape the service documents. */
export function postJson<Reply>(url: string, request: JsonRequest): Promise<Reply> {
  const { headers, body, signal, label, pacer } = request;
  const attempt = async (): Promise<Reply> => {
    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as Reply;
    throw new HttpError(label, response, await response.text());
  };
  return pacer.send({ attempt, failureOf, work: () => 1, signal });
}
