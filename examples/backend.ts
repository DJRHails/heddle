/**
 * The examples' one backend factory: whichever provider the environment has a key for.
 *
 *   ANTHROPIC_API_KEY   -> Anthropic directly        (default model claude-haiku-4-5-20251001)
 *   OPENROUTER_API_KEY  -> OpenRouter, any vendor    (default model anthropic/claude-haiku-4.5)
 *   HEDDLE_MODEL        -> overrides the default model id for either
 *
 * Any other AI SDK provider plugs in the same way: aiSdkBackend({provider, defaultModel}).
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

import { aiSdkBackend } from "../src/backends/ai-sdk.ts";
import type { Backend } from "../src/index.ts";

export interface ExampleBackend {
  backend: Backend;
  /** The model id calls without their own `model` use; also what an llmJudge should name. */
  model: string;
}

export function backendFromEnv(): ExampleBackend {
  const { ANTHROPIC_API_KEY, OPENROUTER_API_KEY, HEDDLE_MODEL } = process.env;
  if (ANTHROPIC_API_KEY) {
    const model = HEDDLE_MODEL ?? "claude-haiku-4-5-20251001";
    const provider = createAnthropic({ apiKey: ANTHROPIC_API_KEY });
    return { backend: aiSdkBackend({ provider, defaultModel: model }), model };
  }
  if (OPENROUTER_API_KEY) {
    const model = HEDDLE_MODEL ?? "anthropic/claude-haiku-4.5";
    const provider = createOpenAICompatible({
      name: "openrouter",
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: OPENROUTER_API_KEY,
    });
    return { backend: aiSdkBackend({ provider, defaultModel: model }), model };
  }
  console.error("set ANTHROPIC_API_KEY or OPENROUTER_API_KEY (and optionally HEDDLE_MODEL)");
  process.exit(1);
}
