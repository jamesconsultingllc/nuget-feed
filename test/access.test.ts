import { createExecutionContext, env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWK, JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { accessSettings, accessToken, resetAccessKeysForTests } from "../src/access";
import { resetVerifierCacheForTests } from "../src/auth";
import worker from "../src/index";
import type { FeedEnv } from "../src/types";

// Made-up values. Nothing here names a real Access team or application.
const team = "feed-test.cloudflareaccess.com";
const issuer = `https://${team}`;
const certsUrl = `${issuer}/cdn-cgi/access/certs`;
const audience = "3f9a1c0d5e7b2a4c6e8f0a1b3c5d7e9f1a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d";
const otherAudience = "0".repeat(64);
const email = "reader@example.test";
const basicPassword = "test-password";

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

let current: SigningKey;
let next: SigningKey;
let stranger: SigningKey;
let fetchMock: MockInstance<typeof fetch>;
let logLines: string[];

async function signingKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" };
  return { kid, privateKey, jwk };
}

// Cache tests move Date.now only. Token times come from the real clock, which jose also reads.
function now(): number {
  return Math.floor(new Date().getTime() / 1000);
}

async function token(
  key: SigningKey,
  claims: JWTPayload = {},
  header: Record<string, unknown> = {}
): Promise<string> {
  const payload: JWTPayload = {
    aud: [audience],
    iss: issuer,
    iat: now(),
    nbf: now(),
    exp: now() + 3600,
    email,
    type: "app",
    sub: "7335d417-61da-459d-899c-0a01c76a2f94",
    ...claims
  };
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined) delete payload[name];
  }
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT", ...header })
    .sign(key.privateKey);
}

function base64url(value: string | Uint8Array): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unsignedToken(header: Record<string, unknown>, signature = "c2lnbmF0dXJl"): string {
  const payload = { aud: [audience], iss: issuer, iat: now(), nbf: now(), exp: now() + 3600, email };
  return `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}.${signature}`;
}

async function hs256Token(kid: string, secret: Uint8Array<ArrayBuffer>): Promise<string> {
  const header = { alg: "HS256", kid, typ: "JWT" };
  const payload = { aud: [audience], iss: issuer, iat: now(), nbf: now(), exp: now() + 3600, email };
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const hmac = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(input)));
  return `${input}.${base64url(signature)}`;
}

function accessEnv(overrides: Partial<Record<keyof FeedEnv, unknown>> = {}): FeedEnv {
  return { ...env, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, ...overrides } as FeedEnv;
}

function feedRequest(path: string, headers: Record<string, string> = {}, method = "GET"): Request {
  return new Request(`https://nuget.jamesconsulting.biz/${path}`, { method, headers });
}

function withToken(path: string, value: string, extra: Record<string, string> = {}): Request {
  return feedRequest(path, { "Cf-Access-Jwt-Assertion": value, ...extra });
}

function withCookie(path: string, value: string, extra: Record<string, string> = {}): Request {
  return feedRequest(path, { Cookie: `theme=dark; CF_Authorization=${value}; other=1`, ...extra });
}

function basic(password = basicPassword): string {
  return `Basic ${btoa(`ci:${password}`)}`;
}

function serveKeys(...keys: SigningKey[]): void {
  fetchMock.mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== certsUrl) throw new Error(`unexpected fetch ${url}`);
    return Response.json({ keys: keys.map((key) => key.jwk), public_cert: {}, public_certs: [] });
  });
}

function certFetches(): number {
  return fetchMock.mock.calls.length;
}

function lastLog(): Record<string, unknown> {
  return JSON.parse(logLines[logLines.length - 1]) as Record<string, unknown>;
}

async function call(
  request: Request,
  feedEnv: FeedEnv = accessEnv(),
  ctx: ExecutionContext = createExecutionContext()
): Promise<Response> {
  return worker.fetch(request, feedEnv, ctx);
}

