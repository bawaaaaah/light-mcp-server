/**
 * The name the CLI saves a server download under, from its `Content-Disposition` (pure, testable without a server).
 */
import path from "node:path";
import { parse } from "content-disposition";

/** Characters Windows refuses in a file name (`:` also makes `C:x` drive-relative); separators are handled before. */
const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
/** Device names Windows reserves, with or without an extension (`NUL`, `con.lightshow`, `COM1.txt`). */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * The file name a `Content-Disposition` header gives, or `fallback`. RFC 6266 §4.3: `filename*` (RFC 8187, decoded)
 * wins over `filename`, quoted (with its backslash escapes) or a plain token. Only the last part of a path is kept, so
 * a server cannot make the CLI write outside the current folder. A header that does not parse, an empty name, `.`,
 * `..`, a control character (C0, DEL or C1), or a name Windows would refuse or misread (forbidden character,
 * drive-relative `C:x`, reserved device name, trailing dot or space) gives `fallback`, on every platform: the file
 * may be copied to Windows later.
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
  if (!name || /\p{Cc}/u.test(name)) return fallback;
  const base = path.posix.basename(name.replace(/\\/g, "/"));
  if (!base || base === "." || base === "..") return fallback;
  if (WINDOWS_FORBIDDEN.test(base) || WINDOWS_RESERVED.test(base) || /[. ]$/.test(base)) return fallback;
  return base;
}
