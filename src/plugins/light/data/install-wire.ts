import { BUILT_IN_ROLE_IDS } from "../../../core/built-in-roles.js";
import type { InstallItem } from "./install-archive.js";
/** Binary import request shared by browser, CLI and server: big-endian options length, UTF-8 JSON options, ZIP. */
export const INSTALL_UPLOAD_TYPE = "application/vnd.light.install-import";
const maxOptionsBytes = 8 * 1024 * 1024;

export function encodeInstallUploadHeader(options: object): Uint8Array<ArrayBuffer> {
  const header = new TextEncoder().encode(JSON.stringify(options));
  if (header.length > maxOptionsBytes) throw new Error("Installation options too large");
  const out = new Uint8Array(4 + header.length);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  return out;
}

export function encodeInstallUpload(bytes: Uint8Array, options: object): Uint8Array<ArrayBuffer> {
  const header = encodeInstallUploadHeader(options);
  const out = new Uint8Array(header.length + bytes.length);
  out.set(header);
  out.set(bytes, header.length);
  return out;
}

export function decodeInstallUpload(body: Uint8Array): { options: Record<string, unknown>; bytes: Uint8Array } {
  if (body.byteLength < 4) throw new Error("Missing installation options");
  const size = new DataView(body.buffer, body.byteOffset, 4).getUint32(0);
  if (size > maxOptionsBytes || 4 + size >= body.length) throw new Error("Invalid installation options size");
  const options: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(4, 4 + size)));
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Invalid installation options");
  return { options: Object.fromEntries(Object.entries(options)), bytes: body.subarray(4 + size) };
}

export function defaultInstallItem(item: Pick<InstallItem, "key" | "kind">): boolean {
  return !["secret", "trash", "history", "qlc"].includes(item.kind) && item.key !== "settings/server.json";
}

const builtInInstallRoles = new Set(Object.values(BUILT_IN_ROLE_IDS).map((id) => `roles/${id}.json`));

export function canRemoveInstallItem(item: Pick<InstallItem, "key">): boolean {
  return !builtInInstallRoles.has(item.key);
}
