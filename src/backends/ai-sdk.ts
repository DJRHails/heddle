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
 * explicitly, or the model answers "Done." instead of data. With a schema, the model is forced
 * through a structured_output tool whose input schema is the caller's JSON Schema; the payload
 * is validated here (ajv) and a shape mismatch retries the model with the validation errors
 * appended, bounded by MAX_SCHEMA_RETRIES. Transient failures (the provider's retryable
 * APICallErrors: 408/409/429/5xx and network errors) retry with backoff, also bounded; after
 * the bounds the call throws, which agent() records and resolves to null.
 */

import {
  APICallError,
  type JSONSchema7,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4Content,
  type LanguageModelV4GenerateResult,
  type LanguageModelV4Message,
  type LanguageModelV4ToolCall,
  type ProviderV4,
} from "@ai-sdk/provider";

import { MAX_SCHEMA_RETRIES, schemaErrors } from "../schema.ts";
import type { Backend, JsonSchema, Meter, Usage } from "../types.ts";
import { withRetries } from "./transport.ts";

const RETURN_VALUE_CONTRACT =
  "Your final message text is returned verbatim to a program as its data — output only the" +
  " answer itself, with no preamble, no meta-commentary, and no markdown fences unless the" +
  " answer is code.";

const TOOL_NAME = "structured_output";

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

function isTransient(error: unknown): boolean {
  return APICallError.isInstance(error) && error.isRetryable;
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

/** What every request of one backend call shares: the model, the abort, and the meter. */
interface Connection {
  model: LanguageModelV4;
  signal: AbortSignal | undefined;
  meter: Meter | undefined;
}

/** One provider request, retried while transient, and metered whether or not it is used. */
async function generate(
  options: Omit<LanguageModelV4CallOptions, "abortSignal">,
  { model, signal, meter }: Connection,
): Promise<LanguageModelV4GenerateResult> {
  const reply = await withRetries(
    () => Promise.resolve(model.doGenerate({ ...options, abortSignal: signal })),
    isTransient,
    signal,
  );
  meter?.(toUsage(model, reply));
  return reply;
}

function isToolCall(part: LanguageModelV4Content): part is LanguageModelV4ToolCall {
  return part.type === "tool-call" && part.toolName === TOOL_NAME;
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

  return async function backend({ prompt, system, schema, model, maxTokens, signal, meter }) {
    const connection = { model: resolveModel(provider, model ?? defaultModel), signal, meter };
    const budget = maxTokens ?? 2048;
    if (!schema) {
      const contract = system ? `${system}\n\n${RETURN_VALUE_CONTRACT}` : RETURN_VALUE_CONTRACT;
      const reply = await generate(
        {
          prompt: [{ role: "system", content: contract }, userText(prompt)],
          maxOutputTokens: budget,
        },
        connection,
      );
      return textOf(reply.content);
    }
    return structured({ prompt, system, schema, budget, connection });
  };
}

/** Parse the tool call's JSON input; an unparseable input is a schema failure, not a crash. */
function parseInput(call: LanguageModelV4ToolCall): { payload?: unknown; error?: string } {
  try {
    return { payload: JSON.parse(call.input) };
  } catch {
    return { error: "the tool input was not valid JSON" };
  }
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
  const tool = {
    type: "function" as const,
    name: TOOL_NAME,
    description: "Return your answer as structured data matching the schema exactly.",
    inputSchema: schema as JSONSchema7,
  };
  const messages: LanguageModelV4Message[] = [
    { role: "system", content: system ?? `Answer by calling the ${TOOL_NAME} tool.` },
    userText(prompt),
  ];
  for (let attempt = 0; ; attempt += 1) {
    const reply = await generate(
      {
        prompt: messages,
        maxOutputTokens: budget,
        tools: [tool],
        toolChoice: { type: "tool", toolName: TOOL_NAME },
      },
      connection,
    );
    const call = reply.content.find(isToolCall);
    const parsed = call ? parseInput(call) : { error: "no tool call in reply" };
    const errors = parsed.error ?? schemaErrors(schema, parsed.payload);
    if (!errors) return parsed.payload;
    if (attempt >= MAX_SCHEMA_RETRIES) {
      throw new Error(`structured output failed schema after ${attempt + 1} attempts: ${errors}`);
    }
    const correction =
      `Your answer did not match the schema: ${errors}. Call the ${TOOL_NAME} tool again with` +
      " a conforming payload.";
    if (!call) {
      const said = textOf(reply.content) || "(no answer)";
      messages.push({ role: "assistant", content: [{ type: "text", text: said }] });
      messages.push(userText(correction));
      continue;
    }
    const { toolCallId } = call;
    const input = parsed.payload ?? call.input;
    const retried = { type: "tool-call" as const, toolCallId, toolName: TOOL_NAME, input };
    messages.push(
      { role: "assistant", content: [retried] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId,
            toolName: TOOL_NAME,
            output: { type: "error-text", value: correction },
          },
        ],
      },
    );
  }
}
