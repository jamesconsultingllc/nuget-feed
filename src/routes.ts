import type { RequestClass, RouteResult } from "./types";

export const galleryPage = "index.html";

// Sleet's package gallery is a single page at the feed root. Readers sign in to it like any other path.
// It lists the feed from sleet.packageindex.json, which is opened only while the feed has the page.
const galleryRoutes = new Map<string, RouteResult>([
  ["/", { key: galleryPage, requestClass: "gallery" }],
  ["/index.html", { key: galleryPage, requestClass: "gallery" }],
  ["/sleet.packageindex.json", { key: "sleet.packageindex.json", requestClass: "gallery", requiresGalleryPage: true }]
]);

export function isGalleryPage(pathname: string): boolean {
  return galleryRoutes.get(pathname)?.key === galleryPage;
}

const resourcePath = new RegExp(
  "^/(?:index\\.json|search/query|autocomplete/query|registration/[a-z0-9_][a-z0-9._-]*/index\\.json|registration/[a-z0-9_][a-z0-9._-]*/(?:[^/]+/)*[^/]+\\.json|flatcontainer/[a-z0-9_][a-z0-9._-]*/index\\.json|flatcontainer/[a-z0-9_][a-z0-9._-]*/[a-z0-9][a-z0-9.-]*/(?:[a-z0-9_][a-z0-9._-]*\\.(?:nupkg|nuspec)|icon|readme))$"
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
  const gallery = galleryRoutes.get(pathname);
  if (gallery !== undefined) return { ...gallery };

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
  if (key === galleryPage) return "text/html; charset=utf-8";
  if (key.endsWith(".json") || key === "search/query" || key === "autocomplete/query") {
    return "application/json; charset=utf-8";
  }
  if (key.endsWith(".nupkg")) return "application/octet-stream";
  return r2ContentType ?? "application/octet-stream";
}

export function cacheControlFor(): string {
  return "private, no-store";
}

// Adds to the gallery's own meta policy, which cannot set frame-ancestors. Any other response, such as a
// nuspec that R2 labels application/xml, may not run script, submit a form or set a base URL if opened directly.
export function contentSecurityPolicyFor(key?: string): string {
  return key === galleryPage
    ? "frame-ancestors 'none'"
    : "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox";
}
