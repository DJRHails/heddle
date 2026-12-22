import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { afterEach, describe, expect, it, vi } from "vitest";

import { aiSdkBackend } from "../src/backends/ai-sdk.ts";
import { run, type Backend, type Workflow } from "../src/index.ts";

const LONG_TEXT = "A chapter that several questions are about. ".repeat(200);
const YES_NO = {
  type: "object",
  properties: { yes: { type: "boolean" } },
  required: ["yes"],
  additionalProperties: false,
};

interface Sent {
  body: { messages: Array<{ role: string; content: unknown }> };
  session: string | null;
  /** Requests already sent and not yet answered. */
  alongside: number;
}

/** Stub fetch with a server that answers every request after a tick; `fail` rejects the first. */
function stubServer({ fail = false } = {}): Sent[] {
  const sent: Sent[] = [];
  let open = 0;
  const reply = {
    id: "gen-1",
    object: "chat.completion",
    created: 1_700_000_000,
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: '{"yes":true}' }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  };
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    sent.push({
      body: JSON.parse(String(init.body)),
      session: new Headers(init.headers).get("x-session-id"),
      alongside: open,
    });
    const status = fail && sent.length === 1 ? 400 : 200;
    open += 1;
    await new Promise((resolveTick) => setTimeout(resolveTick, 5));
    open -= 1;
    return new Response(JSON.stringify(status === 200 ? reply : { error: { message: "no" } }), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  return sent;
}

function routerBackend(defaultModel = "some/model"): Backend {
  const provider = createOpenAICompatible({ name: "router", baseURL: "http://localhost:1", apiKey: "k" });
  return aiSdkBackend({ provider, defaultModel });
}

const askAll = (prefix: string, questions: number) => (w: Workflow) =>
  w.parallel(Array.from({ length: questions }, (_, i) => () => w.agent(`Question ${i}?`, { prefix })));

describe("agent(prompt, { prefix })", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the backend the joined prompt, so one that ignores the hint still sees the text", async () => {
    const seen: unknown[] = [];
    const backend: Backend = async ({ prompt, sharedPrefix }) => {
      seen.push([prompt, sharedPrefix]);
      return "ok";
    };
    await run((w: Workflow) => w.agent("Who is it?", { prefix: "The text." }), { backend });
    expect(seen).toEqual([["The text.\n\nWho is it?", "The text."]]);
  });

  it("replays from a journal written when the text was part of the prompt", async () => {
    const journalPath = join(mkdtempSync(join(tmpdir(), "heddle-prefix-")), "run.jsonl");
    const backend = vi.fn<Backend>(async () => "ok");
    await run((w: Workflow) => w.agent("The text.\n\nWho is it?"), { backend, journalPath });
    const shared = (w: Workflow) => w.agent("Who is it?", { prefix: "The text." });
    await run(shared, { backend, journalPath, resume: true });
    expect(backend).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty prefix", async () => {
    const script = (w: Workflow) => w.agent("Who is it?", { prefix: " " });
    await expect(run(script, { backend: async () => "ok" })).rejects.toThrow(/prefix must be/);
  });
});

describe("requests that share a prefix", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("wait for the first one, then go together under one session id", async () => {
    const sent = stubServer();
    await run(askAll(LONG_TEXT, 6), { backend: routerBackend() });
    expect(sent.map((request) => request.alongside)).toEqual([0, 0, 1, 2, 3, 4]);
    const sessions = new Set(sent.map((request) => request.session));
    expect([...sessions]).toEqual([expect.stringMatching(/^heddle-[0-9a-f]{32}$/)]);
  });

  it("go ahead of other texts already queued, before the cache expires", async () => {
    const sent = stubServer();
    const script = (w: Workflow) =>
      w.parallel(
        Array.from({ length: 40 }, (_, text) => () =>
          w.parallel([0, 1].map((q) => () => w.agent(`Q${q}`, { prefix: `Text ${text}. ${LONG_TEXT}` }))),
        ),
      );
    await run(script, { backend: routerBackend() });
    const texts = sent.map(({ body }) => /Text (?<text>\d+)\./.exec(JSON.stringify(body))?.groups?.text);
    expect(texts).toHaveLength(80);
    expect(texts.lastIndexOf("0")).toBeLessThan(20); // at the back of the queue it would be 40th
  });

  it("do not wait again when the first one fails", async () => {
    const sent = stubServer({ fail: true });
    const answers = await run(askAll(LONG_TEXT, 4), { backend: routerBackend() });
    expect(answers).toEqual([null, ...Array(3).fill('{"yes":true}')]);
    expect(sent.map((request) => request.alongside)).toEqual([0, 0, 1, 2]);
  });

  it("do not wait when the text is too short to be cached", async () => {
    const sent = stubServer();
    await run(askAll("A short text.", 3), { backend: routerBackend() });
    expect(sent.map(({ alongside, session }) => [alongside, session])).toEqual([[0, null], [1, null], [2, null]]);
  });

  it("put the schema after the text, so different schemas still share it", async () => {
    const sent = stubServer();
    const script = (w: Workflow) => w.agent("Is it?", { prefix: LONG_TEXT, system: "Be brief.", schema: YES_NO });
    expect(await run(script, { backend: routerBackend() })).toEqual({ yes: true });
    const [system, user] = sent[0]?.body.messages ?? [];
    expect(system).toEqual({ role: "system", content: "Be brief." });
    expect(user?.content).toMatch(/^A chapter .*Is it\?\n\nAnswer with a single JSON value/s);
  });

  it("mark the text for Claude, which caches only what is marked", async () => {
    const marked = [
      { type: "text", text: LONG_TEXT, cache_control: { type: "ephemeral" } },
      { type: "text", text: "\n\nQuestion 0?" },
    ];
    const routed = stubServer();
    await run(askAll(LONG_TEXT, 1), { backend: routerBackend("anthropic/claude-haiku-4.5") });
    expect(routed[0]?.body.messages.at(-1)?.content).toEqual(marked);

    const direct = stubServer();
    const provider = createAnthropic({ apiKey: "k" });
    const backend = aiSdkBackend({ provider, defaultModel: "claude-haiku-4-5" });
    await run(askAll(LONG_TEXT, 1), { backend });
    expect(direct[0]?.body.messages.at(-1)?.content).toEqual(marked);
  });
});
