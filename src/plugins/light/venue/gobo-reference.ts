/** Resolve a QXF resource label against associations scoped by the caller to its definition.
 * A manufacturer's QXF string is opaque, even when it looks like a URL or filesystem path. */
import type { GoboImageKey } from "./gobo-image.js";

export type GoboReference =
  | { status: "available"; reference: string; asset: GoboImageKey }
  | { status: "missing"; reference: string; asset?: GoboImageKey };

export function resolveGoboReference(reference: string, associations: ReadonlyMap<string, GoboImageKey>, assetsById: ReadonlyMap<string, GoboImageKey>): GoboReference {
  const linked = associations.get(reference);
  if (!linked) return { status: "missing", reference };
  const asset = { id: linked.id, format: linked.format };
  const known = assetsById.get(asset.id);
  if (!known || known.id !== asset.id || known.format !== asset.format) return { status: "missing", reference, asset };
  return { status: "available", reference, asset };
}
