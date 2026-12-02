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
 * A request body the parser refused (body-parser: `type` « entity.* », a 4xx status). Its error carries the raw body
 * (`body`), which may hold a password or a token: it is answered with a generic 4xx and never logged.
 */
function bodyRefusal(err: unknown): { status: number; type: string } | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { type, status } = err as { type?: unknown; status?: unknown };
  if (typeof type !== "string" || !type.startsWith("entity.") && type !== "charset.unsupported" && type !== "encoding.unsupported") return undefined;
  return { status: typeof status === "number" && status >= 400 && status < 500 ? status : 400, type };
}

export function errorHandler(): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const refused = bodyRefusal(err);
    if (refused) {
      res.status(refused.status).json({ error: refused.type === "entity.parse.failed" ? say("corps de requête illisible", "unreadable request body") : say("corps de requête refusé", "request body refused") });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Internal Server Error" });
  };
}
