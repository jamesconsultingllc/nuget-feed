import { bindings, defineConfig } from "cf/config";

const feedHost = "nuget-feed.example.invalid";
const bucketName = "nuget-feed";

export default defineConfig({
  worker: {
    name: "nuget-feed",
    compatibilityDate: "2026-08-27",
    entrypoint: "./src/index.ts",
    domains: [feedHost],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
    limits: { cpuMs: 10 },
    env: {
      FEED: bindings.r2({ name: bucketName }),
      READ_VERIFIERS: bindings.secret()
    }
  }
});
