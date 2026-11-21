interface CheckTreeItem {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly badges?: readonly string[];
  readonly disabled?: boolean;
}

/** Keys are unique across the tree. Only leaves are sent to the caller as checked keys. */
export type CheckTreeNode = CheckTreeItem & (
  | { readonly children: readonly CheckTreeNode[]; readonly dependencies?: never }
  | { readonly children?: never; readonly dependencies?: readonly string[] }
);

export type CheckTreeState = boolean | "mixed";

interface CheckTreeSelection {
  readonly count: number;
  readonly states: ReadonlyMap<string, CheckTreeState>;
  readonly requiredBy: ReadonlyMap<string, readonly string[]>;
  readonly missingDependencies: ReadonlyMap<string, readonly string[]>;
}

/** The selection rules are shared by the initial setup and the controlled tree's check actions. */
export class CheckTreeModel {
  private readonly nodesByKey = new Map<string, CheckTreeNode>();
  private readonly availableLeaves = new Set<string>();

  constructor(readonly nodes: readonly CheckTreeNode[], private readonly satisfiedDependencies?: ReadonlySet<string>) {
    const index = (items: readonly CheckTreeNode[], disabled: boolean) => {
      for (const node of items) {
        this.nodesByKey.set(node.key, node);
        const unavailable = disabled || node.disabled === true;
        if (node.children) index(node.children, unavailable);
        else if (!unavailable) this.availableLeaves.add(node.key);
      }
    };
    index(nodes, false);
  }

  label(key: string): string {
    return this.nodesByKey.get(key)?.label ?? key;
  }

  /** Add the available transitive dependencies of an initial selection. */
  complete(checked: ReadonlySet<string>): ReadonlySet<string> {
    const next = new Set<string>();
    this.addDependencies(checked, next);
    return next;
  }

  selection(checked: ReadonlySet<string>): CheckTreeSelection {
    const states = new Map<string, CheckTreeState>();
    const requiredBy = new Map<string, string[]>();
    const missingDependencies = new Map<string, string[]>();
    let count = 0;
    const readState = (node: CheckTreeNode): CheckTreeState | undefined => {
      if (node.children) {
        let hasChecked = false;
        let hasUnchecked = false;
        for (const child of node.children) {
          const childState = readState(child);
          hasChecked ||= childState === true || childState === "mixed";
          hasUnchecked ||= childState === false || childState === "mixed";
        }
        if (!hasChecked && !hasUnchecked) return undefined;
        const state = hasChecked && hasUnchecked ? "mixed" : hasChecked;
        states.set(node.key, state);
        return state;
      }
      if (!this.availableLeaves.has(node.key)) return undefined;
      const isChecked = checked.has(node.key);
      states.set(node.key, isChecked);
      if (!isChecked) return false;
      count++;
      for (const dependency of new Set(node.dependencies)) {
        if (this.satisfiedDependencies?.has(dependency)) continue;
        const users = requiredBy.get(dependency) ?? [];
        users.push(node.key);
        requiredBy.set(dependency, users);
        if (!this.availableLeaves.has(dependency) || !checked.has(dependency)) {
          const missing = missingDependencies.get(node.key) ?? [];
          missing.push(dependency);
          missingDependencies.set(node.key, missing);
        }
      }
      return true;
    };
    for (const root of this.nodes) readState(root);
    return { count, states, requiredBy, missingDependencies };
  }

  /** A mixed branch selects all its available leaves. Deselecting a dependency is allowed. */
  toggle(key: string, checked: ReadonlySet<string>): ReadonlySet<string> {
    const node = this.nodesByKey.get(key);
    if (!node) return checked;
    const leaves: string[] = [];
    const collect = (item: CheckTreeNode) => {
      if (item.children) item.children.forEach(collect);
      else if (this.availableLeaves.has(item.key)) leaves.push(item.key);
    };
    collect(node);
    if (leaves.length === 0) return checked;
    const next = new Set([...checked].filter((item) => this.availableLeaves.has(item)));
    if (leaves.every((leaf) => next.has(leaf))) {
      for (const leaf of leaves) next.delete(leaf);
    } else {
      this.addDependencies(leaves, next);
    }
    return next;
  }

  private addDependencies(keys: Iterable<string>, next: Set<string>): void {
    const pending = [...keys];
    for (let index = 0; index < pending.length; index++) {
      const key = pending[index];
      if (!this.availableLeaves.has(key) || next.has(key)) continue;
      next.add(key);
      for (const dependency of this.nodesByKey.get(key)?.dependencies ?? []) {
        if (!this.satisfiedDependencies?.has(dependency)) pending.push(dependency);
      }
    }
  }
}

/** Complete the defaults once before passing them as the tree's controlled selection. */
export function completeTreeSelection(
  nodes: readonly CheckTreeNode[],
  checked: ReadonlySet<string>,
  satisfiedDependencies?: ReadonlySet<string>,
): ReadonlySet<string> {
  return new CheckTreeModel(nodes, satisfiedDependencies).complete(checked);
}
