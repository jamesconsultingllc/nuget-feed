import { authenticate } from "./auth";
import { logRequest, deniedClass } from "./log";
import { evaluatePreconditions } from "./preconditions";
import { galleryPage, normalizeRoute } from "./routes";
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
              if (route.requiresGalleryPage && (await env.FEED.head(galleryPage)) === null) {
                result = null;
              } else {
                result = request.method === "HEAD"
                  ? await env.FEED.head(route.key)
                  : await env.FEED.get(route.key);
              }
            } catch {
              response = errorResponse(503, "service unavailable", { retry: true });
              err = "r2";
            }
            if (result !== undefined) {
              const condition = result === null ? null : evaluatePreconditions(request, result);
              if (condition === 412) {
                if (result !== null && "body" in result) await result.body.cancel();
                response = errorResponse(412, "precondition failed");
              } else if (condition === 304 && result !== null) {
                if ("body" in result) await result.body.cancel();
                response = notModifiedResponse(route.key, result.httpEtag);
              } else if (result === null) {
                response = errorResponse(404, "not found");
              } else {
                response = objectResponse(route.key, result, request.method);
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
