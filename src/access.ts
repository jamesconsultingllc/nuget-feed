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
// How long one request may hold the refresh before another may start its own.
const refreshLeaseMs = keyFetchTimeoutMs + 1000;
const waitStepMs = 25;
const maxWaitSteps = Math.ceil(refreshLeaseMs / waitStepMs);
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

interface KeySet {
  readonly jwks: JSONWebKeySet;
  readonly kids: ReadonlySet<string>;
}

interface KeyState {
  readonly certsUrl: string;
  keys: KeySet | undefined;
  fetchedAt: number;
  refresh: { until: number } | undefined;
  lastAttempt: number;
  lastFailure: number;
}

// Public signing keys and fetch times, shared by every request in this isolate. Only plain data is shared.
// A request never awaits another request's promise: in Workers a promise belongs to the request that
// created it, and if that request ends first the promise never settles for anyone else. For the same
// reason each request builds its own jose key set, whose import cache can hold a pending promise.
let keyState: KeyState | undefined;

function stateFor(certsUrl: string): KeyState {
  if (keyState?.certsUrl !== certsUrl) {
    keyState = {
      certsUrl,
      keys: undefined,
      fetchedAt: -Infinity,
      refresh: undefined,
      lastAttempt: -Infinity,
      lastFailure: -Infinity
    };
  }
  return keyState;
}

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

async function fetchKeySet(certsUrl: string): Promise<KeySet> {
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
  const jwks = text === null ? null : signingKeys(JSON.parse(text));
  if (jwks === null) throw new KeysUnavailableError();
  // Fails here, in the request that fetched, if jose cannot read the set.
  createLocalJWKSet(jwks);
  return { jwks, kids: new Set(jwks.keys.map((key) => key.kid as string)) };
}

// Runs in the calling request and returns whether it got the keys. The lease only tells other requests
// to wait or to keep using cached keys; if this request ends early, the lease lapses on its own.
async function refresh(state: KeyState): Promise<boolean> {
  const startedAt = Date.now();
  const lease = { until: startedAt + refreshLeaseMs };
  state.refresh = lease;
  state.lastAttempt = startedAt;
  try {
    const keys = await fetchKeySet(state.certsUrl);
    if (startedAt >= state.fetchedAt) {
      state.keys = keys;
      state.fetchedAt = startedAt;
    }
    return true;
  } catch {
    state.lastFailure = Date.now();
    return false;
  } finally {
    if (state.refresh === lease) state.refresh = undefined;
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function keyFor(header: JWSHeaderParameters, certsUrl: string): Promise<CryptoKey> {
  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid === "") {
    throw new Error("unexpected token header");
  }

  const state = stateFor(certsUrl);
  const kid = header.kid;
  let fetched: boolean | undefined;
  let waits = 0;
  // Each pass reads the shared state and decides without awaiting in between, so a refresh that another
  // request starts or finishes is always seen on the next pass.
  for (;;) {
    const now = Date.now();
    const refreshing = state.refresh !== undefined && now < state.refresh.until;
    const age = now - state.fetchedAt;
    const keys = state.keys;
    // While another request refreshes, keys that were fresh until moments ago stay in use.
    const usable = keys !== undefined &&
      (age < keyMaxAgeMs || (refreshing && age < keyMaxAgeMs + refreshLeaseMs));

    if (usable && keys.kids.has(kid)) return createLocalJWKSet(keys.jwks)(header);
    if (!refreshing) {
      if (usable) {
        // An unknown key id may mean Access rotated its key. Fetch again, at most once per cooldown.
        if (fetched === false) throw new KeysUnavailableError();
        if (fetched === true || now - state.lastAttempt < refetchCooldownMs) throw new Error("unknown key id");
      } else if (fetched !== undefined || now - state.lastFailure < refetchCooldownMs) {
        // After a failed fetch, wait for the cooldown before asking again.
        throw new KeysUnavailableError();
      }
      fetched = await refresh(state);
    } else {
      if (waits >= maxWaitSteps) throw new KeysUnavailableError();
      waits += 1;
      await pause(waitStepMs);
    }
  }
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
  keyState = undefined;
}
