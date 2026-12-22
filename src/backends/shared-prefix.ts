/**
 * Calls that open with the same text, arranged so the provider reads it once.
 *
 * Providers cache the start of a prompt and charge a fifth or less to read it again, but only
 * once one request has been through, and only on the machine that served it. So the first request
 * for a text goes alone, and all of them carry one session id, which OpenRouter uses to keep them
 * on one provider. Both are needed: 24 questions sent at once over one 8k-token text (GLM 5.3
 * Flash on OpenRouter, 2026-12-22, two runs) read 4-23% of their input from cache, the same with
 * a first request alone 4-12%, with a session id alone 17-50%, and with both 86-95%.
 */

import { createHash } from "node:crypto";

import { leaveOuterPacer } from "./pacer.ts";

/** About 1,024 tokens, the least that most providers cache; below it, waiting buys nothing. */
const MIN_CACHEABLE_CHARS = 4000;

export class SharedPrefixes {
  readonly #firstRequests = new Map<string, Promise<void>>();

  /**
   * Send one request that opens with `opening`: everything before the part that varies, system
   * prompt included. The first waits for nothing; the rest wait for it to settle, then go `ahead`
   * of queued requests, before the provider forgets the text.
   */
  async send<Reply>(
    model: string,
    opening: string,
    request: (options: { ahead: boolean; headers?: Record<string, string> }) => Promise<Reply>,
  ): Promise<Reply> {
    if (opening.length < MIN_CACHEABLE_CHARS) return request({ ahead: false });
    const digest = createHash("sha256").update(opening).digest("hex").slice(0, 32);
    const headers = { "x-session-id": `heddle-${digest}` };
    const key = `${model} ${digest}`;
    const first = this.#firstRequests.get(key);
    if (first) {
      leaveOuterPacer(); // or the questions waiting here would hold up every other call
      await first;
      return request({ ahead: true, headers });
    }
    let settle = () => {};
    this.#firstRequests.set(key, new Promise((resolveFirst) => (settle = resolveFirst)));
    try {
      return await request({ ahead: false, headers });
    } finally {
      settle(); // even on failure: the rest then go without a cache rather than one at a time
    }
  }
}
