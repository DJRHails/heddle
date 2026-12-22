/**
 * The model backend: any provider that implements the AI SDK's language-model specification
 * (`@ai-sdk/provider`, v4) — Anthropic, OpenAI, Google, OpenRouter, any OpenAI-compatible
 * server, Ollama, and the rest of the AI SDK provider ecosystem.
 *
 * heddle drives the specification's low-level `doGenerate` directly, not the AI SDK's
 * `generateText`: one request in, one reply out, so retries, schema validation and metering
 * stay heddle's and every provider request is metered once.
 *
 * Without a schema, the agent's final text is the return value — and the system prompt says so
 * explicitly, or the model answers "Done." instead of data. With a schema, the call asks for
 * the specification's JSON response format and each provider picks its own mechanism:
 * Anthropic's native `output_config.format` (its adapter falls back to a forced tool only on
 * models that support neither), OpenAI's `json_schema`, or plain `json_object` mode. No forced
 * `tool_choice`, which Opus 5.5 and Sonnet 5.5 reject. The reply is parsed and validated here
 * (ajv) and a shape mismatch retries the model with the validation errors appended, bounded by
 * MAX_SCHEMA_RETRIES. Transient failures (the provider's retryable APICallErrors: 408/409/5xx
 * and network errors) retry with backoff, also bounded; after the bounds the call throws, which
 * agent() records and resolves to null. How many requests are in flight, and what a rate limit
 * does, is the pacer's business (pacer.ts).
 */

import {
  APICallError,
  type JSONSchema7,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4Content,
  type LanguageModelV4GenerateResult,
  type LanguageModelV4Message,
  type ProviderV4,
} from "@ai-sdk/provider";

import { MAX_SCHEMA_RETRIES, schemaErrors } from "../schema.ts";
import type { Backend, JsonSchema, Meter, Usage } from "../types.ts";
import { type Failure, Pacer } from "./pacer.ts";
import { SharedPrefixes } from "./shared-prefix.ts";
import { classifyHttp } from "./transport.ts";

const RETURN_VALUE_CONTRACT =
  "Your final message text is returned verbatim to a program as its data — output only the" +
  " answer itself, with no preamble, no meta-commentary, and no markdown fences unless the" +
  " answer is code.";

const SCHEMA_NAME = "structured_output";

export interface AiSdkConfig {
  /**
   * Resolves the model id an `agent` call names (or `defaultModel`) to a language model: an
   * AI SDK provider (`createAnthropic({apiKey})`, `createOpenAICompatible({...})`), or a
   * registry over several (`createProviderRegistry` from `ai`, ids like "anthropic:…").
   */
  provider: Pick<ProviderV4, "languageModel">;
  /** Model id used when a call names none. */
  defaultModel: string;
}

/** A request's fixed cost, in output tokens: a rough figure, so short replies still count. */
const REQUEST_OVERHEAD_TOKENS = 100;

function failureOf(error: unknown): Failure {
  if (!APICallError.isInstance(error)) return { kind: "permanent" };
  return classifyHttp({
    status: error.statusCode,
    headers: error.responseHeaders,
    body: error.responseBody ?? error.message,
    retryable: error.isRetryable,
  });
}

/** A provider's cost receipt, when its raw usage carries one (OpenRouter's `usage.cost`). */
function receipt(raw: unknown, provider: string): Usage["cost"] | undefined {
  const usd = (raw as { cost?: unknown } | undefined)?.cost;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return undefined;
  return { usd, source: "provider", basis: `${provider} usage.cost` };
}

/** The provider's own usage report, in heddle's shape. */
function toUsage(model: LanguageModelV4, reply: LanguageModelV4GenerateResult): Usage {
  const { inputTokens, outputTokens, raw } = reply.usage;
  const cacheReadTokens = inputTokens.cacheRead ?? 0;
  const cacheWriteTokens = inputTokens.cacheWrite ?? 0;
  const cached = cacheReadTokens + cacheWriteTokens;
  const uncached = inputTokens.noCache ?? Math.max(0, (inputTokens.total ?? 0) - cached);
  // "anthropic.messages" -> "anthropic": the specification names provider and API together.
  const provider = model.provider.split(".")[0] ?? model.provider;
  const cost = receipt(raw, provider);
  return {
    model: reply.response?.modelId ?? model.modelId,
    provider,
    inputTokens: uncached,
    outputTokens: outputTokens.total ?? 0,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reply.response?.id ? { requestId: reply.response.id } : {}),
    ...(cost ? { cost } : {}),
  };
}

