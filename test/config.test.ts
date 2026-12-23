/// <reference types="vite/client" />
import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import cloudflareConfig, {
  previewBucket,
  previewHost,
  productionBucket,
  productionHost
} from "../cloudflare.config";
import { resetVerifierCacheForTests } from "../src/auth";
import worker from "../src/index";
import type { FeedEnv } from "../src/types";

type WorkerConfig = ReturnType<typeof cloudflareConfig>["worker"];
type Domain = string | { hostname: string; production: boolean; previews: boolean };

const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
const sleetConfigs = import.meta.glob("../eng/sleet*.json", { query: "?raw", import: "default", eager: true });

type SleetSource = { name: string; bucketName: string; serviceURL: string; baseURI: string };

function sleetSources(file: string): SleetSource[] {
  const raw = sleetConfigs[`../eng/${file}`];
  expect(raw, `eng/${file}`).toBeTypeOf("string");
  return (JSON.parse(String(raw)) as { sources: SleetSource[] }).sources;
}

function workerFor(isPreview: boolean): WorkerConfig {
  return cloudflareConfig({ isPreview, mode: "production" }).worker;
}

function hostnames(config: WorkerConfig): string[] {
  return (config.domains as Domain[]).map((domain) => (typeof domain === "string" ? domain : domain.hostname));
}

function r2Buckets(config: WorkerConfig): string[] {
  return Object.values(config.env as unknown as Record<string, { type: string; name?: string }>)
    .filter((binding) => binding.type === "r2")
    .map((binding) => binding.name ?? "");
}

function secretNames(config: WorkerConfig): string[] {
  return Object.entries(config.env as unknown as Record<string, { type: string }>)
    .filter(([, binding]) => binding.type === "secret")
    .map(([name]) => name);
}

describe("Worker configuration", () => {
  const production = workerFor(false);
  const preview = workerFor(true);

  it.each([
    ["production", production],
    ["preview", preview]
  ])("keeps workers.dev and Version URLs off for %s", (_name, config) => {
    expect(config.workersDev).toBe(false);
    expect(config.previewUrls).toBe(false);
    expect(config).not.toHaveProperty("routes");
    expect(config.name).toBe("nuget-feed");
  });

  it("serves production at the feed host from the production bucket and readies the preview host", () => {
    expect(production.domains).toEqual([
      productionHost,
      { hostname: previewHost, production: false, previews: true }
    ]);
    expect(r2Buckets(production)).toEqual([productionBucket]);
    expect(secretNames(production)).toEqual(["READ_VERIFIERS"]);
  });

  it("names no production host, bucket or secret in the preview configuration", () => {
    expect(hostnames(preview)).toEqual([previewHost]);
    expect(preview.domains).toEqual([{ hostname: previewHost, production: false, previews: true }]);
    expect(r2Buckets(preview)).toEqual([previewBucket]);
    expect(previewBucket).not.toBe(productionBucket);
    expect(secretNames(preview).sort()).toEqual(["ACCESS_AUD", "ACCESS_TEAM_DOMAIN"]);
    for (const secret of secretNames(production)) {
      expect(preview.env).not.toHaveProperty(secret);
    }

    // The Worker keeps its name for Previews; its bindings and domains must not name production.
    expect(JSON.stringify(preview.domains)).not.toContain(productionHost);
    expect(JSON.stringify(preview.env)).not.toContain(`"${productionBucket}"`);
    expect(JSON.stringify(preview.env)).not.toContain(productionHost);
  });

  it("points the preview Sleet config only at the preview bucket and host", () => {
    const [source, ...others] = sleetSources("sleet.preview.json");
    expect(others).toEqual([]);
    expect(source.name).toBe("preview");
    expect(source.bucketName).toBe(previewBucket);
    const base = new URL(source.baseURI);
    expect(base.protocol).toBe("https:");
    expect(base.hostname.endsWith(`.${previewHost}`)).toBe(true);
    expect(source.serviceURL).toBe("https://$CLOUDFLARE_ACCOUNT_ID$.r2.cloudflarestorage.com");

    const text = String(sleetConfigs["../eng/sleet.preview.json"]);
    expect(text).not.toContain(productionHost);
    expect(text).not.toContain(`"${productionBucket}"`);
    expect(text).not.toMatch(/accessKey|secret|password|token/i);

    const [feed] = sleetSources("sleet.json");
    expect(feed.bucketName).toBe(productionBucket);
    expect(new URL(feed.baseURI).hostname).toBe(productionHost);
  });

  it("keeps the preview host outside the production host, so their Access cookies stay apart", () => {
    expect(previewHost.endsWith(`.${productionHost}`)).toBe(false);
    expect(productionHost.endsWith(`.${previewHost}`)).toBe(false);
  });

  it("puts no host or bucket name in the Worker code, so nothing can fall back to production", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(5);
    for (const [path, source] of Object.entries(sources)) {
      for (const name of [productionHost, previewHost, productionBucket, previewBucket, "jamesconsulting"]) {
        expect(String(source), `${path} names ${name}`).not.toContain(name);
      }
    }
  });
});

describe("a preview missing its bindings", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetVerifierCacheForTests();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  function previewRequest(headers: Record<string, string> = {}): Request {
    return new Request(`https://main.${previewHost}/index.json`, { headers });
  }

  it("fails closed without its bucket", async () => {
    const response = await worker.fetch(previewRequest(), {
      ACCESS_TEAM_DOMAIN: "feed-test.cloudflareaccess.com",
      ACCESS_AUD: "0".repeat(64)
    } as FeedEnv, createExecutionContext());
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("misconfigured");
  });

  it("fails closed without any sign-in secret", async () => {
    const response = await worker.fetch(previewRequest({ Authorization: `Basic ${btoa("ci:test-password")}` }), {
      FEED: env.FEED
    } as FeedEnv, createExecutionContext());
    expect(response.status).toBe(500);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("fails closed with only one Access secret", async () => {
    const response = await worker.fetch(previewRequest({ Cookie: "CF_Authorization=a.b.c" }), {
      FEED: env.FEED,
      ACCESS_AUD: "0".repeat(64)
    } as FeedEnv, createExecutionContext());
    expect(response.status).toBe(500);
  });

  it("refuses requests without an Access token when only Access is set up", async () => {
    const response = await worker.fetch(previewRequest(), {
      FEED: env.FEED,
      ACCESS_TEAM_DOMAIN: "feed-test.cloudflareaccess.com",
      ACCESS_AUD: "0".repeat(64)
    } as FeedEnv, createExecutionContext());
    expect(response.status).toBe(401);
  });
});
