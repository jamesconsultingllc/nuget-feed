import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "src/index.ts",
      miniflare: {
        compatibilityDate: "2026-08-27",
        bindings: {
          READ_VERIFIERS: JSON.stringify({
            ci: "75debe37cf337e8eb877623d4ddcd2594f10f8784638618c5daeebca14681e4a",
            pc: "ceefcd005b987439cb918770f49fd3141064cc7e4c0e131799ac8901659d8703"
          })
        },
        r2Buckets: ["FEED"]
      }
    })
  ],
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "istanbul",
      include: ["src/**/*.ts"],
      reporter: ["text", "lcov"],
      thresholds: { lines: 90, functions: 90, branches: 90, statements: 90 }
    }
  }
});
