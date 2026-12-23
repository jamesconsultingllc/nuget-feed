export interface FeedEnv {
  FEED: R2Bucket;
  READ_VERIFIERS: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

declare global {
  namespace Cloudflare {
    interface Env {
      FEED: R2Bucket;
      READ_VERIFIERS: string;
      ACCESS_TEAM_DOMAIN?: string;
      ACCESS_AUD?: string;
    }
  }
}

export type RequestClass =
  | "index"
  | "registration"
  | "flat"
  | "nupkg"
  | "search"
  | "gallery"
  | "denied"
  | "other";

export type SignIn = "basic" | "access" | "none";

export interface RequestLog {
  ray: string;
  reader: string;
  auth: SignIn;
  method: string;
  class: RequestClass;
  status: number;
  ms: number;
  err: string;
}

export interface AuthResult {
  ok: boolean;
  reader: string;
}

export interface RouteResult {
  key: string;
  requestClass: RequestClass;
  requiresGalleryPage?: boolean;
}
