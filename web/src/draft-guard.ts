/**
 * Whether an editor's draft is still the version it opened with (docs/specs/ui-dashboards.md, « Fermeture et
 * brouillon »): closing an untouched draft asks nothing. Pure, tested without a browser; the hook is hooks/useDraftGuard.ts.
 */

/** No value: missing, `undefined`, an empty text, an empty list, or an object of such values (`{}` included). */
export function emptyValue(v: unknown): boolean {
  if (v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v && typeof v === "object") return Object.values(v as Record<string, unknown>).every(emptyValue);
  return false;
}

/**
 * The same JSON value: object keys in any order, and every empty value (`undefined`, `""`, `[]`, `{}`) the same as a
 * missing key (a field emptied, a list emptied by its last untick, `{ palette: undefined }` all save as nothing). Arrays
 * keep their order: a list reordered is a change, unless the caller sorts it first (`unordered`).
 */
export function sameDraft(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (emptyValue(a) && emptyValue(b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, k) => sameDraft(item, b[k]));
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) if (!sameDraft(left[key], right[key])) return false;
  return true;
}

/** A list whose order means nothing (the members of a group, the channels of a fader), sorted by `key` to be compared. */
export function unordered<T>(list: readonly T[] | undefined, key: (item: T) => string = String): T[] {
  return [...(list ?? [])].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
}
