import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { CheckTreeModel, type CheckTreeNode } from "../check-tree";
import { treeKeyAction, type TreeKeyRow, type TreeTypeAhead } from "../tree-keys";
import "./CheckTree.css";

export interface CheckTreeMessages {
  selectionCount: (count: number) => string;
  requiredBy: (labels: readonly string[]) => string;
  missingDependencies: (labels: readonly string[]) => string;
}

interface CheckTreeProps {
  label: string;
  nodes: readonly CheckTreeNode[];
  checked: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
  messages: CheckTreeMessages;
  defaultExpanded?: ReadonlySet<string>;
  /** Keys already present on the destination, including identical rows excluded from import. */
  satisfiedDependencies?: ReadonlySet<string>;
  emptyMessage?: string;
}

export function CheckTree({ label, nodes, checked, onChange, messages, defaultExpanded, satisfiedDependencies, emptyMessage }: CheckTreeProps): ReactElement {
  const id = useId();
  const model = useMemo(() => new CheckTreeModel(nodes, satisfiedDependencies), [nodes, satisfiedDependencies]);
  const selection = useMemo(() => model.selection(checked), [model, checked]);
  const [expanded, setExpanded] = useState(() => new Set(defaultExpanded));
  const [activeKey, setActiveKey] = useState<string>();
  const elements = useRef(new Map<string, HTMLLIElement>());
  const typeAhead = useRef<TreeTypeAhead | undefined>(undefined);
  const visible = useMemo(() => {
    const rows: TreeKeyRow[] = [];
    const visit = (items: readonly CheckTreeNode[], parent?: string) => {
      for (const node of items) {
        rows.push({ key: node.key, label: node.label, parent, firstChild: node.children?.[0]?.key });
        if (node.children && expanded.has(node.key)) visit(node.children, node.key);
      }
    };
    visit(nodes);
    return rows;
  }, [nodes, expanded]);
  const tabStop = visible.find((row) => row.key === activeKey)?.key
    ?? visible.find((row) => selection.states.get(row.key) === true)?.key
    ?? visible[0]?.key;

  const focus = (key: string) => {
    const item = elements.current.get(key);
    item?.focus({ preventScroll: true });
    item?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const expand = (keys: readonly string[]) => setExpanded((current) => new Set([...current, ...keys]));
  const collapse = (key: string) => setExpanded((current) => {
    const next = new Set(current);
    next.delete(key);
    return next;
  });
  const check = (key: string) => {
    if (selection.states.has(key)) onChange(model.toggle(key, checked));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || tabStop === undefined) return;
    const action = treeKeyAction(event.key, tabStop, visible, expanded, event.timeStamp, typeAhead.current);
    typeAhead.current = action?.type === "search" ? action.query : undefined;
    if (!action) return;
    event.preventDefault();
    switch (action.type) {
      case "focus": focus(action.key); break;
      case "expand": expand(action.keys); break;
      case "collapse": collapse(action.key); break;
      case "check": check(action.key); break;
      case "search": if (action.key !== undefined) focus(action.key); break;
      case "none": break;
    }
  };

  const warnings = new Map([...selection.missingDependencies].map(([key, deps], index) => [
    key, { id: `${id}-warning-${index}`, text: messages.missingDependencies(deps.map((dep) => model.label(dep))) },
  ]));
  const renderItems = (items: readonly CheckTreeNode[], level: number, prefix: string): ReactElement[] => items.map((node, index) => {
    const { key, children } = node;
    const itemId = `${prefix}-${index}`;
    const state = selection.states.get(key);
    const branch = (children?.length ?? 0) > 0;
    const open = branch && expanded.has(key);
    const requiredBy = selection.requiredBy.get(key);
    const describedBy = [
      node.description && `${itemId}-description`,
      node.badges?.length && `${itemId}-badges`,
      requiredBy && `${itemId}-required`,
      warnings.get(key)?.id,
    ].filter(Boolean).join(" ");
    const activate = () => {
      elements.current.get(key)?.focus({ preventScroll: true });
      check(key);
    };
    return (
      <li
        key={key}
        ref={(el) => {
          if (el) elements.current.set(key, el);
          else elements.current.delete(key);
        }}
        role="treeitem"
        aria-labelledby={`${itemId}-label`}
        aria-describedby={describedBy || undefined}
        aria-checked={state}
        aria-disabled={state === undefined || undefined}
        aria-expanded={branch ? open : undefined}
        aria-level={level}
        aria-posinset={index + 1}
        aria-setsize={items.length}
        tabIndex={key === tabStop ? 0 : -1}
        onFocus={(event) => {
          if (event.target === event.currentTarget) setActiveKey(key);
        }}
        onClick={(event) => {
          // Assistive technology can dispatch a click directly on the treeitem.
          if (event.target === event.currentTarget) activate();
        }}
      >
        <div className="check-tree-row" onClick={activate}>
          <span className="check-tree-disclosure" data-branch={branch} aria-hidden="true" onClick={branch ? (event) => {
            event.stopPropagation();
            elements.current.get(key)?.focus({ preventScroll: true });
            if (open) collapse(key);
            else expand([key]);
          } : undefined} />
          <span className="check-tree-box" aria-hidden="true" />
          <span className="check-tree-text">
            <span id={`${itemId}-label`} className="check-tree-label">{node.label}</span>
            {node.description && <span id={`${itemId}-description`} className="check-tree-description">{node.description}</span>}
            {node.badges && node.badges.length > 0 && (
              <span id={`${itemId}-badges`} className="check-tree-badges">
                {node.badges.map((badge) => <span key={badge} className="badge check-tree-badge">{badge}</span>)}
              </span>
            )}
            {requiredBy && <span id={`${itemId}-required`} className="badge check-tree-badge">{messages.requiredBy(requiredBy.map((source) => model.label(source)))}</span>}
          </span>
        </div>
        {open && children && <ul role="group">{renderItems(children, level + 1, itemId)}</ul>}
      </li>
    );
  });

  return (
    <div className="check-tree">
      {nodes.length > 0 ? (
        <ul role="tree" aria-label={label} aria-multiselectable="true" onKeyDown={onKeyDown}>
          {renderItems(nodes, 1, id)}
        </ul>
      ) : emptyMessage && <p className="hint">{emptyMessage}</p>}
      <div role="status" aria-live="polite" aria-atomic="true" className="check-tree-status">
        <p>{messages.selectionCount(selection.count)}</p>
        {warnings.size > 0 && (
          <ul className="check-tree-warnings">
            {[...warnings].map(([key, warning]) => (
              <li key={key}><strong>{model.label(key)}</strong> <span id={warning.id}>{warning.text}</span></li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
