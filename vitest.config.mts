import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const assetsDirectory = existsSync("./dist/client/index.html") ? "./dist/client" : "./test/assets";

export default defineConfig({
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  plugins: [
    cloudflareTest({
      miniflare: {
        assets: {
          binding: "ASSETS",
          directory: assetsDirectory,
        },
        bindings: {
          ACCESS_TEAM_DOMAIN: "https://test-team.cloudflareaccess.com",
          ACCESS_AUD: "test-admin-audience",
          SCREEN_ACCESS_AUD: "test-screen-audience",
          LOCAL_ADMIN_BYPASS: "true",
          LOCAL_SCREEN_BYPASS: "true",
          LOCAL_TURNSTILE_TEST_MODE: "false",
          RELEASE_SHA: "test-release-sha",
          TURNSTILE_HOSTNAME: "example.com",
        },
      },
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    include: ["worker/**/*.test.ts", "test/**/*.test.ts", "test/**/*.test.mjs"],
    testTimeout: 10_000,
  },
});
