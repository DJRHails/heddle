/**
 * The examples' one backend factory: whichever provider the environment selects.
 *
 *   ANTHROPIC_API_KEY   -> Anthropic directly       (default model claude-haiku-4-5-20251001)
 *   OPENROUTER_API_KEY  -> OpenRouter, any vendor   (default model z-ai/glm-5.3-flash)
 *   SAIL_API_KEY        -> Sail Research            (default model zai-org/GLM-5.3-Flash)
 *   HEDDLE_PROVIDER     -> anthropic | openrouter | sail; otherwise the first key set, in order
 *   HEDDLE_MODEL        -> overrides the provider's default model id
 *
 * Any other AI SDK provider plugs in the same way: aiSdkBackend({provider, defaultModel}).
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import { aiSdkBackend, type AiSdkConfig } from "../src/backends/ai-sdk.ts";
import type { Backend } from "../src/index.ts";

export interface ExampleBackend {
  backend: Backend;
  /** Which provider was chosen, for logs. */
  name: string;
  /** The model id calls without their own `model` use; also what an llmJudge should name. */
  model: string;
}

interface Route {
  name: string;
  key: string | undefined;
  defaultModel: string;
  provider: (apiKey: string) => AiSdkConfig["provider"];
}

const env = process.env;

const ROUTES: Route[] = [
  {
    name: "anthropic",
    key: env.ANTHROPIC_API_KEY,
    defaultModel: "claude-haiku-4-5-20251001",
    provider: (apiKey) => createAnthropic({ apiKey }),
  },
  {
    name: "openrouter",
    key: env.OPENROUTER_API_KEY ?? env.OPEN_ROUTER_API_KEY,
    defaultModel: "z-ai/glm-5.3-flash",
    provider: (apiKey) =>
      createOpenAICompatible({
        name: "openrouter",
        baseURL: "https://openrouter.ai/api/v1",
        apiKey,
        supportsStructuredOutputs: true,
      }),
  },
  {
    name: "sail",
    key: env.SAIL_API_KEY,
    defaultModel: "zai-org/GLM-5.3-Flash",
    provider: (apiKey) =>
      createOpenAICompatible({ name: "sail", baseURL: "https://api.sailresearch.com/v1", apiKey }),
  },
];

export function backendFromEnv(): ExampleBackend {
  const wanted = env.HEDDLE_PROVIDER;
  const route = wanted
    ? ROUTES.find((candidate) => candidate.name === wanted)
    : ROUTES.find((candidate) => candidate.key);
  if (!route?.key) {
    const names = ROUTES.map((candidate) => candidate.name).join(" | ");
    console.error(
      wanted
        ? `HEDDLE_PROVIDER=${wanted}: unknown provider or its API key is unset (${names})`
        : "set ANTHROPIC_API_KEY, OPENROUTER_API_KEY or SAIL_API_KEY (and optionally HEDDLE_MODEL)",
    );
    process.exit(1);
  }
  const model = env.HEDDLE_MODEL ?? route.defaultModel;
  const backend = aiSdkBackend({ provider: route.provider(route.key), defaultModel: model });
  return { backend, name: route.name, model };
}
