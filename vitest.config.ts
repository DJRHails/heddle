import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineConfig } from "vitest/config";

// Saved provider limits go to a scratch cache, never the developer's own.
const XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "heddle-test-cache-"));

// Files share a worker's modules, which saves loading them 14 more times; a test that stubs a
// global or the clock puts it back in afterEach.
export default defineConfig({ test: { env: { XDG_CACHE_HOME }, isolate: false } });
