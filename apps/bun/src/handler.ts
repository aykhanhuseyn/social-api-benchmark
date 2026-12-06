/** Route handler wrappers: consistent error mapping and authentication. */
import type { BunRequest } from "bun";
import { requireAuth } from "./auth.ts";
import { errorResponse, HttpError } from "./http.ts";

export type Req = BunRequest<string>;
export type PublicHandler = (req: Req) => Response | Promise<Response>;
export type AuthedHandler = (req: Req, me: number) => Response | Promise<Response>;

/** Maps any thrown value to an error response. Never leaks internals. */
export function toErrorResponse(err: unknown): Response {
  if (err instanceof HttpError) return errorResponse(err.code, err.message);
  console.error("unhandled error:", err);
  return errorResponse("internal", "internal server error");
}

export function pub(fn: PublicHandler): (req: Req) => Promise<Response> {
  return async (req) => {
    try {
      return await fn(req);
    } catch (err) {
      return toErrorResponse(err);
    }
  };
}

export function authed(fn: AuthedHandler): (req: Req) => Promise<Response> {
  return async (req) => {
    try {
      const me = requireAuth(req);
      return await fn(req, me);
    } catch (err) {
      return toErrorResponse(err);
    }
  };
}
