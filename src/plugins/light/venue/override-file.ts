import path from "node:path";
import { say } from "../../../core/lang.js";
import { isJsonObject, readGuardedEntity } from "../data/guarded-entity.js";
import { ID_RE, stableStringify, type Collection, type FolderStore } from "../data/store.js";
import { writeWhole } from "./library.js";
import type { FixtureOverrides, TrackOverrides } from "./overrides.js";

function hasExtensions(raw: unknown, known: unknown): boolean {
  if (Array.isArray(raw)) return !Array.isArray(known) || raw.length > known.length || raw.some((value, i) => hasExtensions(value, known[i]));
  if (!isJsonObject(raw)) return false;
  return !isJsonObject(known) || Object.entries(raw).some(([key, value]) => !Object.hasOwn(known, key) || hasExtensions(value, known[key]));
}

/** A missing enable switch and an explicitly disabled switch have the same effect. An empty fade list is significant. */
function tracksSettings(value?: TrackOverrides): TrackOverrides {
  return { ...(value?.enabled ? { enabled: true } : {}), ...(value?.fade ? { fade: value.fade } : {}) };
}

function samePart(left: FixtureOverrides | undefined, right: FixtureOverrides | undefined, part: keyof FixtureOverrides): boolean {
  const settings = (overrides?: FixtureOverrides) => part === "tracks" ? tracksSettings(overrides?.tracks) : overrides?.[part];
  return stableStringify(settings(left)) === stableStringify(settings(right));
}

/** Apply the changed correction keys to the original JSON. Discarding a container with opaque data is ambiguous. */
function changeFields(raw: unknown, before: unknown, after: unknown): unknown {
  if (stableStringify(before) === stableStringify(after)) return raw;
  if (isJsonObject(raw) && isJsonObject(before) && isJsonObject(after)) {
    const result = new Map(Object.entries(raw));
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const value = changeFields(result.get(key), before[key], after[key]);
      if (value === undefined) result.delete(key);
      else result.set(key, value);
    }
    return Object.fromEntries(result);
  }
  if (hasExtensions(raw, before)) throw new Error(say(
    "Cette correction supprimerait des champs inconnus du fichier. Conservez-les ou retirez-les explicitement avant de réessayer.",
    "This correction would remove unknown fields from the file. Preserve or explicitly remove them before retrying.",
  ));
  return after;
}

/** A correction changes one part of a single existing fixture or model, preserving the exact previous version for undo. */
export function saveGuardedOverride<T extends { id: string; overrides?: FixtureOverrides | undefined }>(
  store: FolderStore, collection: Collection<T>, before: T | undefined, next: T | undefined, part: keyof FixtureOverrides,
): void {
  store.assertAvailable();
  const id = before?.id ?? next?.id;
  if (id === undefined) return;
  if (!ID_RE.test(id)) throw new Error(say("Identifiant de correction invalide.", "Invalid correction ID."));
  const relative = path.join(collection.name, id + ".json");
  const file = path.join(store.root, relative);
  const field = part === "dependencies" || part === "fadeRanges" ? { field: part } : {};
  const notifyPut = (item: T) => {
    collection.adoptPersisted(item);
    store.emit({ collection: collection.name, id, kind: "put", ...field });
  };
  if (!before) {
    if (next) {
      const item = collection.validate(next);
      writeWhole(file, Buffer.from(stableStringify(item)), true);
      notifyPut(item);
    }
    return;
  }
  const oldPart = before.overrides?.[part];
  const newPart = next?.overrides?.[part];
  if (samePart(before.overrides, next?.overrides, part)) return;
  const changed = () => new Error(say("Le fichier de correction a changé. Rechargez le lieu.", "The correction file changed. Reload the venue."));
  const entity = readGuardedEntity(store, collection, before, changed);
  const { raw } = entity;
  if (!next) {
    changeFields(raw, before, undefined);
    collection.delete(before.id, entity.verify, field.field);
    return;
  }
  const overrides = new Map(isJsonObject(raw.overrides) ? Object.entries(raw.overrides) : []);
  // An empty tracks object still inherits the model's fade list. A fixture can disable its
  // last switch while retaining opaque sibling fields, just as a group switch does.
  const updated = changeFields(overrides.get(part), oldPart, part === "tracks" && !newPart ? {} : newPart);
  if (updated === undefined || (!newPart && isJsonObject(updated) && !Object.keys(updated).length)) overrides.delete(part);
  else overrides.set(part, updated);
  if (overrides.size) raw.overrides = Object.fromEntries(overrides);
  else delete raw.overrides;
  const bytes = Buffer.from(JSON.stringify(raw, null, 2) + "\n");
  const saved = collection.validate(JSON.parse(bytes.toString("utf8")));
  if (saved.id !== before.id || !samePart(saved.overrides, next.overrides, part)) throw changed();
  entity.publish(bytes);
  notifyPut(saved);
}
