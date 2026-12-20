function etagMatches(header: string, etag: string, weak: boolean): boolean {
  if (header.trim() === "*") return true;
  const tags = header.match(/(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/g) ?? [];
  return tags.some((tag) => {
    if (!weak && tag.startsWith("W/")) return false;
    return (weak ? tag.replace(/^W\//, "") : tag) === etag;
  });
}

function dateMatches(header: string, uploaded: Date, before: boolean): boolean {
  const imfFixdate =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
  const rfc850 =
    /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
  const asctime =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
  if (!imfFixdate.test(header) && !rfc850.test(header) && !asctime.test(header)) return false;
  let dateHeader = header;
  if (rfc850.test(header)) {
    const nowYear = new Date(Date.now()).getUTCFullYear();
    dateHeader = header.replace(
      /^([A-Za-z]{3})[a-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (.*)$/,
      (_match, weekday: string, day: string, month: string, year: string, time: string) => {
        let fullYear = Math.floor(nowYear / 100) * 100 + Number(year);
        if (fullYear < nowYear - 50) fullYear += 100;
        if (fullYear > nowYear + 50) fullYear -= 100;
        return `${weekday}, ${day} ${month} ${fullYear} ${time}`;
      }
    );
  }
  const timestamp = Date.parse(dateHeader);
  if (Number.isNaN(timestamp)) return false;
  const date = new Date(timestamp);
  const parts = header.match(
    /(?:,\s(\d{2})[ -](Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d))/
  );
  if (parts === null) return false;
  const month = parts[2] ?? parts[3];
  const day = Number(parts[1] ?? parts[4]);
  if (date.getUTCDate() !== day || date.getUTCMonth() !==
      ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(month)) {
    return false;
  }
  const modified = Math.floor(uploaded.getTime() / 1000) * 1000;
  return before ? modified <= timestamp : modified > timestamp;
}

export function evaluatePreconditions(
  request: Request,
  object: Pick<R2Object, "httpEtag" | "uploaded">
): 304 | 412 | null {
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
