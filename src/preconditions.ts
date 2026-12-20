function etagMatches(header: string, etag: string, weak: boolean): boolean {
  if (header.trim() === "*") return true;
  const tags = header.match(/(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/g) ?? [];
  return tags.some((tag) => {
    if (!weak && tag.startsWith("W/")) return false;
    return (weak ? tag.replace(/^W\//, "") : tag) === etag;
  });
}

function dateMatches(header: string, uploaded: Date, before: boolean): boolean {
  const timestamp = Date.parse(header);
  if (Number.isNaN(timestamp)) return false;
  const modified = Math.floor(uploaded.getTime() / 1000) * 1000;
  return before ? modified <= timestamp : modified > timestamp;
}

export function evaluatePreconditions(request: Request, object: R2Object): 304 | 412 | null {
  const ifMatch = request.headers.get("If-Match");
  if (ifMatch !== null) {
    if (!etagMatches(ifMatch, object.httpEtag, false)) return 412;
  } else {
    const unmodifiedSince = request.headers.get("If-Unmodified-Since");
    if (unmodifiedSince !== null && dateMatches(unmodifiedSince, object.uploaded, false)) return 412;
  }

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (etagMatches(ifNoneMatch, object.httpEtag, true)) return 304;
  } else {
    const modifiedSince = request.headers.get("If-Modified-Since");
    if (modifiedSince !== null && dateMatches(modifiedSince, object.uploaded, true)) return 304;
  }
  return null;
}
