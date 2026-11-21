/** Resolve a QXF resource label against associations scoped by the caller to its definition.
 * A manufacturer's QXF string is opaque, even when it looks like a URL or filesystem path. */
import type { GoboImageKey } from "./gobo-image.js";
import { say } from "../../../core/lang.js";

export const GOBO_REFERENCE_PREFIX = "light-gobos/";
const marker = /^light-gobos\/([a-f0-9]{64})\.(png|svg)$/;

/** The only QXF/ZIP spelling that can identify an asset in the application's store. */
export function managedGoboKey(reference: string): GoboImageKey | undefined {
  const match = marker.exec(reference);
  if (!match || match[0] !== reference) return undefined;
  return { id: match[1], format: match[2] === "png" ? "png" : "svg" };
}

export function managedGoboReference(key: GoboImageKey): string {
  const reference = `${GOBO_REFERENCE_PREFIX}${key.id}.${key.format}`;
  if (!managedGoboKey(reference)) throw new Error(say("Clé d’image de gobo invalide.", "Invalid gobo image key."));
  return reference;
}

/** A range describes the reference, independently of whether a managed blob is currently installed. */
export interface RangeArtwork {
  reference: string;
  asset?: GoboImageKey;
}

export type GoboReference =
  | { status: "available"; reference: string; asset: GoboImageKey }
  | { status: "missing"; reference: string; asset?: GoboImageKey };

export function resolveGoboReference(reference: string, associations: ReadonlyMap<string, GoboImageKey>, assetsById: ReadonlyMap<string, GoboImageKey>): GoboReference {
  const linked = managedGoboKey(reference) ?? associations.get(reference);
  if (!linked) return { status: "missing", reference };
  const asset = { id: linked.id, format: linked.format };
  const known = assetsById.get(asset.id);
  if (!known || known.id !== asset.id || known.format !== asset.format) return { status: "missing", reference, asset };
  return { status: "available", reference, asset };
}
