import { cacheControlFor, contentSecurityPolicyFor, contentTypeFor, galleryPage } from "./routes";

// The gallery has browsers hold a reader's sign-in for this origin, so other sites may
// not frame, embed or be referred from any response.
function securityHeaders(key?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": contentSecurityPolicyFor(key),
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin"
  };
  if (key === galleryPage) headers["Cross-Origin-Opener-Policy"] = "same-origin";
  return headers;
}

export function errorResponse(
  status: number,
  body: string,
  options: { challenge?: boolean; retry?: boolean; allow?: boolean } = {}
): Response {
  const headers = new Headers({
    ...securityHeaders(),
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "private, no-store"
  });
  if (options.challenge) {
    headers.set("WWW-Authenticate", 'Basic realm="nuget", charset="UTF-8"');
  }
  if (options.retry) headers.set("Retry-After", "30");
  if (options.allow) headers.set("Allow", "GET, HEAD");
  return new Response(body, { status, headers });
}

export function objectResponse(
  key: string,
  object: R2Object | R2ObjectBody,
  method: "GET" | "HEAD"
): Response {
  const headers = new Headers({
    ...securityHeaders(key),
    "Content-Type": contentTypeFor(key, object.httpMetadata?.contentType),
    "Cache-Control": cacheControlFor(),
    "Content-Length": String(object.size)
  });
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  if (object.httpMetadata?.contentEncoding) {
    headers.set("Content-Encoding", object.httpMetadata.contentEncoding);
  }

  const body = method === "HEAD" || !("body" in object) ? null : object.body;
  return new Response(body, {
    status: 200,
    headers,
    encodeBody: object.httpMetadata?.contentEncoding ? "manual" : undefined
  });
}

// For a body the Worker has already read, such as the styled gallery page.
export function bytesResponse(key: string, body: Uint8Array<ArrayBuffer>, etag: string, method: "GET" | "HEAD"): Response {
  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      ...securityHeaders(key),
      "Content-Type": contentTypeFor(key, undefined),
      "Cache-Control": cacheControlFor(),
      "Content-Length": String(body.byteLength),
      ETag: etag
    }
  });
}

export function notModifiedResponse(key: string, etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ...securityHeaders(key),
      ETag: etag,
      "Cache-Control": cacheControlFor()
    }
  });
}
