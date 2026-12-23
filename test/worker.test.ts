import { createExecutionContext, env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedEnv } from "../src/types";
import { authenticate, resetVerifierCacheForTests } from "../src/auth";
import worker from "../src/index";
import { normalizeRoute } from "../src/routes";
import { evaluatePreconditions } from "../src/preconditions";
import feedIndex from "./fixtures/feed/index.json";
import packageAssets from "./fixtures/assets-package/assets.json";
import cloudflareConfig from "../cloudflare.config";

const credentials = {
  ci: "test-password",
  pc: "other-password"
};
const verifierValues = [
  "75debe37cf337e8eb877623d4ddcd2594f10f8784638618c5daeebca14681e4a",
  "ceefcd005b987439cb918770f49fd3141064cc7e4c0e131799ac8901659d8703"
];

function basic(username: string, password: string): string {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

function request(path: string, options: RequestInit = {}): Request {
  return new Request(`https://nuget.jamesconsulting.biz/${path}`, options);
}

const iconBytes = Uint8Array.from(atob(packageAssets.iconBase64), (byte) => byte.charCodeAt(0));
const galleryHtml = "<!DOCTYPE html><title>Sleet package feed</title><p>gallery fixture</p>\n";
const fixtureObjects: Record<string, string | Uint8Array> = {
  "index.json": JSON.stringify(feedIndex),
  "index.html": galleryHtml,
  "registration/anonymize.engine/index.json": "{}",
  "registration/anonymize.engine/1.1.0.json": "{}",
  "registration/_example/index.json": "{}",
  "registration/_example/1.0.0.json": "{}",
  "flatcontainer/anonymize.engine/index.json": '{"versions":["1.0.0","1.1.0"]}',
  "flatcontainer/anonymize.engine/1.1.0/anonymize.engine.1.1.0.nupkg": "fixture package",
  "flatcontainer/anonymize.engine/1.1.0/anonymize.engine.nuspec": "<package />",
  "flatcontainer/_example/index.json": '{"versions":["1.0.0"]}',
  "flatcontainer/_example/1.0.0/_example.1.0.0.nupkg": "underscore fixture package",
  "flatcontainer/_example/1.0.0/_example.nuspec": "<package />",
  "flatcontainer/example.assets/1.0.0/icon": iconBytes,
  "flatcontainer/example.assets/1.0.0/readme": packageAssets.readme,
  "search/query": '{"data":[]}',
  "autocomplete/query": '{"data":[]}',
  "sleet.packageindex.json": '{"packages":{"Anonymize.Engine":["1.1.0","1.0.0"]},"symbols":{}}'
};
// Sleet writes these next to the feed. They are seeded so that a 404 shows the route is closed.
const managementObjects: Record<string, string> = {
  "sleet.settings.json": '{"feedSettings":[]}',
  "sleet.symbols.packageindex.json": '{"packages":{}}',
  ".lock": "locked",
  "catalog/index.json": "{}",
  "badges/v/anonymize.engine.svg": "<svg />",
  "symbols/fixture.pdb": "pdb"
};
const pageSecurityHeaders = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff"
};
const fileSecurityHeaders = {
  ...pageSecurityHeaders,
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
  "Cross-Origin-Opener-Policy": null
};

