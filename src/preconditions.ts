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
    const now = new Date(Date.now());
    const nowYear = now.getUTCFullYear();
    const limitYear = nowYear + 50;
    // Clamp February 29 to February 28 when the target year is not a leap year.
    const limitDay = now.getUTCMonth() === 1 && now.getUTCDate() === 29 &&
      new Date(Date.UTC(limitYear, 1, 29)).getUTCMonth() !== 1 ? 28 : now.getUTCDate();
    const limit = Date.UTC(limitYear, now.getUTCMonth(), limitDay, now.getUTCHours(),
      now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds());
    dateHeader = header.replace(
      /^([A-Za-z]{3})[a-z]+, (\d{2})-([A-Za-z]{3})-(\d{2}) (.*)$/,
      (_match, weekday: string, day: string, month: string, year: string, time: string) => {
        const century = Math.floor(nowYear / 100) * 100;
        const candidates = [century + 100, century, century - 100];
        for (const candidate of candidates) {
          const value = `${weekday}, ${day} ${month} ${candidate + Number(year)} ${time}`;
          if (Date.parse(value) <= limit) return value;
        }
        return "";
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

// Date conditions are skipped for a representation without a modification date of its own.
export function evaluatePreconditions(
  request: Request,
  object: Pick<R2Object, "httpEtag"> & Partial<Pick<R2Object, "uploaded">>
): 304 | 412 | null {
  const ifMatch = request.headers.get("If-Match");
  if (ifMatch !== null) {
    if (!etagMatches(ifMatch, object.httpEtag, false)) return 412;
  } else {
    const unmodifiedSince = request.headers.get("If-Unmodified-Since");
    if (unmodifiedSince !== null && object.uploaded !== undefined &&
        dateMatches(unmodifiedSince, object.uploaded, false)) return 412;
  }

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (etagMatches(ifNoneMatch, object.httpEtag, true)) return 304;
  } else {
    const modifiedSince = request.headers.get("If-Modified-Since");
    if (modifiedSince !== null && object.uploaded !== undefined &&
        dateMatches(modifiedSince, object.uploaded, true)) return 304;
  }
  return null;
}
