import { accessSettings, hasAccessSignIn, verifyAccess } from "./access";
import type { AccessOutcome, AccessSettings } from "./access";
import { authenticate } from "./auth";
import { readGalleryPage } from "./gallery";
import type { GalleryPage } from "./gallery";
import { logRequest, deniedClass } from "./log";
import { evaluatePreconditions } from "./preconditions";
import { galleryPage, isGalleryPage, normalizeRoute } from "./routes";
import { bytesResponse, errorResponse, notModifiedResponse, objectResponse } from "./respond";
import type { FeedEnv, RequestClass, SignIn } from "./types";

interface Served {
  response: Response;
  requestClass: RequestClass;
  err?: string;
}

function hasBody(result: R2Object | R2ObjectBody): result is R2ObjectBody {
  return "body" in result;
}

async function serve(request: Request, env: FeedEnv, pathname: string): Promise<Served> {
  const route = normalizeRoute(pathname);
  if (route === null) return { response: errorResponse(404, "not found"), requestClass: "denied" };
  const method = request.method as "GET" | "HEAD";
  const unavailable = (): Served => ({
    response: errorResponse(503, "service unavailable", { retry: true }),
    requestClass: route.requestClass,
    err: "r2"
  });

  // The gallery page is read even for HEAD, because styling it changes its length and ETag.
  const isPage = route.key === galleryPage;
  let result: R2Object | R2ObjectBody | null;
  let page: GalleryPage | null = null;
  try {
    if (route.requiresGalleryPage && (await env.FEED.head(galleryPage)) === null) {
      result = null;
    } else {
      result = method === "HEAD" && !isPage
        ? await env.FEED.head(route.key)
        : await env.FEED.get(route.key);
    }
    if (isPage && result !== null && hasBody(result)) page = await readGalleryPage(result);
  } catch {
    return unavailable();
  }

  if (page !== null && result !== null) {
    const condition = evaluatePreconditions(request, page.styled ? { httpEtag: page.etag } : result);
    const response = condition === 412
      ? errorResponse(412, "precondition failed")
      : condition === 304
        ? notModifiedResponse(route.key, page.etag)
        : bytesResponse(route.key, page.body, page.etag, method);
    return { response, requestClass: route.requestClass };
  }

  const condition = result === null ? null : evaluatePreconditions(request, result);
  let response: Response;
  if (condition === 412) {
    if (result !== null && hasBody(result)) await result.body.cancel();
    response = errorResponse(412, "precondition failed");
  } else if (condition === 304 && result !== null) {
    if (hasBody(result)) await result.body.cancel();
    response = notModifiedResponse(route.key, result.httpEtag);
  } else if (result === null) {
    response = errorResponse(404, "not found");
  } else {
    response = objectResponse(route.key, result, method);
    if (method === "HEAD" && hasBody(result)) await result.body.cancel();
  }
  return { response, requestClass: route.requestClass };
}

// A Basic challenge makes a browser show its own sign-in prompt. Once Access is set up, the gallery page
// and the page's own requests get no challenge, so an expired Access session never ends at that prompt.
// NuGet clients send neither Sec-Fetch headers nor an Access token, so they keep the challenge.
function wantsChallenge(request: Request, pathname: string, access: AccessSettings): boolean {
  if (access.state === "off") return true;
  if (isGalleryPage(pathname)) return false;
  return request.headers.get("Sec-Fetch-Site") !== "same-origin" && !hasAccessSignIn(request);
}

export default {
  async fetch(request: Request, env: FeedEnv, ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    let reader = "-";
    let signIn: SignIn = "none";
    let requestClass: RequestClass = "other";
    const errors: string[] = [];
    let response = errorResponse(500, "internal error");

    if (url.protocol !== "https:") {
      response = errorResponse(400, "bad request");
      errors.push("scheme");
    } else if (request.method !== "GET" && request.method !== "HEAD") {
      response = errorResponse(405, "method not allowed", { allow: true });
      requestClass = "denied";
    } else if (!env.FEED) {
      response = errorResponse(500, "misconfigured");
      errors.push("config");
    } else {
      const access = accessSettings(env);
      if (access.state === "misconfigured") errors.push("access-config");

      // Basic is checked first and needs no network, so it never waits on Access keys.
      let basic: Awaited<ReturnType<typeof authenticate>> | undefined;
      try {
        basic = await authenticate(request, env);
      } catch {
        response = errorResponse(503, "service unavailable", { retry: true });
        errors.push("auth");
      }

      if (basic !== undefined) {
        if (basic.result.ok) {
          signIn = "basic";
          reader = basic.result.reader;
        } else if (!basic.configured && access.state !== "on") {
          response = errorResponse(500, "misconfigured");
          errors.push("config");
        } else {
          const outcome: AccessOutcome = access.state === "on"
            ? await verifyAccess(request, access, ctx)
            : "absent";
          if (outcome === "ok") {
            signIn = "access";
          } else {
            if (!basic.configured) errors.push("config");
            if (outcome === "keys-unavailable") {
              response = errorResponse(503, "service unavailable", { retry: true });
              errors.push("access-keys");
            } else {
              if (outcome === "invalid") errors.push("access-token");
              response = errorResponse(401, "unauthorized", {
                challenge: wantsChallenge(request, url.pathname, access)
              });
              requestClass = "denied";
            }
          }
        }

        if (signIn !== "none") {
          const served = await serve(request, env, url.pathname);
          response = served.response;
          requestClass = served.requestClass;
          if (served.err !== undefined) errors.push(served.err);
        }
      }
    }

    logRequest({
      ray: request.headers.get("cf-ray") ?? "-",
      reader,
      auth: signIn,
      method: request.method,
      class: deniedClass(requestClass),
      status: response.status,
      ms: Math.max(0, Date.now() - started),
      err: errors.join(",")
    });
    return response;
  }
};