function expectHeaders(response: Response, expected: Record<string, string | null>): void {
  for (const [name, value] of Object.entries(expected)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

async function seedFeed(): Promise<void> {
  for (const [key, value] of Object.entries({ ...fixtureObjects, ...managementObjects })) {
    await env.FEED.put(key, value, {
      httpMetadata: { contentType: key.endsWith(".json") ? "application/json" : "application/octet-stream" }
    });
  }
}

describe("private feed Worker", () => {
  beforeAll(seedFeed);
  beforeEach(() => {
    vi.restoreAllMocks();
    resetVerifierCacheForTests();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it.each([false, true])("uses the Free plan default CPU limit without an explicit limit (preview: %s)", (isPreview) => {
    expect(cloudflareConfig({ isPreview, mode: "production" }).worker).not.toHaveProperty("limits");
  });

  it("challenges unauthenticated requests with a non-cacheable response", async () => {
    const response = await SELF.fetch(request("index.json"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expectHeaders(response, fileSecurityHeaders);
    expect(await response.text()).toBe("unauthorized");
  });

  it.each([
    "Bearer abc",
    "Basic !!!",
    `Basic ${btoa("ci:\u00ff")}`,
    `Basic ${btoa("missing-colon")}`,
    `Basic ${btoa(`ci:${"x".repeat(513)}`)}`,
    `Basic ${"A".repeat(1025)}`
  ])("returns a uniform 401 for malformed credentials", async (authorization) => {
    const response = await SELF.fetch(request("index.json", { headers: { Authorization: authorization } }));
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("unauthorized");
  });

  it("does not distinguish unknown usernames from bad passwords", async () => {
    const wrongPassword = await SELF.fetch(request("index.json", {
      headers: { Authorization: basic("ci", "wrong") }
    }));
    const unknownUser = await SELF.fetch(request("index.json", {
      headers: { Authorization: basic("absent", "wrong") }
    }));
    for (const response of [wrongPassword, unknownUser]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(await wrongPassword.text()).toBe(await unknownUser.text());
  });

  it("accepts both active credentials and revocation when a verifier is removed", async () => {
    const activeEnv = env as unknown as FeedEnv;
    for (const [username, password] of Object.entries(credentials)) {
      expect((await authenticate(new Request("https://example.test", {
        headers: { Authorization: basic(username, password) }
      }), activeEnv)).result.ok).toBe(true);
    }

    const singleVerifierEnv: FeedEnv = {
      ...activeEnv,
      READ_VERIFIERS: JSON.stringify({ ci: verifierValues[0] })
    };
    resetVerifierCacheForTests();
    const revoked = await authenticate(new Request("https://example.test", {
      headers: { Authorization: basic("pc", credentials.pc) }
    }), singleVerifierEnv);
    expect(revoked.result.ok).toBe(false);
  });

  it("compares against every configured verifier without an early exit", async () => {
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean;
    };
    if (subtle.timingSafeEqual === undefined) {
      Object.defineProperty(subtle, "timingSafeEqual", {
        configurable: true,
        value: (left: ArrayBuffer, right: ArrayBuffer) => {
          const a = new Uint8Array(left);
          const b = new Uint8Array(right);
          let diff = a.length ^ b.length;
          for (let index = 0; index < Math.min(a.length, b.length); index += 1) diff |= a[index] ^ b[index];
          return diff === 0;
        }
      });
    }
    const spy = vi.spyOn(subtle, "timingSafeEqual");
    await SELF.fetch(request("index.json", {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it.each(["", "{", "[]", "{}", '{"ci":"invalid"}'])(
    "fails closed for invalid verifier config",
    async (readVerifiers) => {
    resetVerifierCacheForTests();
    const result = await authenticate(
      new Request("https://example.test"),
      { ...env, READ_VERIFIERS: readVerifiers } as unknown as FeedEnv
    );
    expect(result.configured).toBe(false);
    }
  );

  it.each(["PUT", "POST", "DELETE", "PATCH", "OPTIONS"])(
    "rejects %s before touching R2",
    async (method) => {
      const get = vi.spyOn(env.FEED, "get");
      const response = await SELF.fetch(request("index.json", { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, HEAD");
      expect(get).not.toHaveBeenCalled();
    }
  );

  it.each(Object.keys(fixtureObjects))("serves allowed fixture resource %s", async (key) => {
    const response = await SELF.fetch(request(key, {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.status, key).toBe(200);
    expect(response.headers.get("ETag")).toBeTruthy();
    expect(response.headers.get("Content-Length")).toBe(String(fixtureObjects[key].length));
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expectHeaders(response, key === "index.html" ? pageSecurityHeaders : fileSecurityHeaders);
    if (key === "index.html") {
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    }
    if (key.endsWith(".json") || key.endsWith(".nuspec") || key.startsWith("search/") || key.startsWith("autocomplete/")) {
      expect(response.headers.get("Content-Type")).toBe(
        key.endsWith(".nuspec") ? "application/octet-stream" : "application/json; charset=utf-8"
      );
    }
  });

  it("returns HEAD headers without a body", async () => {
    const response = await SELF.fetch(request("index.json", {
      method: "HEAD",
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(response.headers.get("ETag")).toBeTruthy();
  });

  it("returns 304 for a matching conditional request", async () => {
    const headers = { Authorization: basic("ci", credentials.ci) };
    const first = await SELF.fetch(request("index.json", { headers }));
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();
    const second = await SELF.fetch(request("index.json", {
      headers: { ...headers, "If-None-Match": etag! }
    }));
    expect(second.status).toBe(304);
    expect(second.headers.get("ETag")).toBe(etag);
    expect(second.headers.get("Cache-Control")).toBe("private, no-store");

    const packageKey = "flatcontainer/anonymize.engine/1.1.0/anonymize.engine.1.1.0.nupkg";
    const packageResponse = await SELF.fetch(request(packageKey, { headers }));
    const packageEtag = packageResponse.headers.get("ETag");
    const packageNotModified = await SELF.fetch(request(packageKey, {
      headers: { ...headers, "If-None-Match": packageEtag! }
    }));
    expect(packageNotModified.status).toBe(304);
    expect(packageNotModified.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("prevents cached package responses from surviving credential revocation", async () => {
    const key = "flatcontainer/anonymize.engine/1.1.0/anonymize.engine.1.1.0.nupkg";
    const headers = { Authorization: basic("ci", credentials.ci) };
    const packageResponse = await SELF.fetch(request(key, { headers }));
    expect(packageResponse.status).toBe(200);
    expect(packageResponse.headers.get("Cache-Control")).toBe("private, no-store");
    const etag = packageResponse.headers.get("ETag");
    expect(etag).toBeTruthy();

    const conditional = await SELF.fetch(request(key, {
      headers: { ...headers, "If-None-Match": etag! }
    }));
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("Cache-Control")).toBe("private, no-store");

    resetVerifierCacheForTests();
    const revoked = await worker.fetch(request(key, { headers }), {
      ...env,
      READ_VERIFIERS: JSON.stringify({ pc: verifierValues[1] })
    } as FeedEnv, createExecutionContext());
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("serves the package fixture's icon and readme but rejects neighboring paths", async () => {
    for (const [asset, content] of Object.entries({
      icon: iconBytes, readme: new TextEncoder().encode(packageAssets.readme)
    })) {
      const response = await SELF.fetch(request(`flatcontainer/example.assets/1.0.0/${asset}`, {
        headers: { Authorization: basic("ci", credentials.ci) }
      }));
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(content);
    }
    for (const name of ["icons", "readme.md", "icon.svg"]) {
      expect(normalizeRoute(`/flatcontainer/example.assets/1.0.0/${name}`)).toBeNull();
    }
  });

  it.each(["GET", "HEAD"])("evaluates conditional requests and precedence for %s", async (method) => {
    const authorization = basic("ci", credentials.ci);
    const first = await SELF.fetch(request("index.json", { headers: { Authorization: authorization } }));
    const etag = first.headers.get("ETag")!;
    const cases: Array<[Record<string, string>, number]> = [
      [{ "If-Match": '"stale"' }, 412],
      [{ "If-Match": `W/${etag}` }, 412],
      [{ "If-Match": `"stale", ${etag}` }, 200],
      [{ "If-Match": "*" }, 200],
      [{ "If-None-Match": `W/${etag}` }, 304],
      [{ "If-None-Match": "*" }, 304],
      [{ "If-Match": '"stale"', "If-None-Match": etag }, 412],
      [{ "If-Match": etag, "If-Unmodified-Since": "Thu, 01 Jan 1970 00:00:00 GMT" }, 200],
      [{ "If-None-Match": '"stale"', "If-Modified-Since": "Thu, 01 Jan 3000 00:00:00 GMT" }, 200],
      [{ "If-Unmodified-Since": "Thu, 01 Jan 1970 00:00:00 GMT" }, 412],
      [{ "If-Unmodified-Since": "1970-01-01T00:00:00.000Z" }, 200],
      [{ "If-Unmodified-Since": "Sat, 31 Feb 2024 00:00:00 GMT" }, 200],
      [{ "If-Unmodified-Since": "Saturday, 31-Feb-24 00:00:00 GMT" }, 200],
      [{ "If-Unmodified-Since": "Sat Feb 31 00:00:00 2024" }, 200],
      [{ "If-Unmodified-Since": "Thu, 29 Feb 2024 00:00:00 GMT" }, 412],
      [{ "If-Modified-Since": "Thu, 01 Jan 3000 00:00:00 GMT" }, 304],
      [{ "If-Modified-Since": "invalid" }, 200]
    ];
    for (const [conditions, status] of cases) {
      const response = await SELF.fetch(request("index.json", {
        method, headers: { Authorization: authorization, ...conditions }
      }));
      expect(response.status, JSON.stringify(conditions)).toBe(status);
      if (status === 304) expect(response.headers.get("ETag")).toBe(etag);
      if (status === 304 || method === "HEAD") expect(await response.text()).toBe("");
      else if (status === 412) expect(await response.text()).toBe("precondition failed");
      else await response.arrayBuffer();
    }
    const missing = await SELF.fetch(request("flatcontainer/missing/index.json", {
      method, headers: { Authorization: authorization, "If-Match": "*" }
    }));
    expect(missing.status).toBe(404);
  });

  it.each([
    ["2026-12-20T00:00:00Z", "01-Jan-50 00:00:00", "01 Jan 2050 00:00:00"],
    ["2026-12-20T00:00:00Z", "01-Jan-76 00:00:00", "01 Jan 2076 00:00:00"],
    ["2026-12-20T00:00:00Z", "31-Dec-76 00:00:00", "31 Dec 1976 00:00:00"],
    // The exact 50-year cutoff is included, not considered more than 50 years ahead.
    ["2026-12-20T00:00:00Z", "20-Dec-76 00:00:00", "20 Dec 2076 00:00:00"],
    ["2026-12-20T00:00:00Z", "01-Jan-77 00:00:00", "01 Jan 1977 00:00:00"],
    ["2026-12-20T00:00:00Z", "01-Jan-49 00:00:00", "01 Jan 2049 00:00:00"],
    ["2026-12-20T00:00:00Z", "01-Jan-26 00:00:00", "01 Jan 2026 00:00:00"],
    ["2026-12-20T12:34:56Z", "20-Dec-76 12:34:55", "20 Dec 2076 12:34:55"],
    ["2026-12-20T12:34:56Z", "20-Dec-76 12:34:56", "20 Dec 2076 12:34:56"],
    ["2026-12-20T12:34:56Z", "20-Dec-76 12:34:57", "20 Dec 1976 12:34:57"],
    ["2026-01-01T00:00:00Z", "31-Dec-76 00:00:00", "31 Dec 1976 00:00:00"],
    ["2099-12-20T00:00:00Z", "01-Jan-49 00:00:00", "01 Jan 2149 00:00:00"],
    ["2099-12-20T00:00:00Z", "01-Jan-00 00:00:00", "01 Jan 2100 00:00:00"],
    ["2099-12-20T00:00:00Z", "01-Jan-50 00:00:00", "01 Jan 2050 00:00:00"],
    ["2026-12-20T00:00:00Z", "29-Feb-28 00:00:00", "29 Feb 2028 00:00:00"],
    ["2024-02-29T12:00:00Z", "28-Feb-74 12:00:00", "28 Feb 2074 12:00:00"],
    ["2024-02-29T12:00:00Z", "01-Mar-74 00:00:00", "01 Mar 1974 00:00:00"]
  ])("interprets RFC 850 date at %s: %s as %s", (now, shortDate, fullDate) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
    const date = `Saturday, ${shortDate} GMT`;
    const imf = `Sat, ${fullDate} GMT`;
    const time = Date.parse(imf);
    for (const [offset, modifiedStatus, unmodifiedStatus] of [
      [-1000, 304, null],
      [0, 304, null],
      [1000, null, 412]
    ] as const) {
      const object = { uploaded: new Date(time + offset), httpEtag: '"fixture"' };
      for (const [name, expected] of [
        ["If-Modified-Since", modifiedStatus],
        ["If-Unmodified-Since", unmodifiedStatus]
      ] as const) {
        const evaluate = (value: string) => evaluatePreconditions(request("index.json", {
          headers: { [name]: value }
        }), object);
        expect(evaluate(date)).toBe(expected);
        expect(evaluate(date)).toBe(evaluate(imf));
      }
    }
  });

  it("ignores an impossible RFC 850 leap day", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T00:00:00Z"));
    const object = { uploaded: new Date("2026-01-01T00:00:00Z"), httpEtag: '"fixture"' };
    for (const name of ["If-Modified-Since", "If-Unmodified-Since"]) {
      expect(evaluatePreconditions(request("index.json", {
        headers: { [name]: "Saturday, 29-Feb-27 00:00:00 GMT" }
      }), object)).toBeNull();
    }
  });

  it("evaluates HEAD preconditions without calling R2 get", async () => {
    const get = vi.spyOn(env.FEED, "get");
    const head = vi.spyOn(env.FEED, "head");
    const object = await env.FEED.head("index.json");
    const response = await worker.fetch(request("index.json", {
      method: "HEAD",
      headers: { Authorization: basic("ci", credentials.ci), "If-None-Match": object!.httpEtag }
    }), env, createExecutionContext());
    expect(response.status).toBe(304);
    expect(get).not.toHaveBeenCalled();
    expect(head).toHaveBeenCalledWith("index.json");
  });

  it("uses no-store caching and manual encoding for encoded package objects", async () => {
    const key = "flatcontainer/anonymize.engine/1.1.0/anonymize.engine.1.1.0.nupkg";
    await env.FEED.put(key, "encoded fixture", {
      httpMetadata: { contentType: "application/octet-stream", contentEncoding: "gzip" }
    });
    const response = await SELF.fetch(request(key, {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.headers.get("Content-Encoding")).toBe("gzip");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    await env.FEED.put(key, fixtureObjects[key], {
      httpMetadata: { contentType: "application/octet-stream" }
    });
  });

  it("returns a no-store 404 for missing content", async () => {
    const response = await SELF.fetch(request("flatcontainer/anonymize.engine/index.json", {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.status).toBe(200);
    const missing = await SELF.fetch(request("flatcontainer/unknown/index.json", {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it.each([
    ".feedlock",
    ...Object.keys(managementObjects),
    "index.htm",
    "Index.html",
    "index.html/",
    "index.json/",
    "flatcontainer%2fanonymize.engine/index.json",
    "flatcontainer//anonymize.engine/index.json",
    "INDEX.JSON",
    "/"
  ])("denies path %s without an R2 read", async (path) => {
    const get = vi.spyOn(env.FEED, "get");
    const head = vi.spyOn(env.FEED, "head");
    const response = await SELF.fetch(request(path, {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.status).toBe(404);
    expectHeaders(response, fileSecurityHeaders);
    expect(get).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  it.each(["", "index.html"])("serves the gallery page at /%s with page headers", async (path) => {
    const headers = { Authorization: basic("ci", credentials.ci) };
    const response = await SELF.fetch(request(path, { headers }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expectHeaders(response, pageSecurityHeaders);
    expect(await response.text()).toBe(galleryHtml);

    const head = await SELF.fetch(request(path, { method: "HEAD", headers }));
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expectHeaders(head, pageSecurityHeaders);
    expect(await head.text()).toBe("");

    const notModified = await SELF.fetch(request(path, {
      headers: { ...headers, "If-None-Match": response.headers.get("ETag")! }
    }));
    expect(notModified.status).toBe(304);
    expectHeaders(notModified, pageSecurityHeaders);
  });

  it.each(["", "index.html"])("challenges /%s without credentials before reading R2", async (path) => {
    const get = vi.spyOn(env.FEED, "get");
    const head = vi.spyOn(env.FEED, "head");
    for (const method of ["GET", "HEAD"]) {
      const response = await SELF.fetch(request(path, { method }));
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
      expectHeaders(response, fileSecurityHeaders);
    }
    const wrong = await SELF.fetch(request(path, { headers: { Authorization: basic("ci", "wrong") } }));
    expect(wrong.status).toBe(401);
    const post = await SELF.fetch(request(path, {
      method: "POST", headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
    expect(get).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  it("returns 404 at / when the feed has no gallery page", async () => {
    await env.FEED.delete("index.html");
    try {
      for (const path of ["", "index.html"]) {
        const response = await SELF.fetch(request(path, {
          headers: { Authorization: basic("ci", credentials.ci) }
        }));
        expect(response.status, path).toBe(404);
        expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      }
    } finally {
      await env.FEED.put("index.html", galleryHtml);
    }
  });

  it("keeps the package index closed while the feed has no gallery page", async () => {
    const headers = { Authorization: basic("ci", credentials.ci) };
    const open = await SELF.fetch(request("sleet.packageindex.json", { headers }));
    expect(open.status).toBe(200);
    expect(open.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await open.text()).toBe(fixtureObjects["sleet.packageindex.json"]);

    await env.FEED.delete("index.html");
    try {
      for (const method of ["GET", "HEAD"]) {
        const get = vi.spyOn(env.FEED, "get");
        const head = vi.spyOn(env.FEED, "head");
        const closed = await SELF.fetch(request("sleet.packageindex.json", { method, headers }));
        expect(closed.status, method).toBe(404);
        expectHeaders(closed, fileSecurityHeaders);
        expect(get).not.toHaveBeenCalled();
        expect(head.mock.calls).toEqual([["index.html"]]);
        vi.restoreAllMocks();
      }
    } finally {
      await env.FEED.put("index.html", galleryHtml);
    }
  });

  it("challenges the package index without credentials before reading R2", async () => {
    const get = vi.spyOn(env.FEED, "get");
    const head = vi.spyOn(env.FEED, "head");
    const response = await SELF.fetch(request("sleet.packageindex.json"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
    expect(get).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  it("returns 503 when R2 throws while checking for the gallery page", async () => {
    const head = vi.spyOn(env.FEED, "head").mockRejectedValue(new Error("fixture failure"));
    const response = await SELF.fetch(request("sleet.packageindex.json", {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.status).toBe(503);
    expect(head).toHaveBeenCalledWith("index.html");
  });

  it("maps the gallery paths to the page without sharing route objects", () => {
    const root = normalizeRoute("/");
    expect(root).toEqual({ key: "index.html", requestClass: "gallery" });
    root!.key = "sleet.settings.json";
    expect(normalizeRoute("/")?.key).toBe("index.html");
    expect(normalizeRoute("/index.html")).toEqual({ key: "index.html", requestClass: "gallery" });
    expect(normalizeRoute("/sleet.packageindex.json")).toEqual({
      key: "sleet.packageindex.json", requestClass: "gallery", requiresGalleryPage: true
    });
  });

  it.each([
    "/../index.json",
    "/%2e%2e/index.json",
    "/flatcontainer\\anonymize.engine/index.json",
    "/flatcontainer//anonymize.engine/index.json",
    "/flatcontainer%2fanonymize.engine/index.json"
  ])("rejects unsafe raw path %s", (path) => {
    expect(normalizeRoute(path)).toBeNull();
  });

  it("allows underscores in package IDs and rejects build metadata in normalized paths", () => {
    expect(normalizeRoute("/flatcontainer/a_b/index.json")?.key).toBe("flatcontainer/a_b/index.json");
    expect(normalizeRoute("/flatcontainer/a_b/1.0.0/a_b.1.0.0.nupkg")?.requestClass).toBe("nupkg");
    expect(normalizeRoute("/flatcontainer/a_b/1.0.0+build/a_b.1.0.0+build.nupkg")).toBeNull();
  });

  it("serves flat-container resources for package IDs and files starting with underscores", async () => {
    const paths = [
      "registration/_example/index.json",
      "registration/_example/1.0.0.json",
      "flatcontainer/_example/index.json",
      "flatcontainer/_example/1.0.0/_example.1.0.0.nupkg",
      "flatcontainer/_example/1.0.0/_example.nuspec"
    ];
    for (const path of paths) {
      expect(normalizeRoute(`/${path}`)?.key).toBe(path);
    }
    for (const path of [
      "/registration/_example/../index.json",
      "/registration/_example/%2findex.json",
      "/registration/_example/%2e%2e/index.json",
      "/registration/_example/invalid%00.json"
    ]) expect(normalizeRoute(path)).toBeNull();
    for (const path of paths) {
      const response = await SELF.fetch(request(path, {
        headers: { Authorization: basic("ci", credentials.ci) }
      }));
      expect(response.status, path).toBe(200);
    }
  });

  it("allows all feed index resource URLs", async () => {
    const index = feedIndex as {
      resources: Array<{ "@id": string; "@type": string }>;
    };
    for (const resource of index.resources) {
      const base = new URL(resource["@id"]).pathname.slice(1);
      const path = base.endsWith("/")
        ? `${base}anonymize.engine/index.json`
        : base;
      const response = await SELF.fetch(request(path, {
        headers: { Authorization: basic("ci", credentials.ci) }
      }));
      expect(response.status, path).toBe(200);
    }
  });

  it("returns 503 when R2 throws", async () => {
    const get = vi.spyOn(env.FEED, "get").mockRejectedValue(new Error("fixture failure"));
    const response = await SELF.fetch(request("index.json", {
      headers: { Authorization: basic("ci", credentials.ci) }
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("30");
    get.mockRestore();
  });

  it("rejects HTTP requests without a challenge", async () => {
    const response = await worker.fetch(new Request("http://feed.example/index.json"), env, createExecutionContext());
    expect(response.status).toBe(400);
    expect(response.headers.has("WWW-Authenticate")).toBe(false);
  });

  it.each([undefined, "{", "{}"])(
    "returns 500 for invalid auth configuration without reading R2",
    async (readVerifiers) => {
    const get = vi.spyOn(env.FEED, "get");
    const response = await worker.fetch(
      request("index.json"),
      { ...env, READ_VERIFIERS: readVerifiers } as unknown as FeedEnv,
      createExecutionContext()
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(get).not.toHaveBeenCalled();
    }
  );

  it("treats a missing verifier binding as misconfiguration", async () => {
    resetVerifierCacheForTests();
    const result = await authenticate(
      new Request("https://example.test"),
      { ...env, READ_VERIFIERS: undefined } as unknown as FeedEnv
    );
    expect(result.configured).toBe(false);
  });

  it("reports a missing FEED binding as a configuration error", async () => {
    const logger = vi.spyOn(console, "log").mockImplementation(() => {});
    const response = await worker.fetch(
      request("index.json"),
      { READ_VERIFIERS: env.READ_VERIFIERS } as FeedEnv,
      createExecutionContext()
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(JSON.parse(String(logger.mock.calls[0][0])).err).toBe("config");
  });

  it("logs only the allowlisted fields and never credential material", async () => {
    const logger = vi.spyOn(console, "log").mockImplementation(() => {});
    await SELF.fetch(request("index.json", {
      headers: { Authorization: basic("ci", credentials.ci), "cf-ray": "fixture-ray" }
    }));
    const line = String(logger.mock.calls[0][0]);
    const record = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(["auth", "class", "err", "method", "ms", "ray", "reader", "status"]);
    expect(record.reader).toBe("ci");
    expect(record.auth).toBe("basic");
    expect(record.ray).toBe("fixture-ray");
    expect(line).not.toContain(credentials.ci);
    expect(line).not.toContain(btoa(`ci:${credentials.ci}`));
  });

  it("logs gallery page reads in the gallery class", async () => {
    const logger = vi.spyOn(console, "log").mockImplementation(() => {});
    await SELF.fetch(request("", { headers: { Authorization: basic("ci", credentials.ci) } }));
    const record = JSON.parse(String(logger.mock.calls[0][0])) as Record<string, unknown>;
    expect(record.class).toBe("gallery");
    expect(record.status).toBe(200);
  });
});
