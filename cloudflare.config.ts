import { bindings, defineConfig } from "cf/config";

export const productionHost = "nuget.jamesconsulting.biz";
export const productionBucket = "nuget-feed";

// Previews are publicly reachable and built from branches of this public repository. They get their
// own host, bucket and secrets and never the production ones. The preview host is not under the
// production host, so neither shares the other's Access cookie.
export const previewHost = "nuget-preview.jamesconsulting.biz";
export const previewBucket = "nuget-feed-preview";

// Production deploys apply domains; preview uploads use the domains already applied.
const previewDomain = { hostname: previewHost, production: false, previews: true };

const shared = {
  name: "nuget-feed",
  compatibilityDate: "2026-08-27",
  entrypoint: "./src/index.ts",
  // No workers.dev route and no Version URLs: a Version URL runs with the production bindings.
  workersDev: false,
  previewUrls: false,
  observability: { enabled: true, logs: { enabled: true, invocationLogs: false } }
} as const;

export default defineConfig(({ isPreview }) => ({
  worker: isPreview
    ? {
        ...shared,
        domains: [previewDomain],
        env: {
          FEED: bindings.r2({ name: previewBucket }),
          ACCESS_TEAM_DOMAIN: bindings.secret(),
          ACCESS_AUD: bindings.secret()
        }
      }
    : {
        ...shared,
        domains: [productionHost, previewDomain],
        env: {
          FEED: bindings.r2({ name: productionBucket }),
          READ_VERIFIERS: bindings.secret()
        }
      }
}));