/** What every request of one backend call shares. */
interface Connection {
  model: LanguageModelV4;
  pacer: Pacer;
  prefixes: SharedPrefixes;
  sharedPrefix: string | undefined;
  signal: AbortSignal | undefined;
  meter: Meter | undefined;
}

/** One provider request, sent when the pacer has room, metered whether or not it is used. */
async function generate(
  options: Omit<LanguageModelV4CallOptions, "abortSignal">,
  { model, pacer, prefixes, sharedPrefix, signal, meter }: Connection,
): Promise<LanguageModelV4GenerateResult> {
  const send = ({ ahead, headers }: { ahead: boolean; headers?: Record<string, string> }) =>
    pacer.send({
      attempt: () =>
        Promise.resolve(model.doGenerate({ ...options, headers, abortSignal: signal })),
      failureOf,
      work: ({ usage }) => REQUEST_OVERHEAD_TOKENS + (usage.outputTokens.total ?? 0),
      signal,
      ahead,
    });
  const system = options.prompt.find((message) => message.role === "system")?.content ?? "";
  const reply = await (sharedPrefix === undefined
    ? send({ ahead: false })
    : prefixes.send(model.modelId, `${system}\n${sharedPrefix}`, send));
  meter?.(toUsage(model, reply));
  return reply;
}