describe("Cloudflare Access sign-in", () => {
  beforeAll(async () => {
    current = await signingKey("current-kid");
    next = await signingKey("next-kid");
    stranger = await signingKey("current-kid");
    await env.FEED.put("index.json", '{"version":"3.0.0","resources":[]}', {
      httpMetadata: { contentType: "application/json" }
    });
    await env.FEED.put("index.html", "<!DOCTYPE html><title>gallery</title>\n");
    await env.FEED.put("sleet.settings.json", "{}");
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    resetVerifierCacheForTests();
    resetAccessKeysForTests();
    logLines = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logLines.push(String(line));
    });
    fetchMock = vi.spyOn(globalThis, "fetch");
    serveKeys(current);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("settings", () => {
    it.each([
      [{}, "off"],
      [{ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }, "off"],
      [{ ACCESS_TEAM_DOMAIN: team }, "misconfigured"],
      [{ ACCESS_AUD: audience }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience.toUpperCase() }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: `${audience} ` }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience.slice(1) }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: "evil.example", ACCESS_AUD: audience }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: `${team}.evil.example`, ACCESS_AUD: audience }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: `http://${team}`, ACCESS_AUD: audience }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: `${issuer}/`, ACCESS_AUD: audience }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: `${issuer}/cdn-cgi/access/certs`, ACCESS_AUD: audience }, "misconfigured"],
      [{ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience }, "on"],
      [{ ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience }, "on"]
    ])("reads %o as %s", (settings, state) => {
      expect(accessSettings({ ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, ...settings } as FeedEnv).state)
        .toBe(state);
    });

    it("derives the exact issuer and key address from the team domain", () => {
      expect(accessSettings(accessEnv())).toEqual({ state: "on", issuer, audience, certsUrl });
      expect(accessSettings(accessEnv({ ACCESS_TEAM_DOMAIN: issuer }))).toEqual({ state: "on", issuer, audience, certsUrl });
    });

    it("reads the header first, then the CF_Authorization cookie", () => {
      expect(accessToken(feedRequest("index.json", { "Cf-Access-Jwt-Assertion": "a.b.c", Cookie: "CF_Authorization=d.e.f" })))
        .toBe("a.b.c");
      expect(accessToken(feedRequest("index.json", { Cookie: "x=1; CF_Authorization=d.e.f" }))).toBe("d.e.f");
      expect(accessToken(feedRequest("index.json", { Cookie: "flag; CF_Authorization=d.e.f" }))).toBe("d.e.f");
      expect(accessToken(feedRequest("index.json", { Cookie: "XCF_Authorization=d.e.f; cf_authorization=g.h.i" })))
        .toBeNull();
      expect(accessToken(feedRequest("index.json", { Cookie: "CF_Authorization=" }))).toBeNull();
      expect(accessToken(feedRequest("index.json"))).toBeNull();
    });
  });

  describe("valid tokens", () => {
    it("accepts a valid token in the Cf-Access-Jwt-Assertion header", async () => {
      const response = await call(withToken("index.html", await token(current)));
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(certFetches()).toBe(1);
      expect(String(fetchMock.mock.calls[0][0])).toBe(certsUrl);
      expect(lastLog()).toMatchObject({ auth: "access", reader: "-", class: "gallery", status: 200, err: "" });
    });

    it("accepts a valid token in the CF_Authorization cookie on a NuGet path outside Access", async () => {
      const response = await call(withCookie("index.json", await token(current)));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ version: "3.0.0", resources: [] });
      expect(lastLog()).toMatchObject({ auth: "access", class: "index", status: 200 });
    });

    it("keeps the fetched keys for later requests", async () => {
      for (let index = 0; index < 3; index += 1) {
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);
      }
      expect(certFetches()).toBe(1);
    });

    it("allows HEAD and grants nothing beyond the paths Basic can read", async () => {
      const value = await token(current);
      const head = await call(withToken("index.json", value, {}), accessEnv());
      expect(head.status).toBe(200);
      const headOnly = await call(new Request("https://nuget.jamesconsulting.biz/index.json", {
        method: "HEAD",
        headers: { "Cf-Access-Jwt-Assertion": value }
      }));
      expect(headOnly.status).toBe(200);
      expect(await headOnly.text()).toBe("");

      for (const method of ["POST", "PUT", "DELETE"]) {
        const response = await call(feedRequest("index.json", { "Cf-Access-Jwt-Assertion": value }, method));
        expect(response.status).toBe(405);
      }
      for (const path of ["sleet.settings.json", "catalog/index.json", ".lock", "badges/v/anonymize.engine.svg"]) {
        expect((await call(withToken(path, value))).status).toBe(404);
      }
    });
  });

  describe("refused tokens", () => {
    async function expectRefused(request: Request): Promise<Response> {
      const response = await call(request);
      expect(response.status).toBe(401);
      expect(lastLog()).toMatchObject({ auth: "none", class: "denied", status: 401 });
      return response;
    }

    it("refuses an expired token", async () => {
      await expectRefused(withToken("index.json", await token(current, { exp: now() - 120 })));
      expect(lastLog().err).toBe("access-token");
    });

    it("refuses a token that is not yet valid", async () => {
      await expectRefused(withToken("index.json", await token(current, { nbf: now() + 120 })));
    });

    it.each(["exp", "nbf"])("refuses a token without %s", async (claim) => {
      await expectRefused(withToken("index.json", await token(current, { [claim]: undefined })));
    });

    it("refuses a token for another audience", async () => {
      await expectRefused(withToken("index.json", await token(current, { aud: [otherAudience] })));
    });

    it("refuses a token from another issuer", async () => {
      await expectRefused(withToken("index.json", await token(current, { iss: "https://other.cloudflareaccess.com" })));
      await expectRefused(withToken("index.json", await token(current, { iss: `${issuer}/` })));
    });

    it("refuses a token signed with another key that claims a known key id", async () => {
      await expectRefused(withToken("index.json", await token(stranger)));
    });

    it("refuses the none algorithm", async () => {
      await expectRefused(withToken("index.json", unsignedToken({ alg: "none", kid: current.kid })));
      await expectRefused(withToken("index.json", unsignedToken({ alg: "none", kid: current.kid }, "")));
    });

    it("refuses HS256, including one keyed with the public key", async () => {
      const publicKeyBytes = new TextEncoder().encode(JSON.stringify(current.jwk));
      await expectRefused(withToken("index.json", await hs256Token(current.kid, publicKeyBytes)));
      await expectRefused(withToken("index.json", await hs256Token(current.kid, new TextEncoder().encode(current.jwk.n))));
    });

    it("refuses RSA algorithms other than RS256", async () => {
      const { privateKey } = await generateKeyPair("RS512");
      const value = await new SignJWT({ aud: [audience], iss: issuer, nbf: now(), exp: now() + 3600 })
        .setProtectedHeader({ alg: "RS512", kid: current.kid })
        .sign(privateKey);
      await expectRefused(withToken("index.json", value));
    });

    it("refuses a token without a key id", async () => {
      const value = await new SignJWT({ aud: [audience], iss: issuer, nbf: now(), exp: now() + 3600 })
        .setProtectedHeader({ alg: "RS256" })
        .sign(current.privateKey);
      await expectRefused(withToken("index.json", value));
    });

    it.each([
      "not-a-token",
      "a.b",
      "a.b.c.d",
      "####.####.####",
      "eyJhbGciOiJSUzI1NiJ9.e30.c2ln",
      `${"a".repeat(8193)}.b.c`
    ])("refuses the malformed token %#", async (value) => {
      await expectRefused(withToken("index.json", value));
      await expectRefused(withCookie("index.json", value));
    });

    it("reads only the header when both carry a token", async () => {
      const good = await token(current);
      const bad = await token(current, { aud: [otherAudience] });
      await expectRefused(feedRequest("index.json", { "Cf-Access-Jwt-Assertion": bad, Cookie: `CF_Authorization=${good}` }));
      const accepted = await call(feedRequest("index.json", { "Cf-Access-Jwt-Assertion": good, Cookie: `CF_Authorization=${bad}` }));
      expect(accepted.status).toBe(200);
    });

    it("never logs the token, the cookie or the email address", async () => {
      const good = await token(current);
      await call(withCookie("index.json", good));
      await call(withToken("index.json", await token(current, { aud: [otherAudience] })));
      const all = logLines.join("\n");
      expect(logLines).toHaveLength(2);
      expect(all).not.toContain(good.split(".")[1]);
      expect(all).not.toContain(email);
      expect(all).not.toContain("CF_Authorization");
      expect(all).not.toContain("current-kid");
      for (const line of logLines) {
        expect(Object.keys(JSON.parse(line) as object).sort())
          .toEqual(["auth", "class", "err", "method", "ms", "ray", "reader", "status"]);
      }
    });
  });

  describe("signing keys", () => {
    it.each([
      ["the fetch fails", () => fetchMock.mockRejectedValue(new TypeError("network down"))],
      ["the endpoint errors", () => fetchMock.mockResolvedValue(new Response("error", { status: 500 }))],
      ["the endpoint redirects", () => fetchMock.mockResolvedValue(new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }))],
      ["the body is not JSON", () => fetchMock.mockResolvedValue(new Response("<html>"))],
      ["the body is a JSON array", () => fetchMock.mockResolvedValue(Response.json([current.jwk]))],
      ["the key list is not an array", () => fetchMock.mockResolvedValue(Response.json({ keys: current.jwk }))],
      ["the key list is empty", () => fetchMock.mockResolvedValue(Response.json({ keys: [] }))],
      ["the keys are not RS256 signing keys", () => fetchMock.mockResolvedValue(Response.json({ keys: [{ ...current.jwk, alg: "RS512" }, { ...current.jwk, use: "enc" }, { kty: "oct", k: "c2VjcmV0", kid: current.kid }] }))],
      ["the body is too large", () => fetchMock.mockResolvedValue(Response.json({ keys: [current.jwk], padding: "x".repeat(70000) }))],
      ["the declared size is too large", () => fetchMock.mockResolvedValue(new Response("{}", { headers: { "Content-Length": "70000" } }))]
    ])("refuses the token with 503 when %s", async (_name, arrange) => {
      arrange();
      const response = await call(withCookie("index.json", await token(current)));
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("30");
      expect(response.headers.get("WWW-Authenticate")).toBeNull();
      expect(lastLog()).toMatchObject({ auth: "none", status: 503, err: "access-keys" });
    });

    it("limits refetching after a failed fetch, then tries again", async () => {
      fetchMock.mockRejectedValue(new TypeError("network down"));
      const clock = vi.spyOn(Date, "now");
      const start = Date.now();
      clock.mockReturnValue(start);
      for (let index = 0; index < 3; index += 1) {
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(503);
      }
      expect(certFetches()).toBe(1);

      serveKeys(current);
      clock.mockReturnValue(start + 31_000);
      expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);
      expect(certFetches()).toBe(2);
    });

    it("does not let Basic wait on the keys", async () => {
      fetchMock.mockRejectedValue(new TypeError("network down"));
      const response = await call(withCookie("index.json", await token(current), { Authorization: basic() }));
      expect(response.status).toBe(200);
      expect(certFetches()).toBe(0);
      expect(lastLog()).toMatchObject({ auth: "basic", reader: "ci" });
    });

    it("follows a key rotation and limits refetching for unknown key ids", async () => {
      const clock = vi.spyOn(Date, "now");
      const start = Date.now();
      clock.mockReturnValue(start);

      expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);
      expect(certFetches()).toBe(1);

      // Access starts signing with a new key. A refetch within the cooldown is not attempted.
      serveKeys(next, current);
      clock.mockReturnValue(start + 5_000);
      expect((await call(withCookie("index.json", await token(next)))).status).toBe(401);
      expect(certFetches()).toBe(1);

      clock.mockReturnValue(start + 40_000);
      expect((await call(withCookie("index.json", await token(next)))).status).toBe(200);
      expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);
      expect(certFetches()).toBe(2);

      // Unknown key ids within the cooldown cause no further fetches.
      for (let index = 0; index < 5; index += 1) {
        const unknown = await signingKey(`unknown-${index}`);
        expect((await call(withCookie("index.json", await token(unknown)))).status).toBe(401);
      }
      expect(certFetches()).toBe(2);

      // Once the old key is retired and the cache expires, its tokens are refused.
      serveKeys(next);
      clock.mockReturnValue(start + 40_000 + 11 * 60_000);
      expect((await call(withCookie("index.json", await token(current)))).status).toBe(401);
      expect(certFetches()).toBe(3);
      expect((await call(withCookie("index.json", await token(next)))).status).toBe(200);
      expect(certFetches()).toBe(3);
    });

    describe("concurrent requests", () => {
      const pending = Symbol("pending");

      function delay(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
      }

      async function settled<T>(promise: Promise<T>, ms = 150): Promise<T | typeof pending> {
        return Promise.race([promise, delay(ms).then((): typeof pending => pending)]);
      }

      function heldKeys(): { release: () => void; fail: () => void } {
        let release = (): void => undefined;
        let fail = (): void => undefined;
        const held = new Promise<Response>((resolve, reject) => {
          release = () => resolve(Response.json({ keys: [current.jwk, next.jwk] }));
          fail = () => reject(new TypeError("network down"));
        });
        fetchMock.mockImplementation(() => held);
        return { release, fail };
      }

      async function statuses(requests: Promise<Response>[]): Promise<number[]> {
        return (await Promise.all(requests)).map((response) => response.status);
      }

      it("fetches the keys once for concurrent requests on a cold cache", async () => {
        fetchMock.mockImplementation(async () => {
          await delay(50);
          return Response.json({ keys: [current.jwk] });
        });
        const tokens = await Promise.all(Array.from({ length: 6 }, () => token(current)));
        expect(await statuses(tokens.map((value) => call(withCookie("index.json", value))))).toEqual(Array(6).fill(200));
        expect(certFetches()).toBe(1);
      });

      it("makes one fetch for concurrent requests while the key endpoint is down", async () => {
        fetchMock.mockImplementation(async () => {
          await delay(50);
          throw new TypeError("network down");
        });
        const tokens = await Promise.all(Array.from({ length: 6 }, () => token(current)));
        expect(await statuses(tokens.map((value) => call(withCookie("index.json", value))))).toEqual(Array(6).fill(503));
        expect(await statuses(tokens.map((value) => call(withCookie("index.json", value))))).toEqual(Array(6).fill(503));
        expect(certFetches()).toBe(1);
      });

      it("keeps using the cached keys while one request refreshes them", async () => {
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        clock.mockReturnValue(start);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);

        const keys = heldKeys();
        clock.mockReturnValue(start + 10 * 60_000 + 1_000);
        const refreshing = call(withCookie("index.json", await token(current)));
        const other = await settled(call(withCookie("index.json", await token(current))));
        expect(other === pending ? "waited" : other.status).toBe(200);
        expect(certFetches()).toBe(2);

        keys.release();
        expect((await refreshing).status).toBe(200);
        expect(certFetches()).toBe(2);
      });

      it("waits for the refresh instead of using keys that are too old", async () => {
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        clock.mockReturnValue(start);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);

        const keys = heldKeys();
        clock.mockReturnValue(start + 11 * 60_000);
        const refreshing = call(withCookie("index.json", await token(current)));
        const waiting = call(withCookie("index.json", await token(current)));
        expect(await settled(waiting)).toBe(pending);

        keys.release();
        expect(await statuses([refreshing, waiting])).toEqual([200, 200]);
        expect(certFetches()).toBe(2);
      });

      it("refuses the requests that waited when the refresh fails", async () => {
        const keys = heldKeys();
        const first = call(withCookie("index.json", await token(current)));
        const waiting = call(withCookie("index.json", await token(current)));
        expect(await settled(waiting)).toBe(pending);

        keys.fail();
        expect(await statuses([first, waiting])).toEqual([503, 503]);
        expect(certFetches()).toBe(1);
      });

      it("lets another request fetch when the one refreshing never finishes", async () => {
        heldKeys();
        const clock = vi.spyOn(Date, "now");
        let time = Date.now();
        clock.mockImplementation(() => time);
        void call(withCookie("index.json", await token(current)));
        await delay(10);
        expect(certFetches()).toBe(1);

        serveKeys(current);
        time += 7_000;
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);
        expect(certFetches()).toBe(2);
      });

      it("waits out a refresh that never finishes, then fetches itself", async () => {
        heldKeys();
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        let calls = 0;
        clock.mockImplementation(() => start + 100 * calls++);
        void call(withCookie("index.json", await token(current)));
        await delay(10);
        expect(certFetches()).toBe(1);
        serveKeys(current);
        const waited = await settled(call(withCookie("index.json", await token(current))), 5_000);
        expect(waited === pending ? "hung" : waited.status).toBe(200);
        expect(certFetches()).toBe(2);
      });

      it("stops waiting after the lease even if the clock never moves", async () => {
        heldKeys();
        vi.spyOn(Date, "now").mockReturnValue(Date.now());
        void call(withCookie("index.json", await token(current)));
        await delay(10);
        const response = await call(withCookie("index.json", await token(current)));
        expect(response.status).toBe(503);
        expect(lastLog()).toMatchObject({ auth: "none", status: 503, err: "access-keys" });
        expect(certFetches()).toBe(1);
      }, 15_000);

      it("refetches once for concurrent tokens with a new key id", async () => {
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        clock.mockReturnValue(start);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);

        fetchMock.mockImplementation(async () => {
          await delay(50);
          return Response.json({ keys: [next.jwk, current.jwk] });
        });
        clock.mockReturnValue(start + 31_000);
        const tokens = await Promise.all(Array.from({ length: 6 }, () => token(next)));
        expect(await statuses(tokens.map((value) => call(withCookie("index.json", value))))).toEqual(Array(6).fill(200));
        expect(certFetches()).toBe(2);
      });

      it("keeps the newer keys when a refresh that lapsed finishes late", async () => {
        const releases: Array<(keys: SigningKey[]) => void> = [];
        fetchMock.mockImplementation(() => new Promise<Response>((resolve) => {
          releases.push((keys) => resolve(Response.json({ keys: keys.map((key) => key.jwk) })));
        }));
        const clock = vi.spyOn(Date, "now");
        let time = Date.now();
        clock.mockImplementation(() => time);
        const late = call(withCookie("index.json", await token(current)));
        await delay(10);
        time += 7_000;
        const takeover = call(withCookie("index.json", await token(current)));
        await delay(10);
        expect(certFetches()).toBe(2);

        releases[1]([next, current]);
        expect((await takeover).status).toBe(200);
        releases[0]([current]);
        expect((await late).status).toBe(200);
        expect((await call(withCookie("index.json", await token(next)))).status).toBe(200);
        expect(certFetches()).toBe(2);
      });

      it("refuses a new key id with 503 when its refetch fails, and keeps the cached keys", async () => {
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        clock.mockReturnValue(start);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);

        fetchMock.mockRejectedValue(new TypeError("network down"));
        clock.mockReturnValue(start + 31_000);
        expect((await call(withCookie("index.json", await token(next)))).status).toBe(503);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);
        expect(certFetches()).toBe(2);
      });

      it("refuses requests waiting on a failed refetch for a new key id with 503, not 401", async () => {
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        clock.mockReturnValue(start);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);

        const keys = heldKeys();
        clock.mockReturnValue(start + 31_000);
        const fetching = call(withCookie("index.json", await token(next)));
        const waiting = call(withCookie("index.json", await token(next)));
        expect(await settled(waiting)).toBe(pending);
        keys.fail();
        expect(await statuses([fetching, waiting])).toEqual([503, 503]);
        expect(lastLog()).toMatchObject({ status: 503, err: "access-keys" });

        clock.mockReturnValue(start + 41_000);
        expect((await call(withCookie("index.json", await token(next)))).status).toBe(503);
        expect(lastLog()).toMatchObject({ status: 503, err: "access-keys" });
        expect(certFetches()).toBe(2);
      });

      it("lets another request refetch for a new key id when the refetch never finishes", async () => {
        const clock = vi.spyOn(Date, "now");
        let time = Date.now();
        clock.mockImplementation(() => time);
        expect((await call(withCookie("index.json", await token(current)))).status).toBe(200);

        heldKeys();
        time += 31_000;
        void call(withCookie("index.json", await token(next)));
        await delay(10);
        expect(certFetches()).toBe(2);

        serveKeys(next, current);
        time += 7_000;
        expect((await call(withCookie("index.json", await token(next)))).status).toBe(200);
        expect(certFetches()).toBe(3);
      });

      it("hands its own key fetch to waitUntil, which stores the keys without waiting on the request", async () => {
        const keys = heldKeys();
        const ctx = createExecutionContext();
        const waitUntil = vi.spyOn(ctx, "waitUntil");
        const fetching = call(withCookie("index.json", await token(current)), accessEnv(), ctx);
        await delay(10);
        expect(certFetches()).toBe(1);
        expect(waitUntil).toHaveBeenCalledTimes(1);
        const registered = waitUntil.mock.calls[0][0];
        expect(await settled(registered)).toBe(pending);
        keys.release();
        await registered;

        const cached = createExecutionContext();
        const idle = vi.spyOn(cached, "waitUntil");
        expect((await call(withCookie("index.json", await token(current)), accessEnv(), cached)).status).toBe(200);
        expect(idle).not.toHaveBeenCalled();
        expect(certFetches()).toBe(1);
        expect((await fetching).status).toBe(200);
      });

      it("never makes Basic wait on a key fetch in progress", async () => {
        const keys = heldKeys();
        const waiting = call(withCookie("index.json", await token(current)));
        const response = await settled(call(withCookie("index.json", await token(current), { Authorization: basic() })));
        expect(response === pending ? "waited" : response.status).toBe(200);
        expect(certFetches()).toBe(1);
        keys.release();
        expect((await waiting).status).toBe(200);
      });
    });
  });

  describe("settings and Basic together", () => {
    it.each([
      ["only the team domain", { ACCESS_AUD: undefined }],
      ["only the audience", { ACCESS_TEAM_DOMAIN: undefined }],
      ["a malformed audience", { ACCESS_AUD: "not-an-audience" }],
      ["a malformed team domain", { ACCESS_TEAM_DOMAIN: "feed-test.example" }]
    ])("with %s, refuses tokens, logs a configuration error and keeps Basic", async (_name, overrides) => {
      const misconfigured = accessEnv(overrides);
      const refused = await call(withCookie("index.json", await token(current)), misconfigured);
      expect(refused.status).toBe(401);
      expect(certFetches()).toBe(0);
      expect(lastLog()).toMatchObject({ auth: "none", err: "access-config" });

      const allowed = await call(feedRequest("index.json", { Authorization: basic() }), misconfigured);
      expect(allowed.status).toBe(200);
      expect(lastLog()).toMatchObject({ auth: "basic", err: "access-config" });

      const page = await call(feedRequest(""), misconfigured);
      expect(page.status).toBe(401);
      expect(page.headers.get("WWW-Authenticate")).toBeNull();
    });

    it("accepts valid Basic alongside a bad token", async () => {
      const response = await call(withToken("index.json", await token(current, { exp: now() - 120 }), { Authorization: basic() }));
      expect(response.status).toBe(200);
      expect(lastLog()).toMatchObject({ auth: "basic", reader: "ci", err: "" });
      expect(certFetches()).toBe(0);
    });

    it("accepts a valid token alongside bad Basic", async () => {
      const response = await call(withCookie("index.json", await token(current), { Authorization: basic("wrong") }));
      expect(response.status).toBe(200);
      expect(lastLog()).toMatchObject({ auth: "access", reader: "-" });
    });

    it("refuses when both are bad", async () => {
      const response = await call(withCookie("index.json", await token(stranger), { Authorization: basic("wrong") }));
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBeNull();
    });

    it.each([
      ["off", { ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined }],
      ["on", {}]
    ])("keeps Basic unchanged with Access %s", async (_state, overrides) => {
      const feedEnv = accessEnv(overrides);
      const allowed = await call(feedRequest("index.json", { Authorization: basic() }), feedEnv);
      expect(allowed.status).toBe(200);
      expect(lastLog()).toMatchObject({ auth: "basic", reader: "ci", err: "" });

      const wrong = await call(feedRequest("index.json", { Authorization: basic("wrong") }), feedEnv);
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');

      const missing = await call(feedRequest("index.json"), feedEnv);
      expect(missing.status).toBe(401);
      expect(missing.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
      expect(certFetches()).toBe(0);
    });

    it("keeps the Basic challenge on the gallery page only while Access is off", async () => {
      const off = accessEnv({ ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined });
      for (const path of ["", "index.html"]) {
        const withoutAccess = await call(feedRequest(path), off);
        expect(withoutAccess.status).toBe(401);
        expect(withoutAccess.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');

        const withAccess = await call(feedRequest(path));
        expect(withAccess.status).toBe(401);
        expect(withAccess.headers.get("WWW-Authenticate")).toBeNull();
        expect(withAccess.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      }
    });

    it("sends no Basic challenge to the gallery's own requests once its Access session has ended", async () => {
      const expired = await token(current, { exp: now() - 120 });
      const fromPage = await call(feedRequest("index.json", { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors" }));
      expect(fromPage.status).toBe(401);
      expect(fromPage.headers.get("WWW-Authenticate")).toBeNull();

      const staleCookie = await call(withCookie("flatcontainer/anonymize.engine/index.json", expired));
      expect(staleCookie.status).toBe(401);
      expect(staleCookie.headers.get("WWW-Authenticate")).toBeNull();

      // A NuGet client sends neither, so it is still challenged.
      const client = await call(feedRequest("index.json", { "User-Agent": "NuGet Command Line/7.0.0" }));
      expect(client.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
      const typedAddress = await call(feedRequest("index.json", { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate" }));
      expect(typedAddress.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
      const crossSite = await call(feedRequest("index.json", { "Sec-Fetch-Site": "cross-site" }));
      expect(crossSite.headers.get("WWW-Authenticate")).toBe('Basic realm="nuget", charset="UTF-8"');
    });

    it("serves Access readers when the Basic verifiers are missing, and logs the gap", async () => {
      const noVerifiers = accessEnv({ READ_VERIFIERS: undefined });
      const allowed = await call(withCookie("index.json", await token(current)), noVerifiers);
      expect(allowed.status).toBe(200);
      expect(lastLog()).toMatchObject({ auth: "access", err: "" });

      const refused = await call(feedRequest("index.json", { Authorization: basic() }), noVerifiers);
      expect(refused.status).toBe(401);
      expect(lastLog()).toMatchObject({ auth: "none", err: "config" });
    });

    it("stays misconfigured when neither sign-in is set up", async () => {
      const response = await call(withCookie("index.json", await token(current)), accessEnv({
        READ_VERIFIERS: undefined,
        ACCESS_AUD: undefined
      }));
      expect(response.status).toBe(500);
      expect(lastLog()).toMatchObject({ err: "access-config,config" });
      expect(certFetches()).toBe(0);
    });
  });
});
