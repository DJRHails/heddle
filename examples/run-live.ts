/**
 * Live end-to-end driver for the adversarial-review example.
 *
 *   ANTHROPIC_API_KEY=... node examples/run-live.ts "your research question"
 *   OPENROUTER_API_KEY=... HEDDLE_MODEL=openai/gpt-5-mini node examples/run-live.ts "…"
 *
 * The journal lands next to this file; re-running with the same question replays every cached
 * call, and editing a late stage in the example re-runs only from the edit.
 */

import { run } from "../src/index.ts";
import { backendFromEnv } from "./backend.ts";

const { backend } = backendFromEnv();

const question =
  process.argv[2] ??
  "What actually limits TCP throughput on high-latency satellite links, and what mitigations are known to work?";

const result = await run(new URL("./adversarial-review.ts", import.meta.url).pathname, {
  backend,
  journalPath: new URL("./adversarial-review.journal.jsonl", import.meta.url).pathname,
  resume: true,
  args: { question },
});

console.log(JSON.stringify(result, null, 2));
