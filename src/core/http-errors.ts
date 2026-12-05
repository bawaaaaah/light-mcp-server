// Adapted from wing-mcp-server (MIT, https://github.com/bawaaaaah/wing-mcp-server), src/core/http-errors.ts.
import type { ErrorRequestHandler } from "express";
import { say } from "./lang.js";

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * A request the parsers refused, whatever the reason: body-parser and its siblings (`entity.parse.failed`,
 * `entity.too.large`, `parameters.too.many`, `request.size.invalid`, `charset.unsupported`…) raise an error with a 4xx
 * `status` (or `statusCode`), meant for the client (`expose`), and often the raw body (`body`), which may hold a
 * password or a token (the OAuth approval form carries the master token). It is answered with its status and a
 * generic message, and never logged.
 */
function clientRefusal(err: unknown): { status: number; type?: string } | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { type, status, statusCode, expose } = err as { type?: unknown; status?: unknown; statusCode?: unknown; expose?: unknown };
  const code = typeof status === "number" ? status : statusCode;
  if (typeof code !== "number" || code < 400 || code > 499) return undefined;
  if (expose !== true && typeof type !== "string" && !("body" in err)) return undefined;
  return { status: code, ...(typeof type === "string" ? { type } : {}) };
}

export function errorHandler(): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const refused = clientRefusal(err);
    if (refused) {
      res.status(refused.status).json({ error: refused.type === "entity.parse.failed" ? say("corps de requête illisible", "unreadable request body") : say("requête refusée", "request refused") });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Internal Server Error" });
  };
}
