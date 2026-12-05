/** Pure validation for the graph of look-to-sub-look links. One edge is one level of nesting. */
import type { SubLook } from "./model.js";

export const MAX_SUB_LOOK_DEPTH = 3;
export const MAX_SUB_LOOKS = 8;

export interface SubLookNode {
  id: string;
  subLooks?: readonly Pick<SubLook, "look">[] | undefined;
}

export type SubLookIssue =
  | { kind: "missing"; parent: string; child: string }
  | { kind: "duplicate"; parent: string; child: string }
  | { kind: "cycle"; parent: string; path: readonly string[] }
  | { kind: "depth"; parent: string; path: readonly string[] };

type Graph = ReadonlyMap<string, SubLookNode>;

/** Visit each reachable sub-look once, starting with the nearest level. */
export function* subLookDescendants<T extends SubLookNode>(graph: ReadonlyMap<string, T>, root: T): Generator<T> {
  const seen = new Set([root.id]);
  const pending = [{ node: root, depth: 0 }];
  for (const { node, depth } of pending) {
    for (const link of node.subLooks ?? []) {
      const child = graph.get(link.look);
      if (!child || seen.has(child.id)) continue;
      seen.add(child.id);
      if (depth + 1 < MAX_SUB_LOOK_DEPTH) pending.push({ node: child, depth: depth + 1 });
      yield child;
    }
  }
}

/** Traverse only up to the first excess edge. A larger cycle necessarily also exceeds that limit. */
function trace(graph: Graph, root: SubLookNode, relevant: (parent: string, child: string) => boolean): SubLookIssue | undefined {
  const path = [root.id];
  const visit = (node: SubLookNode, changed: boolean): SubLookIssue | undefined => {
    for (const link of node.subLooks ?? []) {
      const child = graph.get(link.look);
      if (!child) continue;
      const throughChange = changed || relevant(node.id, child.id);
      const cycle = path.includes(child.id);
      const tooDeep = path.length > MAX_SUB_LOOK_DEPTH;
      if (cycle || tooDeep) {
        if (throughChange) return { kind: cycle ? "cycle" : "depth", parent: root.id, path: path.concat(child.id) };
        continue;
      }
      path.push(child.id);
      const issue = visit(child, throughChange);
      path.pop();
      if (issue) return issue;
    }
    return undefined;
  };
  return visit(root, false);
}

function* linkIssues(graph: Graph, parent: SubLookNode): Generator<SubLookIssue> {
  const seen = new Set<string>();
  for (const { look: child } of parent.subLooks ?? []) {
    if (seen.has(child)) yield { kind: "duplicate", parent: parent.id, child };
    else if (!graph.has(child)) yield { kind: "missing", parent: parent.id, child };
    seen.add(child);
  }
}

/** The exact dangling edges in a graph, for taking back a proposal without creating new ones. */
export function missingSubLookLinks(graph: Graph): Map<string, Set<string>> {
  const missing = new Map<string, Set<string>>();
  for (const look of graph.values()) {
    const children = new Set<string>();
    for (const issue of linkIssues(graph, look)) if (issue.kind === "missing") children.add(issue.child);
    if (children.size) missing.set(look.id, children);
  }
  return missing;
}

/** Lists bad links in stored or imported data, including dangling references left by a forced delete. */
export function* subLookGraphIssues(graph: Graph): Generator<SubLookIssue> {
  for (const look of graph.values()) {
    yield* linkIssues(graph, look);
    const issue = trace(graph, look, () => true);
    if (issue) yield issue;
  }
}

/** A write may keep dangling links already present, or restore recorded ones. Check new edges from every root. */
export function subLookWriteIssue(current: Graph, look: SubLookNode, restoreMissing?: ReadonlySet<string>): SubLookIssue | undefined {
  const graph = new Map(current);
  graph.set(look.id, look);
  const former = new Set(current.get(look.id)?.subLooks?.map((link) => link.look));
  for (const issue of linkIssues(graph, look)) {
    if (issue.kind === "duplicate" || (issue.kind === "missing" && !former.has(issue.child) && !restoreMissing?.has(issue.child))) return issue;
  }
  const added = new Set(look.subLooks?.filter((link) => !former.has(link.look)).map((link) => link.look));
  // Restoring a look can also reconnect edges whose targets were missing after a forced delete.
  const reconnecting = !current.has(look.id);
  if (!added.size && !reconnecting) return undefined;
  const relevant = (parent: string, child: string) => (parent === look.id && added.has(child)) || (reconnecting && child === look.id);
  for (const root of graph.values()) {
    const issue = trace(graph, root, relevant);
    if (issue) return issue;
  }
  return undefined;
}

export interface ExclusiveLookGroup {
  id: string;
  name: string;
  exclusive?: boolean;
  members: { looks: readonly string[] };
}

export type SubLookExclusiveIssue = { kind: "exclusive"; parent: string; child: string; group: string; groupName: string };

export function* subLookExclusiveIssues(graph: Graph, groups: readonly ExclusiveLookGroup[]): Generator<SubLookExclusiveIssue> {
  for (const group of groups) {
    if (!group.exclusive || group.members.looks.length < 2) continue;
    const members = new Set(group.members.looks);
    for (const parent of members) {
      const look = graph.get(parent);
      if (!look?.subLooks?.length) continue;
      for (const child of subLookDescendants(graph, look)) {
        if (members.has(child.id)) yield { kind: "exclusive", parent, child: child.id, group: group.id, groupName: group.name };
      }
    }
  }
}

function introducedExclusiveIssue(before: Iterable<SubLookExclusiveIssue>, after: Iterable<SubLookExclusiveIssue>): SubLookExclusiveIssue | undefined {
  const key = ({ group, parent, child }: SubLookExclusiveIssue) => JSON.stringify([group, parent, child]);
  const existing = new Set(Array.from(before, key));
  for (const issue of after) if (!existing.has(key(issue))) return issue;
  return undefined;
}

export function subLookExclusiveWriteIssue(graph: Graph, groups: readonly ExclusiveLookGroup[], look: SubLookNode): SubLookExclusiveIssue | undefined {
  const candidate = new Map(graph);
  candidate.set(look.id, look);
  return introducedExclusiveIssue(subLookExclusiveIssues(graph, groups), subLookExclusiveIssues(candidate, groups));
}

export function subLookExclusiveGroupIssue(graph: Graph, group: ExclusiveLookGroup, previous?: ExclusiveLookGroup): SubLookExclusiveIssue | undefined {
  return introducedExclusiveIssue(previous ? subLookExclusiveIssues(graph, [previous]) : [], subLookExclusiveIssues(graph, [group]));
}
