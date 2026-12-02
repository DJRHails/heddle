/**
 * Live driver for the long-read example.
 *
 *   ANTHROPIC_API_KEY=... node examples/run-long-read.ts <path-to-text> "your question"
 *
 * (or OPENROUTER_API_KEY, see examples/backend.ts). The model reads the document in
 * 6,000-character chunks with a 3,000-character memory budget, so anything longer than a few
 * chunks forces the reader to decide what to keep. The journal lands next to this file;
 * re-running replays every step, file history included.
 */

import { readFileSync } from "node:fs";

import { run } from "../src/index.ts";
import { backendFromEnv } from "./backend.ts";

const [path, question] = process.argv.slice(2);
if (!path || !question) {
  console.error('usage: ANTHROPIC_API_KEY=... node examples/run-long-read.ts <file> "question"');
  process.exit(1);
}
const { backend } = backendFromEnv();

const result = await run(new URL("./long-read.ts", import.meta.url).pathname, {
  backend,
  journalPath: new URL("./long-read.journal.jsonl", import.meta.url).pathname,
  resume: true,
  args: { document: readFileSync(path, "utf8"), question, chunkChars: 6000, budget: 3000 },
});

console.log(JSON.stringify(result, null, 2));
