import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { afterEach, describe, expect, it, vi } from "vitest";

import { aiSdkBackend } from "../src/backends/ai-sdk.ts";
import { run, type Usage } from "../src/index.ts";

const SCORE_SCHEMA = {
  type: "object",
  properties: { score: { type: "number" } },
  required: ["score"],
  additionalProperties: false,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Stub fetch with `replies` in order, recording each request's parsed JSON body. */
function stubFetch(...replies: Response[]): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const reply = replies.shift();
    if (!reply) throw new Error("more requests than stubbed replies");
    return reply;
  });
  vi.stubGlobal("fetch", fetchMock);
  return bodies;
}

const anthropicReply = (answer: unknown) =>
  json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [{ type: "text", text: JSON.stringify(answer) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 10 },
  });

const chatReply = (message: Record<string, unknown>, usage: Record<string, unknown>) =>
  json({
    id: "gen-1",
    object: "chat.completion",
    created: 1_700_000_000,
    model: "anthropic/claude-haiku-4.5",
    choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }],
    usage,
  });

describe("aiSdkBackend", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Anthropic: native structured output with no forced tool, schema errors fed back", async () => {
    const bodies = stubFetch(anthropicReply({ wrong: true }), anthropicReply({ score: 3 }));
    const backend = aiSdkBackend({
      provider: createAnthropic({ apiKey: "k" }),
      defaultModel: "claude-opus-5-5", // rejects a forced tool_choice with a 400
    });
    const seen: Usage[] = [];
    const meter = (usage: Usage) => seen.push(usage);
    const payload = await backend({ prompt: "p", schema: SCORE_SCHEMA, meter });

    expect(payload).toEqual({ score: 3 });
    expect(bodies[0]).toMatchObject({
      model: "claude-opus-5-5",
      output_config: { format: { type: "json_schema", schema: SCORE_SCHEMA } },
    });
    expect(bodies[0]).not.toHaveProperty("tool_choice");
    expect(JSON.stringify(bodies[1]?.messages)).toContain("did not match the schema");
    const one = {
      model: "claude-opus-5-5",
      provider: "anthropic",
      inputTokens: 50,
      outputTokens: 5,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      requestId: "msg_1",
    };
    expect(seen).toEqual([one, one]);
  });

  it("OpenAI-compatible (OpenRouter): retries a 429, returns text, keeps the receipt", async () => {
    const usage = {
      prompt_tokens: 40,
      completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: 30 },
      cost: 0.0004,
    };
    stubFetch(
      json({ error: { message: "rate limited" } }, 429),
      chatReply({ content: "  the answer \n" }, usage),
    );
    const provider = createOpenAICompatible({
      name: "openrouter",
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: "k",
    });
    const backend = aiSdkBackend({ provider, defaultModel: "anthropic/claude-haiku-4.5" });
    const seen: Usage[] = [];

    await expect(backend({ prompt: "q", meter: (u) => seen.push(u) })).resolves.toBe("the answer");
    expect(seen).toEqual([
      {
        model: "anthropic/claude-haiku-4.5",
        provider: "openrouter",
        inputTokens: 10,
        outputTokens: 3,
        cacheReadTokens: 30,
        cacheWriteTokens: 0,
        requestId: "gen-1",
        cost: { usd: 0.0004, source: "provider", basis: "openrouter usage.cost" },
      },
    ]);
  });

  it("json_object mode (no native schema): the schema rides in the prompt, fences tolerated", async () => {
    const usage = { prompt_tokens: 5, completion_tokens: 2 };
    const bodies = stubFetch(chatReply({ content: '```json\n{"score":4}\n```' }, usage));
    const provider = createOpenAICompatible({ name: "local", baseURL: "http://localhost:1/v1" });
    const backend = aiSdkBackend({ provider, defaultModel: "m" });

    // Through run(), so the provider's request path executes under the determinism guards.
    const result = await run(async (w) => w.agent("p", { schema: SCORE_SCHEMA }), { backend });
    expect(result).toEqual({ score: 4 });
    expect(bodies[0]).toMatchObject({ response_format: { type: "json_object" } });
    expect(bodies[0]).not.toHaveProperty("tool_choice");
    expect(JSON.stringify(bodies[0]?.messages)).toContain('\\"score\\"');
  });

  it("json_schema mode where the provider declares structured outputs", async () => {
    const usage = { prompt_tokens: 5, completion_tokens: 2 };
    const bodies = stubFetch(chatReply({ content: '{"score":5}' }, usage));
    const provider = createOpenAICompatible({
      name: "local",
      baseURL: "http://localhost:1/v1",
      supportsStructuredOutputs: true,
    });
    const backend = aiSdkBackend({ provider, defaultModel: "m" });

    await expect(backend({ prompt: "p", schema: SCORE_SCHEMA })).resolves.toEqual({ score: 5 });
    expect(bodies[0]).toMatchObject({
      response_format: { type: "json_schema", json_schema: { schema: SCORE_SCHEMA } },
    });
  });

  it("fails a reply cut off by maxTokens at once, in schema and text mode", async () => {
    const truncated = () =>
      json({
        id: "gen-2",
        object: "chat.completion",
        created: 1_700_000_000,
        model: "m",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: null, reasoning_content: "thinking…" },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 64 },
      });
    const bodies = stubFetch(truncated(), truncated());
    const provider = createOpenAICompatible({ name: "local", baseURL: "http://localhost:1/v1" });
    const backend = aiSdkBackend({ provider, defaultModel: "m" });

    const schemaCall = backend({ prompt: "p", schema: SCORE_SCHEMA, maxTokens: 64 });
    await expect(schemaCall).rejects.toThrow(/hit maxTokens \(64\)/);
    await expect(backend({ prompt: "p", maxTokens: 64 })).rejects.toThrow(/hit maxTokens/);
    expect(bodies).toHaveLength(2); // one request each: no schema retries on a cut-off reply
  });

  it("does not retry a 400, and throws so agent() records the failure", async () => {
    const bodies = stubFetch(json({ error: { message: "bad request" } }, 400));
    const provider = createOpenAICompatible({ name: "local", baseURL: "http://localhost:1/v1" });
    const backend = aiSdkBackend({ provider, defaultModel: "m" });

    await expect(backend({ prompt: "p" })).rejects.toThrow(/bad request/);
    expect(bodies).toHaveLength(1);
  });

  it("fails fast on a provider that does not implement specification v4", () => {
    const legacy = { languageModel: () => ({ specificationVersion: "v3" }) };
    const backend = aiSdkBackend({ provider: legacy as never, defaultModel: "m" });
    return expect(backend({ prompt: "p" })).rejects.toThrow(/specification v3, expected v4/);
  });
});
