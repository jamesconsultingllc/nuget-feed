import { cacheControlFor, contentTypeFor } from "./routes";

const baseHeaders = { "X-Content-Type-Options": "nosniff" };

export function errorResponse(
  status: number,
  body: string,
  options: { challenge?: boolean; retry?: boolean; allow?: boolean } = {}
): Response {
  const headers = new Headers({
    ...baseHeaders,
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
  method: "GET" | "HEAD",
  request: Request
): Response {
  const headers = new Headers({
    ...baseHeaders,
    "Content-Type": contentTypeFor(key, object.httpMetadata?.contentType),
    "Cache-Control": cacheControlFor(key),
    "Content-Length": String(object.size)
  });
  if (object.httpEtag) headers.set("ETag", object.httpEtag);
  if (object.httpMetadata?.contentEncoding) {
    headers.set("Content-Encoding", object.httpMetadata.contentEncoding);
  }

  if (method === "GET" && object.httpEtag && request.headers.get("If-None-Match") === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }

  const body = method === "HEAD" || !("body" in object) ? null : object.body;
  return new Response(body, {
    status: 200,
    headers,
    encodeBody: object.httpMetadata?.contentEncoding ? "manual" : undefined
  });
}

export function notModifiedResponse(key: string, etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ...baseHeaders,
      ETag: etag,
      "Cache-Control": cacheControlFor(key)
    }
  });
}
