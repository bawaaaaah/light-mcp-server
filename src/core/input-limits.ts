/**
 * Limits the server enforces and the interface checks beside the field, so the two never disagree.
 * Pure: imported by the web as by the server.
 */

/** What a user types to sign in: each account holds at most one of the two. */
export const SECRET_KINDS = ["pin", "password"] as const;
export type SecretKind = (typeof SECRET_KINDS)[number];

/** A PIN: 4 to 8 digits. */
export const PIN_RE = /^\d{4,8}$/;

/** A password's length, in characters (code points) once normalised. */
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

/** NFC: the same password typed on a tablet and on a computer may arrive composed differently. */
export const normalizePassword = (password: string): string => password.normalize("NFC");

export function isPassword(value: string): boolean {
  if (value.length > PASSWORD_MAX * 4) return false; // bounded before any work on it
  const length = [...normalizePassword(value)].length;
  return length >= PASSWORD_MIN && length <= PASSWORD_MAX;
}

/** The highest Art-Net port address (15 bits: net, sub-net, universe). */
export const MAX_ARTNET_PORT_ADDRESS = 32767;
