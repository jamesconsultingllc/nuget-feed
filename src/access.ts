import { createLocalJWKSet, jwtVerify } from "jose";
import type { JSONWebKeySet, JWK, JWSHeaderParameters } from "jose";
import type { FeedEnv } from "./types";

export type AccessSettings =
  | { state: "off" }
  | { state: "misconfigured" }
  | { state: "on"; issuer: string; audience: string; certsUrl: string };

export type AccessOutcome = "absent" | "ok" | "invalid" | "keys-unavailable";

const teamDomainPattern = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com)$/;
const audiencePattern = /^[0-9a-f]{64}$/;
const tokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const maxTokenLength = 8192;
const maxKeySetBytes = 65536;
const keyMaxAgeMs = 10 * 60 * 1000;
const refetchCooldownMs = 30 * 1000;
const keyFetchTimeoutMs = 5000;
const clockToleranceSeconds = 30;

export function accessSettings(env: FeedEnv): AccessSettings {
  const team = env.ACCESS_TEAM_DOMAIN;
  const audience = env.ACCESS_AUD;
  const teamMissing = team === undefined || team === "";
  const audienceMissing = audience === undefined || audience === "";
  if (teamMissing && audienceMissing) return { state: "off" };
  if (teamMissing || audienceMissing) return { state: "misconfigured" };

  const host = teamDomainPattern.exec(team)?.[1];
  if (host === undefined || !audiencePattern.test(audience)) return { state: "misconfigured" };
  return {
    state: "on",
    issuer: `https://${host}`,
    audience,
    certsUrl: `https://${host}/cdn-cgi/access/certs`
  };
}

function cookieValue(header: string | null, name: string): string | null {
  if (header === null) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

// Access adds the header on the paths it covers. The gallery's own requests to NuGet paths outside
// Access carry only the cookie, so the cookie is read when the header is absent.
export function accessToken(request: Request): string | null {
  const header = request.headers.get("Cf-Access-Jwt-Assertion");
  if (header !== null && header !== "") return header;
  const cookie = cookieValue(request.headers.get("Cookie"), "CF_Authorization");
  return cookie === null || cookie === "" ? null : cookie;
}

class KeysUnavailableError extends Error {}

interface KeyCache {
  certsUrl: string;
  keys: ReturnType<typeof createLocalJWKSet>;
  fetchedAt: number;
}

interface FetchMark {
  certsUrl: string;
  at: number;
}

// Public signing keys only, shared by every request in this isolate.
let keyCache: KeyCache | undefined;
let lastAttempt: FetchMark | undefined;
let lastFailure: FetchMark | undefined;

async function readBounded(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > maxKeySetBytes || response.body === null) {
    await response.body?.cancel();
    return null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxKeySetBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function signingKeys(parsed: unknown): JSONWebKeySet | null {
  if (typeof parsed !== "object" || parsed === null || !("keys" in parsed)) return null;
  const { keys } = parsed;
  if (!Array.isArray(keys)) return null;

  const usable = keys.filter(
    (key: unknown): key is JWK =>
      typeof key === "object" &&
      key !== null &&
      (key as JWK).kty === "RSA" &&
      typeof (key as JWK).kid === "string" &&
      ((key as JWK).alg === undefined || (key as JWK).alg === "RS256") &&
      ((key as JWK).use === undefined || (key as JWK).use === "sig")
  );
  return usable.length === 0 ? null : { keys: usable };
}

async function fetchKeys(certsUrl: string): Promise<KeyCache> {
  const now = Date.now();
  lastAttempt = { certsUrl, at: now };
  try {
    const response = await fetch(certsUrl, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(keyFetchTimeoutMs)
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new KeysUnavailableError();
    }
    const text = await readBounded(response);
    const set = text === null ? null : signingKeys(JSON.parse(text));
    if (set === null) throw new KeysUnavailableError();

    const fetched = { certsUrl, keys: createLocalJWKSet(set), fetchedAt: now };
    keyCache = fetched;
    return fetched;
  } catch {
    lastFailure = { certsUrl, at: now };
    throw new KeysUnavailableError();
  }
}

function isRecent(mark: FetchMark | undefined, certsUrl: string): boolean {
  return mark !== undefined && mark.certsUrl === certsUrl && Date.now() - mark.at < refetchCooldownMs;
}

async function currentKeys(certsUrl: string): Promise<KeyCache> {
  if (
    keyCache !== undefined &&
    keyCache.certsUrl === certsUrl &&
    Date.now() - keyCache.fetchedAt < keyMaxAgeMs
  ) {
    return keyCache;
  }
  // After a failed fetch, wait for the cooldown before asking again.
  if (isRecent(lastFailure, certsUrl)) throw new KeysUnavailableError();
  return fetchKeys(certsUrl);
}

async function keyFor(header: JWSHeaderParameters, certsUrl: string): Promise<CryptoKey> {
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid === "") {
    throw new Error("unexpected token header");
  }

  const cached = await currentKeys(certsUrl);
  try {
    return await cached.keys(header);
  } catch (error) {
    // An unknown key id may mean Access rotated its key. Fetch again, at most once per cooldown.
    if (isRecent(lastAttempt, certsUrl)) throw error;
  }
  const refreshed = await fetchKeys(certsUrl);
  return refreshed.keys(header);
}

export async function verifyAccess(
  request: Request,
  settings: Extract<AccessSettings, { state: "on" }>
): Promise<AccessOutcome> {
  const token = accessToken(request);
  if (token === null) return "absent";
  if (token.length > maxTokenLength || !tokenPattern.test(token)) return "invalid";

  try {
    await jwtVerify(token, (header) => keyFor(header, settings.certsUrl), {
      algorithms: ["RS256"],
      issuer: settings.issuer,
      audience: settings.audience,
      requiredClaims: ["exp", "nbf"],
      clockTolerance: clockToleranceSeconds
    });
    return "ok";
  } catch (error) {
    return error instanceof KeysUnavailableError ? "keys-unavailable" : "invalid";
  }
}

export function hasAccessSignIn(request: Request): boolean {
  return accessToken(request) !== null;
}

export function resetAccessKeysForTests(): void {
  keyCache = undefined;
  lastAttempt = undefined;
  lastFailure = undefined;
}
