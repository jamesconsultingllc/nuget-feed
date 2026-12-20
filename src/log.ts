import type { RequestClass, RequestLog } from "./types";

export function logRequest(record: RequestLog): void {
  console.log(JSON.stringify(record));
}

export function deniedClass(requestClass: RequestClass): RequestClass {
  return requestClass === "other" ? "denied" : requestClass;
}
