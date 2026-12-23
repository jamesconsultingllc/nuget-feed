// Sleet's gallery page shows secondary text in gray in dark mode, fades its separators and disabled
// pager buttons, and its links fall below 4.5:1 on hover. The Worker adds this block after Sleet's
// own styles when it serves the page, so the page in the feed stays exactly as Sleet wrote it.
// Hierarchy comes from Sleet's sizes and weights; a disabled pager button is told apart by normal
// weight instead of fading. White on Sleet's dark note background is 11.9:1, so that background is
// one shade darker. No dark link colour can reach 4.5:1 on the hover background and also 3:1 against
// white text, so links inside readme text are underlined instead of told apart by colour alone.
export const galleryStyle = [
  "",
  "/* Added by the feed's Worker: white text in dark mode, text and links of at least 4.5:1 in both",
  "   themes, and icons that stay visible in forced colors. */",
  ":root{--fg:#fff;--muted:#fff;--warn-bg:#423418;--link:#62abf5}",
  ":root[data-theme=\"light\"]{--link:#0f6cbd}",
  "a,.pkg:hover .pkg-id{color:var(--link)}",
  ".readme a{text-decoration:underline}",
  ".dot,.off{opacity:1}",
  "#search::placeholder{opacity:1}",
  ".pager .off{color:var(--muted);font-weight:400}",
  "@media (forced-colors:active){",
  "  header h1 a::before{forced-color-adjust:none}",
  "  #mode::before{forced-color-adjust:none;background:ButtonText}",
  "  .sub > a.project::before,.sub > a.nupkg::before,.sub > a.nuspec::before{forced-color-adjust:none;background:LinkText}",
  "  .icon-slot::before,.readme .img-off::before,.note::before,.err::before{forced-color-adjust:none;background:CanvasText}",
  "}",
  ""
].join("\n");

// The page's own policy allows only hashed style blocks; a test checks this matches galleryStyle.
export const galleryStyleHash = "sha256-Vp6eXpMi9bgcxlDHUXL88SOpJqcZTnEl3uavZCF++pk=";

// Part of the styled page's ETag, so a new style block never matches a copy with the old one.
const styleTag = galleryStyleHash.slice(7).replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
const maxStyledBytes = 1024 * 1024;
const policyMeta = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g;
const hashSource = /^'sha(?:256|384|512)-[A-Za-z0-9+/_-]+={0,2}'$/i;

// Returns the page with the block added, or null when Sleet's markup is not the shape this expects.
export function styleGalleryPage(html: string): string | null {
  const headEnd = html.indexOf("</head>");
  const policies = [...html.matchAll(policyMeta)];
  if (headEnd < 0 || policies.length !== 1) return null;
  const meta = policies[0];
  const metaEnd = meta.index + meta[0].length;
  if (metaEnd > headEnd) return null;
  // Browsers decode character references before splitting the policy on ";", and split only on ASCII
  // whitespace, so a policy with "&" or anything outside printable ASCII is left alone rather than
  // read differently from the browser.
  if (/[^\x20-\x7e]|&/.test(meta[1])) return null;

  const directives = meta[1].split(";");
  if (directives.some((directive) => /^\s*style-src-(?:elem|attr)\s/i.test(directive))) return null;
  const styleIndex = directives.findIndex((directive) => /^\s*style-src\s/i.test(directive));
  if (styleIndex < 0) return null;
  const sources = directives[styleIndex].trim().split(/\s+/).slice(1);
  if (!sources.some((source) => hashSource.test(source))) return null;
  if (sources.some((source) => source.toLowerCase() === "'unsafe-inline'")) return null;
  directives[styleIndex] = `${directives[styleIndex].trimEnd()} '${galleryStyleHash}'`;

  const styleEnd = html.lastIndexOf("</style>", headEnd);
  if (styleEnd < metaEnd) return null;
  const insertAt = styleEnd + "</style>".length;
  const newMeta = `<meta http-equiv="Content-Security-Policy" content="${directives.join(";")}">`;
  return html.slice(0, meta.index) + newMeta + html.slice(metaEnd, insertAt) +
    `\n<style>${galleryStyle}</style>` + html.slice(insertAt);
}

function styledEtag(etag: string): string | null {
  const match = /^(W\/)?"([\x21\x23-\x7e\x80-\xff]*)"$/.exec(etag);
  return match === null ? null : `${match[1] ?? ""}"${match[2]}-${styleTag}"`;
}

export interface GalleryPage {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
  // False when the page is served exactly as stored, with the stored ETag.
  styled: boolean;
}

// Reads the page to style it. Returns null, without reading, for a page that is compressed or too large
// to style, which is then streamed as stored.
export async function readGalleryPage(object: R2ObjectBody): Promise<GalleryPage | null> {
  if (object.size > maxStyledBytes || object.httpMetadata?.contentEncoding) return null;
  const body = new Uint8Array(await object.arrayBuffer());
  const asStored = { body, etag: object.httpEtag, styled: false };
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return asStored;
  }
  const styled = styleGalleryPage(html);
  const etag = styledEtag(object.httpEtag);
  if (styled === null || etag === null) return asStored;
  return { body: new TextEncoder().encode(styled), etag, styled: true };
}
