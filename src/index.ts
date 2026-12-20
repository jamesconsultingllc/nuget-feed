import { authenticate } from "./auth";
import { logRequest, deniedClass } from "./log";
import { normalizeRoute } from "./routes";
import { errorResponse, notModifiedResponse, objectResponse } from "./respond";
import type { FeedEnv, RequestClass } from "./types";

export default {
  async fetch(request: Request, env: FeedEnv): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    let reader = "-";
    let requestClass: RequestClass = "other";
    let err = "";
    let response = errorResponse(500, "internal error");

    if (url.protocol !== "https:") {
      response = errorResponse(400, "bad request");
      err = "scheme";
    } else if (request.method !== "GET" && request.method !== "HEAD") {
      response = errorResponse(405, "method not allowed", { allow: true });
      requestClass = "denied";
    } else if (!env.FEED) {
      response = errorResponse(500, "misconfigured");
      err = "config";
    } else {
      let auth: Awaited<ReturnType<typeof authenticate>> | undefined;
      try {
        auth = await authenticate(request, env);
      } catch {
        response = errorResponse(503, "service unavailable", { retry: true });
        err = "auth";
      }

      if (auth !== undefined) {
        if (!auth.configured) {
          response = errorResponse(500, "misconfigured");
          err = "config";
        } else if (!auth.result.ok) {
          response = errorResponse(401, "unauthorized", { challenge: true });
          requestClass = "denied";
        } else {
          reader = auth.result.reader;
          const route = normalizeRoute(url.pathname);
          if (route === null) {
            response = errorResponse(404, "not found");
            requestClass = "denied";
          } else {
            requestClass = route.requestClass;
            let result: R2Object | R2ObjectBody | null | undefined;
            try {
              result = request.method === "HEAD"
                ? await env.FEED.head(route.key)
                : await env.FEED.get(route.key, { onlyIf: request.headers });
            } catch {
              response = errorResponse(503, "service unavailable", { retry: true });
              err = "r2";
            }
            if (result !== undefined) {
              if (result === null) {
                response = errorResponse(404, "not found");
              } else if (request.method === "GET" && !("body" in result)) {
                response = notModifiedResponse(route.key, result.httpEtag ?? "");
              } else {
                response = objectResponse(route.key, result, request.method, request);
              }
            }
          }
        }
      }
    }

    logRequest({
      ray: request.headers.get("cf-ray") ?? "-",
      reader,
      method: request.method,
      class: deniedClass(requestClass),
      status: response.status,
      ms: Math.max(0, Date.now() - started),
      err
    });
    return response;
  }
};
