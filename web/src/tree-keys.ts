export interface TreeKeyRow {
  readonly key: string;
  readonly label: string;
  readonly parent?: string;
  readonly firstChild?: string;
}

export interface TreeTypeAhead {
  readonly text: string;
  readonly at: number;
}

type TreeKeyAction =
  | { type: "focus"; key: string }
  | { type: "expand"; keys: readonly string[] }
  | { type: "collapse"; key: string }
  | { type: "check"; key: string }
  | { type: "search"; query: TreeTypeAhead; key?: string }
  | { type: "none" };

const searchable = (text: string) => text.normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase();

/** Resolve a key against the visible tree in depth-first order, without changing focus or selection. */
export function treeKeyAction(
  key: string, from: string, visible: readonly TreeKeyRow[], expanded: ReadonlySet<string>,
  at: number, previousQuery?: TreeTypeAhead,
): TreeKeyAction | undefined {
  const index = visible.findIndex((item) => item.key === from);
  const row = visible[index];
  if (!row) return undefined;
  const focus = (target: string | undefined): TreeKeyAction => target === undefined ? { type: "none" } : { type: "focus", key: target };
  switch (key) {
    case "ArrowDown": return focus(visible[index + 1]?.key);
    case "ArrowUp": return focus(visible[index - 1]?.key);
    case "Home": return focus(visible[0]?.key);
    case "End": return focus(visible.at(-1)?.key);
    case "ArrowRight": {
      if (row.firstChild !== undefined && !expanded.has(from)) return { type: "expand", keys: [from] };
      return focus(row.firstChild);
    }
    case "ArrowLeft": return expanded.has(from) && row.firstChild !== undefined ? { type: "collapse", key: from } : focus(row.parent);
    case "Enter": {
      if (row.firstChild === undefined) return { type: "check", key: from };
      return expanded.has(from) ? { type: "collapse", key: from } : { type: "expand", keys: [from] };
    }
    case " ": return { type: "check", key: from };
    case "*": return { type: "expand", keys: visible.filter((peer) => peer.parent === row.parent && peer.firstChild !== undefined).map((peer) => peer.key) };
    default: break;
  }
  if (!/^[\p{Letter}\p{Number}]$/u.test(key)) return undefined;
  const letter = searchable(key);
  const prefix = previousQuery && at - previousQuery.at < 600 ? previousQuery.text : "";
  const text = prefix === letter ? letter : prefix + letter;
  const query = { text, at };
  const matches = (item: TreeKeyRow) => searchable(item.label).startsWith(text);
  if (text !== letter && matches(row)) return { type: "search", query, key: from };
  for (let offset = 1; offset <= visible.length; offset++) {
    const candidate = visible[(index + offset) % visible.length];
    if (candidate && matches(candidate)) return { type: "search", query, key: candidate.key };
  }
  return { type: "search", query };
}
