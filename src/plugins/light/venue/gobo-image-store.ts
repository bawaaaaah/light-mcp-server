/** Private, content-addressed gobo artwork. QXF resource names never enter the filesystem API. */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { say } from "../../../core/lang.js";
import { decodeGoboImage, decodeGoboImageBase64, MAX_GOBO_IMAGE_BYTES, type GoboImage, type GoboImageInfo, type GoboImageKey } from "./gobo-image.js";

export type { GoboImageInfo, GoboImageKey } from "./gobo-image.js";

const invalidBlob = () => new Error(say("Image de gobo privée endommagée.", "Damaged private gobo image."));
const invalidFolder = () => new Error(say("Dossier d’images de gobos privé invalide.", "Invalid private gobo image directory."));

function blobName(key: GoboImageKey): string {
  if (typeof key?.id !== "string" || key.id.length !== 64 || !/^[a-f0-9]{64}$/.test(key.id) || (key.format !== "png" && key.format !== "svg")) {
    throw new Error(say("Clé d’image de gobo invalide.", "Invalid gobo image key."));
  }
  return `${key.id}.${key.format}`;
}

/** The descriptor, rather than a second path lookup, supplies both the size and the contents.
 * A growing file costs at most its original bounded size plus a one-byte check for trailing data. */
function readBlob(file: string): Buffer | undefined {
  const listed = lstatSync(file, { throwIfNoEntry: false });
  if (!listed) return undefined;
  if (!listed.isFile() || !listed.size || listed.size > MAX_GOBO_IMAGE_BYTES) throw invalidBlob();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== listed.dev || stat.ino !== listed.ino || stat.size !== listed.size) throw invalidBlob();
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw invalidBlob();
      offset += n;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null)) throw invalidBlob();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export class GoboImageStore {
  private readonly folder: string;

  constructor(dataRoot: string) {
    this.folder = path.resolve(dataRoot, "gobos");
  }

  put(bytes: Uint8Array, onCreated?: () => void): GoboImageInfo {
    return this.publish(decodeGoboImage(bytes), onCreated);
  }

  putBase64(value: string): GoboImageInfo {
    return this.publish(decodeGoboImageBase64(value));
  }

  get(key: GoboImageKey): GoboImage | undefined {
    const name = blobName(key);
    if (!this.directory(false)) return undefined;
    const bytes = readBlob(path.join(this.folder, name));
    if (!bytes) return undefined;
    const image = decodeGoboImage(bytes);
    // Canonicalizing a tampered blob could strip an added comment or reformat SVG back into the
    // expected image. The bytes on disk must themselves be the exact content addressed by this key.
    if (image.format !== key.format || image.id !== key.id || !image.bytes.equals(bytes)) throw invalidBlob();
    return image;
  }

  private directory(create: boolean): boolean {
    if (create) mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const dir = lstatSync(this.folder, { throwIfNoEntry: false });
    if (!dir) return false;
    if (!dir.isDirectory()) throw invalidFolder(); // symlinks, including dangling links, are never a library
    return true;
  }

  private publish(image: GoboImage, onCreated?: () => void): GoboImageInfo {
    const { bytes, ...info } = image;
    const existing = this.get(info);
    if (existing) {
      if (!existing.bytes.equals(bytes)) throw invalidBlob();
      return info;
    }
    this.directory(true);
    const target = path.join(this.folder, blobName(info));
    const temporary = path.join(this.folder, `.upload-${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, bytes);
      } finally {
        closeSync(fd);
      }
      // Unlike rename, a hard link publishes complete bytes only if the name is still free.
      try {
        linkSync(temporary, target);
        onCreated?.();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const winner = this.get(info);
        if (!winner || !winner.bytes.equals(bytes)) throw invalidBlob();
      }
    } finally {
      unlinkSync(temporary);
    }
    return info;
  }
}
