import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineConfig } from "vitest/config";

// Saved provider limits go to a scratch cache, never the developer's own.
const XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "heddle-test-cache-"));

export default defineConfig({ test: { env: { XDG_CACHE_HOME } } });
