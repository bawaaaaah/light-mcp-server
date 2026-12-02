/**
 * Whether an editor's draft is still the version it opened with (docs/specs/ui-dashboards.md, « Éditeurs »): closing
 * an untouched draft asks nothing. Pure, tested without a browser; the hook is hooks/useDraftGuard.ts.
 */

/**
 * The same JSON value: object keys in any order, a key set to `undefined` the same as a missing one (a field emptied
 * then filled again comes back at the end of its object, and `{ palette: undefined }` saves as no palette). Arrays
 * keep their order: a list reordered is a change.
 */
export function sameDraft(a: unknown, b: unknown): boolean {
  if (a === b) return true;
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
