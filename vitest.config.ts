import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^#lib\/(.*)\.js$/,
        replacement: fileURLToPath(new URL("./lib/$1.ts", import.meta.url)),
      },
      {
        find: /^#engine\/(.*)\.js$/,
        replacement: fileURLToPath(new URL("./engine/$1.ts", import.meta.url)),
      },
    ],
  },
  test: {
    /** The tests read their own company config, not the one in `config/`. */
    env: {
      OUTBOUND_CONFIG_DIR: fileURLToPath(
        new URL("./tests/fixtures/config/", import.meta.url)
      ),
    },
    /**
     * Test files drop and recreate their tables on a TEST_DATABASE_URL server, so they take turns
     * there. On in-memory PGlite each test has its own database and files run in parallel.
     */
    fileParallelism: !process.env.TEST_DATABASE_URL,
    include: ["tests/**/*.test.ts"],
    /** PGlite starts a Postgres in WebAssembly, which is slow when every test file starts one at once. */
    testTimeout: 30_000,
  },
});
