/**
 * The name the CLI saves a server download under, from its `Content-Disposition` (pure, testable without a server).
 */
import path from "node:path";
import { parse } from "content-disposition";

/**
 * The file name a `Content-Disposition` header gives, or `fallback`. RFC 6266 §4.3: `filename*` (RFC 8187, decoded)
 * wins over `filename`, quoted (with its backslash escapes) or a plain token. Only the last part of a path is kept, so
 * a server cannot make the CLI write outside the current folder; a header that does not parse, an empty name, `.`,
 * `..` or a control character gives `fallback`.
 */
export function attachmentName(header: string | null | undefined, fallback: string): string {
  if (!header) return fallback;
  let name: string | undefined;
  try {
    // parse() decodes filename* into filename when it can, and keeps the plain filename when it cannot
    name = parse(header).parameters.filename;
  } catch {
    return fallback;
  }
  if (!name || /[\u0000-\u001f\u007f]/.test(name)) return fallback;
  const base = path.posix.basename(name.replace(/\\/g, "/"));
  return base && base !== "." && base !== ".." ? base : fallback;
}
