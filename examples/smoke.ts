/**
 * Live smoke test: one text call and one schema call through the provider examples/backend.ts
 * selects, with every request's metered usage printed. Costs a fraction of a cent on a flash
 * model, and journals nothing, so each run makes fresh calls.
 *
 *   HEDDLE_PROVIDER=openrouter OPENROUTER_API_KEY=... node examples/smoke.ts
 *   HEDDLE_PROVIDER=sail SAIL_API_KEY=... node examples/smoke.ts
 */

import { costBreakdown, run, type CallReport, type Workflow } from "../src/index.ts";
import { backendFromEnv } from "./backend.ts";

const { backend, name, model } = backendFromEnv();
const reports: CallReport[] = [];

const result = await run(
  async (w: Workflow) => {
    const text = await w.agent("Name one prime number between 10 and 20. Reply with the number.");
    const structured = await w.agent<{ primes: number[]; count: number }>(
      "List the prime numbers between 10 and 20.",
      {
        schema: {
          type: "object",
          properties: {
            primes: { type: "array", items: { type: "integer" } },
            count: { type: "integer" },
          },
          required: ["primes", "count"],
          additionalProperties: false,
        },
      },
    );
    return { text, structured };
  },
  { backend, onCall: (report) => reports.push(report) },
);

const breakdown = costBreakdown(reports);
console.log(JSON.stringify({ provider: name, model, result, usage: reports, breakdown }, null, 2));
const passed = result.text !== null && result.structured?.count === result.structured?.primes.length;
console.log(passed ? "SMOKE PASS" : "SMOKE FAIL");
process.exitCode = passed ? 0 : 1;
