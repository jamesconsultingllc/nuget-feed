import type { RequestClass, RouteResult } from "./types";

const resourcePath = new RegExp(
  "^/(?:index\\.json|search/query|autocomplete/query|registration/[a-z0-9][a-z0-9._-]*/index\\.json|registration/[a-z0-9][a-z0-9._-]*/(?:[^/]+/)*[^/]+\\.json|flatcontainer/[a-z0-9][a-z0-9._-]*/index\\.json|flatcontainer/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9.-]*/(?:[a-z0-9][a-z0-9._-]*\\.(?:nupkg|nuspec)|icon|readme))$"
);

function classify(key: string): RequestClass {
  if (key === "index.json") return "index";
  if (key.startsWith("registration/")) return "registration";
  if (key.startsWith("flatcontainer/")) {
    return key.endsWith(".nupkg") ? "nupkg" : "flat";
  }
  if (key.startsWith("search/") || key.startsWith("autocomplete/")) return "search";
  return "other";
}

export function normalizeRoute(pathname: string): RouteResult | null {
  if (
    /%2f|%5c|%2e/i.test(pathname) ||
    pathname.includes("\\") ||
    pathname.includes("//")
  ) {
    return null;
  }

  const segments = pathname.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  if (!resourcePath.test(pathname)) return null;

  const key = pathname.slice(1);
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(key)) return null;
  return { key, requestClass: classify(key) };
}

export function contentTypeFor(key: string, r2ContentType: string | undefined): string {
  if (key.endsWith(".json") || key === "search/query" || key === "autocomplete/query") {
    return "application/json; charset=utf-8";
  }
  if (key.endsWith(".nupkg")) return "application/octet-stream";
  return r2ContentType ?? "application/octet-stream";
}

export function cacheControlFor(key: string): string {
  return key.endsWith(".nupkg")
    ? "private, max-age=31536000, immutable"
    : "private, no-store";
}
