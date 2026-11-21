/** Managed artwork in a .lightshow. The QXF marker doubles as its ZIP member name. Manufacturer
 * paths remain opaque XML, including references to an image unavailable on the packing machine. */
import { say } from "../../../core/lang.js";
import { decodeDefinition } from "../venue/definition-files.js";
import { decodeGoboImage, MAX_GOBO_IMAGE_BYTES } from "../venue/gobo-image.js";
import type { GoboImageStore } from "../venue/gobo-image-store.js";
import { GOBO_REFERENCE_PREFIX, managedGoboKey } from "../venue/gobo-reference.js";
import { qxfCapabilityResources, type QxfCapabilityResource } from "../venue/qxf-import.js";
import type { FixturePlan, FixturePolicy } from "./archive-fixtures.js";

type Blobs = Record<string, Uint8Array>;
const invalid = () => new Error(say("Image de gobo incohérente dans l’archive.", "Inconsistent gobo artwork in the archive."));

function* usages(bytes: Uint8Array): Generator<QxfCapabilityResource> {
  const xml = decodeDefinition(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).text;
  if (xml.includes("Res") || xml.includes("Color") || xml.includes("<?light-gobo-image")) yield* qxfCapabilityResources(xml);
}

/** Compare effective slot resources, including legacy values the engine imports from another field. */
export function capabilityResourceSignature(bytes: Uint8Array): string {
  return JSON.stringify(Array.from(usages(bytes), (u) => JSON.stringify([u.channel, u.occurrence, u.index, u.kind, u.value])).sort());
}

export function managedArtworkReferences(defs: Iterable<Uint8Array>, skipInvalid = false): Set<string> {
  const result = new Set<string>();
  for (const bytes of defs) {
    try {
      const found = new Set<string>();
      for (const use of usages(bytes)) if ((use.kind === "reference" || use.kind === "artwork") && managedGoboKey(use.value)) found.add(use.value);
      for (const name of found) result.add(name);
    } catch (error) {
      // An unreadable archived QXF is reported in the fixture plan and cannot justify adding a blob.
      if (!skipInvalid) throw error;
    }
  }
  return result;
}

export function packGobos(defs: Iterable<Uint8Array>, store: GoboImageStore, budget: number): Blobs {
  const blobs: Blobs = {};
  for (const reference of Array.from(managedArtworkReferences(defs)).sort()) {
    const key = managedGoboKey(reference)!;
    const image = store.get(key);
    if (!image) continue;
    budget -= image.bytes.length;
    if (budget < 0) throw new Error(say("Images de gobos trop volumineuses pour cette archive.", "Gobo artwork exceeds the archive size limit."));
    blobs[reference] = image.bytes;
  }
  return blobs;
}

/** Apply before inflating a reserved entry; an invalid name never reaches a path operation. */
export function isArchiveGobo(name: string, size: number): boolean {
  if (!name.startsWith(GOBO_REFERENCE_PREFIX)) return false;
  if (!managedGoboKey(name) || size > MAX_GOBO_IMAGE_BYTES) throw invalid();
  return true;
}

export function checkGoboBytes(name: string, bytes: Uint8Array): void {
  const key = managedGoboKey(name);
  if (!key) throw invalid();
  const image = decodeGoboImage(bytes);
  if (image.id !== key.id || image.format !== key.format || !image.bytes.equals(bytes)) throw invalid();
}

export function checkArchiveGobos(manifest: unknown, blobs: Blobs, defs: Iterable<Uint8Array>): void {
  const names = Object.keys(blobs);
  if (manifest === undefined && !names.length) return; // older archives
  if (!Array.isArray(manifest) || manifest.length !== names.length ||
      manifest.some((item: unknown) => typeof item !== "string" || !managedGoboKey(item) || !Object.hasOwn(blobs, item)) ||
      new Set(manifest).size !== names.length) throw invalid();
  if (!names.length) return;
  const referenced = managedArtworkReferences(defs, true);
  for (const name of names) {
    if (!referenced.has(name)) throw invalid();
    checkGoboBytes(name, blobs[name]);
  }
}

export interface GoboRestoreSummary {
  /** Managed references in definitions being installed or already identical to the incoming one. */
  import: string[];
  unchanged: string[];
  missing: string[];
}

export function planRestoreGobos(plan: FixturePlan, policy: FixturePolicy, blobs: Blobs, store: GoboImageStore): GoboRestoreSummary | undefined {
  if (policy === "none") return undefined;
  const selected = plan.entries.filter((entry) => entry.status !== "differs" || policy === "replace").map((entry) => entry.bytes);
  const needed = managedArtworkReferences(selected);
  if (!needed.size) return undefined;
  const summary: GoboRestoreSummary = { import: [], unchanged: [], missing: [] };
  for (const name of Array.from(needed).sort()) {
    const existing = store.get(managedGoboKey(name)!);
    if (existing) summary.unchanged.push(name);
    else if (Object.hasOwn(blobs, name)) summary.import.push(name);
    else summary.missing.push(name);
  }
  return summary;
}

/** All selected blobs and existing destinations were checked first. Publish immutable assets before
 * the show, venue or QXF points at them. Retrying after an I/O failure reuses any published blobs. */
export function applyRestoreGobos(plan: GoboRestoreSummary | undefined, blobs: Blobs, store: GoboImageStore): void {
  if (plan) for (const name of plan.import) store.put(blobs[name]);
}
