import os from "os";
import path from "path";
import { defineConfig } from "vitest/config";

// Tests must never write into the running app's data/runtime (they did on the AI Studio
// container and showed up as WO-0043..45 on the live dashboard). Send them to a temp dir.
export default defineConfig({
  test: {
    env: {
      MD_RUNTIME_DIR: path.join(os.tmpdir(), `md-test-runtime-${process.pid}`),
      CMMS_PROVIDER: "mock",
      LOG_FORMAT: "text",
    },
  },
});