function textOf(content: LanguageModelV4Content[]): string {
  return content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

function userText(text: string): LanguageModelV4Message {
  return { role: "user", content: [{ type: "text", text }] };
}

/** Anthropic caches only what a request marks, directly or through an OpenAI-compatible router. */
const CACHE_MARKER = {
  anthropic: { cacheControl: { type: "ephemeral" } },
  openaiCompatible: { cache_control: { type: "ephemeral" } },
};

/** The call's opening message. For Claude its shared prefix is a part of its own, marked. */
function openingMessage(
  prompt: string,
  { model, sharedPrefix }: Connection,
): LanguageModelV4Message {
  const isClaude = model.provider.startsWith("anthropic") || model.modelId.startsWith("anthropic/");
  if (sharedPrefix === undefined || !isClaude) return userText(prompt);
  return {
    role: "user",
    content: [
      { type: "text", text: sharedPrefix, providerOptions: CACHE_MARKER },
      { type: "text", text: prompt.slice(sharedPrefix.length) },
    ],
  };
}

function resolveModel(provider: AiSdkConfig["provider"], modelId: string): LanguageModelV4 {
  const model = provider.languageModel(modelId);
  if (model.specificationVersion !== "v4") {
    throw new TypeError(
      `aiSdkBackend: model "${modelId}" implements specification` +
        ` ${String(model.specificationVersion)}, expected v4 — upgrade the provider package`,
    );
  }
  return model;
}

export function aiSdkBackend({ provider, defaultModel }: AiSdkConfig): Backend {
  if (typeof provider?.languageModel !== "function") {
    throw new TypeError("aiSdkBackend({provider}): provider must have languageModel(modelId)");
  }
  if (!defaultModel) throw new TypeError("aiSdkBackend({defaultModel}): defaultModel is required");

  // One pacer per model of this backend, since providers limit each model separately. The API key
  // is inside the provider, so two backends pace separately but share a model's saved limit.
  const pacers = new Map<string, Pacer>();
  const prefixes = new SharedPrefixes();
  function pacerFor(model: LanguageModelV4): Pacer {
    const pacer = pacers.get(model.modelId) ?? new Pacer(`${model.provider}/${model.modelId}`);
    pacers.set(model.modelId, pacer);
    return pacer;
  }

  const backend: Backend = async (request) => {
    const { prompt, sharedPrefix, system, schema, maxTokens, signal, meter } = request;
    const model = resolveModel(provider, request.model ?? defaultModel);
    const connection = { model, pacer: pacerFor(model), prefixes, sharedPrefix, signal, meter };
    const budget = maxTokens ?? 2048;
    if (!schema) {
      const contract = system ? `${system}\n\n${RETURN_VALUE_CONTRACT}` : RETURN_VALUE_CONTRACT;
      const reply = await generate(
        {
          prompt: [{ role: "system", content: contract }, openingMessage(prompt, connection)],
          maxOutputTokens: budget,
        },
        connection,
      );
      const text = textOf(reply.content);
      if (!text) throwIfTruncated(reply, budget);
      return text;
    }
    return structured({ prompt, system, schema, budget, connection });
  };
  return Object.assign(backend, { paced: true });
}

/**
 * A reply cut off by the token budget before it said anything usable. Retrying with the same
 * budget repeats the cut (reasoning models can spend all of it thinking), so this fails the
 * call at once with the fix in the message, rather than returning "" or re-asking.
 */
function throwIfTruncated(reply: LanguageModelV4GenerateResult, budget: number): void {
  if (reply.finishReason.unified !== "length") return;
  throw new Error(
    `the reply hit maxTokens (${budget}) before answering — reasoning models can spend the` +
      " whole budget thinking; raise maxTokens",
  );
}

/** A whole-reply markdown fence, which models in plain JSON mode sometimes add anyway. */
const JSON_FENCE = /^```(?:json)?\s*\n(?<body>[\s\S]*?)\n?```$/i;

/** Parse the reply's JSON; unparseable text is a schema failure, not a crash. */
function parseReply(reply: LanguageModelV4GenerateResult): { payload?: unknown; error?: string } {
  const text = (reply.structuredOutputText ?? textOf(reply.content)).trim();
  if (!text) return { error: "the reply was empty" };
  try {
    return { payload: JSON.parse(JSON_FENCE.exec(text)?.groups?.body ?? text) };
  } catch {
    return { error: "the reply was not valid JSON" };
  }
}

/**
 * The schema, in words. It rides in the prompt as well as in `responseFormat`, because a provider
 * without native structured outputs (an OpenAI-compatible server in `json_object` mode) drops the
 * schema and keeps only "answer in JSON".
 */
function schemaContract(schema: JsonSchema): string {
  return (
    "Answer with a single JSON value that conforms to this JSON Schema, and nothing else — no" +
    ` prose, no markdown fences:\n${JSON.stringify(schema)}`
  );
}

/**
 * A schema call's messages. The schema goes in the system prompt, or after everything else when
 * the call shares a prefix: ahead of the shared text, each new schema would make it a new text.
 */
function schemaMessages(
  { prompt, system, schema }: { prompt: string; system: string | undefined; schema: JsonSchema },
  connection: Connection,
): LanguageModelV4Message[] {
  const contract = schemaContract(schema);
  if (connection.sharedPrefix === undefined) {
    const content = system ? `${system}\n\n${contract}` : contract;
    return [{ role: "system", content }, userText(prompt)];
  }
  const opening = openingMessage(`${prompt}\n\n${contract}`, connection);
  return system ? [{ role: "system", content: system }, opening] : [opening];
}

async function structured({
  prompt,
  system,
  schema,
  budget,
  connection,
}: {
  prompt: string;
  system: string | undefined;
  schema: JsonSchema;
  budget: number;
  connection: Connection;
}): Promise<unknown> {
  const responseFormat = {
    type: "json" as const,
    schema: schema as JSONSchema7,
    name: SCHEMA_NAME,
    description: "The answer, as structured data matching the schema exactly.",
  };
  const messages = schemaMessages({ prompt, system, schema }, connection);
  for (let attempt = 0; ; attempt += 1) {
    const reply = await generate(
      { prompt: messages, maxOutputTokens: budget, responseFormat },
      connection,
    );
    const parsed = parseReply(reply);
    if (parsed.error) throwIfTruncated(reply, budget);
    const errors = parsed.error ?? schemaErrors(schema, parsed.payload);
    if (!errors) return parsed.payload;
    if (attempt >= MAX_SCHEMA_RETRIES) {
      throw new Error(`structured output failed schema after ${attempt + 1} attempts: ${errors}`);
    }
    const said = textOf(reply.content) || "(no answer)";
    messages.push(
      { role: "assistant", content: [{ type: "text", text: said }] },
      userText(`Your answer did not match the schema: ${errors}. Answer again with conforming JSON.`),
    );
  }
}
