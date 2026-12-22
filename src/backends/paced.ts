/**
 * Pacing for every backend and judge, whoever wrote it. The scheduler sends each call through
 * here, and a pacer takes a whole call as one request.
 *
 * heddle's own backends pace inside, request by request, which is finer. A call that reaches a
 * pacer of its own gives up its place in this one (see `Pacer.send`), so it is never paced twice.
 *
 * A backend's own retries are its own business. The one failure read here is the provider's:
 * a rate limit is waited out and the call sent again, and an empty account ends the run.
 */

import { errorMessage } from "../errors.ts";
import type { Meter } from "../types.ts";
import { type Failure, Pacer, REQUEST_OVERHEAD_TOKENS } from "./pacer.ts";
import { classifyHttp } from "./transport.ts";

/** What pacing needs of a backend's or a judge's request. */
interface ModelRequest {
  model?: string;
  signal?: AbortSignal;
  meter?: Meter;
}

/** Where HTTP clients keep a failed reply's status and headers. */
interface HttpErrorFields {
  /** The Anthropic and OpenAI SDKs. */
  status?: unknown;
  headers?: unknown;
  /** The AI SDK. */
  statusCode?: unknown;
  responseHeaders?: unknown;
  responseBody?: unknown;
}

/** "HTTP 429 …", at most three words in: any later, it may be a quoted model reply. */
const STATUS_IN_MESSAGE = /^(?:\S+ ){0,3}HTTP (?<status>\d{3})\b/;

function lowerCased(headers: unknown): Record<string, string> {
  if (typeof headers !== "object" || headers === null) return {};
  const entries = headers instanceof Headers ? [...headers] : Object.entries(headers);
  return Object.fromEntries(entries.map(([name, value]) => [name.toLowerCase(), String(value)]));
}

/** What a failed call says about the provider, read from the error or whatever caused it. */
function failureOf(error: unknown): Failure {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const fields = cause as HttpErrorFields;
    const inMessage = STATUS_IN_MESSAGE.exec(cause.message)?.groups?.status;
    const status = Number(fields.status ?? fields.statusCode ?? inMessage);
    if (!Number.isInteger(status)) continue;
    const failure = classifyHttp({
      status,
      headers: lowerCased(fields.headers ?? fields.responseHeaders),
      body: String(fields.responseBody ?? errorMessage(cause)),
      retryable: false,
    });
    return failure.kind === "transient" ? { kind: "permanent" } : failure;
  }
  return { kind: "permanent" };
}

/** Per backend or judge, then per model: kept as long as the function, so later runs share them. */
const pacers = new WeakMap<object, Map<string | undefined, Pacer>>();

function pacerFor(call: object, model: string | undefined): Pacer {
  const byModel = pacers.get(call) ?? new Map<string | undefined, Pacer>();
  pacers.set(call, byModel);
  const pacer = byModel.get(model) ?? new Pacer(model && `custom/${model}`);
  byModel.set(model, pacer);
  return pacer;
}

/**
 * `call`, sent when its provider has room.
 *
 * @param defaultModel names the saved limit for requests that name no model; without either, each
 *   process starts cold.
 */
export function paced<Request extends ModelRequest, Reply>(
  call: (request: Request) => Promise<Reply>,
  defaultModel?: string,
): (request: Request) => Promise<Reply> {
  return async (request) => {
    let outputTokens = 0;
    const meter: Meter = (usage) => {
      outputTokens += usage.outputTokens || 0;
      request.meter?.(usage);
    };
    return pacerFor(call, request.model ?? defaultModel).send({
      attempt: async () => {
        outputTokens = 0;
        return call({ ...request, meter });
      },
      failureOf,
      work: () => REQUEST_OVERHEAD_TOKENS + outputTokens,
      signal: request.signal,
    });
  };
}
