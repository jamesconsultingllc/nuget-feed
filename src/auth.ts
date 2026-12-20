import type { AuthResult, FeedEnv } from "./types";

interface TimingSafeSubtleCrypto extends SubtleCrypto {
  timingSafeEqual(left: ArrayBuffer, right: ArrayBuffer): boolean;
}

interface ParsedVerifiers {
  entries: Array<[string, Uint8Array]> | null;
}

let cachedSource: string | undefined;
let cachedVerifiers: ParsedVerifiers | undefined;

function parseVerifiers(raw: string | undefined): ParsedVerifiers {
  if (typeof raw !== "string" || raw.length === 0) return { entries: null };

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { entries: null };
    }

    const entries: Array<[string, string]> = [];
    for (const [id, value] of Object.entries(parsed)) {
      if (id.length === 0 || typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value)) {
        return { entries: null };
      }
      entries.push([id, value]);
    }
    if (entries.length === 0) return { entries: null };

    return {
      entries: entries.map(([id, value]) => [id, hexToBytes(value)])
    };
  } catch {
    return { entries: null };
  }
}

function hexToBytes(value: string): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(32);
  for (let index = 0; index < result.length; index += 1) {
    result[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return result;
}

function getVerifiers(raw: string | undefined): ParsedVerifiers {
  if (cachedSource !== raw || cachedVerifiers === undefined) {
    cachedSource = raw;
    cachedVerifiers = parseVerifiers(raw);
  }
  return cachedVerifiers;
}

function decodeBasic(header: string | null): Uint8Array<ArrayBuffer> | null {
  if (header === null || header.length > 1024) return null;
  const match = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(header);
  if (match === null) return null;

  const encoded = match[1];
  if (encoded.length % 4 === 1 || /=/.test(encoded.slice(0, -2))) return null;
  try {
    const binary = atob(encoded);
    const canonical = btoa(binary);
    if (canonical.replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return null;
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    if (bytes.length > 512) return null;
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!decoded.includes(":")) return null;
    return bytes;
  } catch {
    return null;
  }
}

function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (crypto.subtle as TimingSafeSubtleCrypto).timingSafeEqual(
    toArrayBuffer(left),
    toArrayBuffer(right)
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function authenticate(
  request: Request,
  env: FeedEnv
): Promise<{ configured: boolean; result: AuthResult }> {
  const verifiers = getVerifiers(env.READ_VERIFIERS).entries;
  if (verifiers === null) {
    return { configured: false, result: { ok: false, reader: "-" } };
  }

  const decoded = decodeBasic(request.headers.get("Authorization"));
  if (decoded === null) {
    return { configured: true, result: { ok: false, reader: "-" } };
  }

  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", toArrayBuffer(decoded))
  );
  let matchedReader = "";
  for (const [reader, verifier] of verifiers) {
    const match = timingSafeEqual(digest, verifier);
    if (match && matchedReader === "") matchedReader = reader;
  }
  return {
    configured: true,
    result: { ok: matchedReader !== "", reader: matchedReader || "-" }
  };
}

export function resetVerifierCacheForTests(): void {
  cachedSource = undefined;
  cachedVerifiers = undefined;
}
