/**
 * What each provider sustained last time, kept between runs so the next one starts near it.
 *
 * A machine-local cache, not part of a run: it lives outside the journal, changes no result, and
 * losing it only costs a slower start. Entries age, because an account's limits and the other
 * traffic on it change.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { realClock } from "../determinism.ts";
import { errorMessage } from "../errors.ts";

interface SavedLimit {
  /** Requests in flight the provider sustained. */
  limit: number;
  /** When, in epoch milliseconds. */
  at: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Start a little under what worked, so a run does not open with a burst of rejections. */
const HEADROOM = 0.8;

export function limitsPath(): string {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cache, "heddle", "limits.json");
}

function warn(action: string, error: unknown): void {
  process.emitWarning(`heddle could not ${action} ${limitsPath()}: ${errorMessage(error)}`);
}

function readAll(): Record<string, SavedLimit> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(limitsPath(), "utf8"));
    if (parsed && typeof parsed === "object") return parsed as Record<string, SavedLimit>;
    throw new Error("expected a JSON object");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn("read", error);
    return {};
  }
}

/** Where to start `lane`: 80% of its saved limit, halving per week of age; undefined if unknown. */
export function startingLimit(lane: string): number | undefined {
  const saved = readAll()[lane];
  if (!saved || !Number.isFinite(saved.limit) || !Number.isFinite(saved.at)) return undefined;
  const weeks = Math.max(0, realClock.now() - saved.at) / WEEK_MS;
  return Math.floor(saved.limit * HEADROOM * 0.5 ** weeks);
}

/** Record what `lane` sustained. A cache that cannot be written is a warning, not a failed run. */
export function saveLimit(lane: string, limit: number): void {
  const path = limitsPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    const scratch = `${path}.${process.pid}`;
    const all = { ...readAll(), [lane]: { limit, at: realClock.now() } };
    writeFileSync(scratch, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(scratch, path); // whole-file swap, so a concurrent run never reads half of one
  } catch (error) {
    warn("write", error);
  }
}
