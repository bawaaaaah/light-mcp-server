import assert from "node:assert/strict";
import { CheckTreeModel, completeTreeSelection, type CheckTreeNode } from "../../../web/src/check-tree.js";
import { treeKeyAction, type TreeKeyRow, type TreeTypeAhead } from "../../../web/src/tree-keys.js";

const nodes: readonly CheckTreeNode[] = [
  { key: "shows", label: "Shows", children: [
    { key: "show-a", label: "Show A", dependencies: ["venue-x", "venue-x"] },
    { key: "show-b", label: "Show B", dependencies: ["venue-x"] },
    { key: "identical", label: "Identical", disabled: true },
  ] },
  { key: "venues", label: "Venues", children: [
    { key: "venue-x", label: "Venue X", dependencies: ["definition"] },
  ] },
  { key: "definition", label: "Definition", dependencies: ["venue-x"] },
  { key: "disabled", label: "Disabled", disabled: true, children: [
    { key: "hidden", label: "Unavailable leaf" },
  ] },
  { key: "unknowns", label: "Unknowns", dependencies: ["hidden", "outside-tree"] },
  { key: "empty", label: "Empty", children: [] },
];

describe("check tree selection", () => {
  it("completes defaults through dependencies and cycles, selecting only available leaves", () => {
    const defaults = new Set(["show-a", "identical", "hidden", "obsolete", "shows"]);
    assert.deepEqual(completeTreeSelection(nodes, defaults), new Set(["show-a", "venue-x", "definition"]));
    assert.equal(defaults.size, 5);
  });

  it("cascades from mixed to all and then to none, ignoring disabled leaves and keeping other groups", () => {
    const model = new CheckTreeModel(nodes);
    const partial = model.complete(new Set(["show-a"]));
    assert.equal(model.selection(partial).states.get("shows"), "mixed");
    assert.equal(model.selection(partial).states.get("venues"), true);
    const all = model.toggle("shows", partial);
    const selection = model.selection(all);
    assert.equal(selection.states.get("shows"), true);
    assert.equal(selection.count, 4);
    for (const key of ["identical", "disabled", "hidden", "empty"]) assert.equal(selection.states.has(key), false);
    assert.deepEqual(model.toggle("shows", all), new Set(["venue-x", "definition"]));
    assert.equal(model.toggle("disabled", all), all);
  });

  it("lists all direct referrers and warns when a checked dependency is explicitly cleared", () => {
    const model = new CheckTreeModel(nodes);
    const checked = model.toggle("shows", new Set());
    const cleared = model.toggle("venues", checked);
    assert.deepEqual(cleared, new Set(["show-a", "show-b", "definition"]));
    const selection = model.selection(cleared);
    assert.deepEqual(selection.requiredBy.get("venue-x"), ["show-a", "show-b", "definition"]);
    assert.deepEqual(selection.missingDependencies, new Map([
      ["show-a", ["venue-x"]], ["show-b", ["venue-x"]], ["definition", ["venue-x"]],
    ]));
    assert.equal(model.selection(model.toggle("venue-x", cleared)).missingDependencies.size, 0);
  });

  it("distinguishes unavailable dependencies from dependencies already satisfied by the destination", () => {
    const model = new CheckTreeModel(nodes, new Set(["outside-tree", "venue-x"]));
    const checked = model.complete(new Set(["show-a", "unknowns"]));
    assert.deepEqual(checked, new Set(["show-a", "unknowns"]));
    assert.deepEqual(model.selection(checked).missingDependencies, new Map([["unknowns", ["hidden"]]]));
  });

  it("keeps a manual override when an unrelated leaf is checked", () => {
    const model = new CheckTreeModel(nodes);
    const checked = model.toggle("show-a", new Set());
    const cleared = model.toggle("venue-x", checked);
    assert.deepEqual(model.toggle("unknowns", cleared), new Set(["show-a", "definition", "unknowns"]));
  });
});

const visible: readonly TreeKeyRow[] = [
  { key: "shows", label: "Shows", firstChild: "emerald" },
  { key: "emerald", label: "Émeraude", parent: "shows" },
  { key: "echo", label: "Écho", parent: "shows", firstChild: "child" },
  { key: "venues", label: "Venues", firstChild: "venue" },
  { key: "live", label: "Live state" },
];

describe("check tree keyboard actions", () => {
  const expanded = new Set(["shows"]);
  const press = (key: string, from: string, at = 1000, previous?: TreeTypeAhead) => treeKeyAction(key, from, visible, expanded, at, previous);

  it("moves through the visible order without wrapping arrow keys", () => {
    assert.deepEqual(press("ArrowDown", "echo"), { type: "focus", key: "venues" });
    assert.deepEqual(press("ArrowUp", "venues"), { type: "focus", key: "echo" });
    assert.deepEqual(press("ArrowUp", "shows"), { type: "none" });
    assert.deepEqual(press("ArrowDown", "live"), { type: "none" });
    assert.deepEqual(press("Home", "venues"), { type: "focus", key: "shows" });
    assert.deepEqual(press("End", "shows"), { type: "focus", key: "live" });
  });

  it("expands, collapses, visits children and parents, and opens only the current siblings on *", () => {
    assert.deepEqual(press("ArrowRight", "echo"), { type: "expand", keys: ["echo"] });
    assert.deepEqual(press("ArrowRight", "shows"), { type: "focus", key: "emerald" });
    assert.deepEqual(press("ArrowLeft", "emerald"), { type: "focus", key: "shows" });
    assert.deepEqual(press("ArrowLeft", "shows"), { type: "collapse", key: "shows" });
    assert.deepEqual(press("*", "shows"), { type: "expand", keys: ["shows", "venues"] });
    assert.deepEqual(press("*", "emerald"), { type: "expand", keys: ["echo"] });
  });

  it("checks with Space, activates with Enter and preserves the browser's Tab behavior", () => {
    assert.deepEqual(press(" ", "shows"), { type: "check", key: "shows" });
    assert.deepEqual(press("Enter", "echo"), { type: "expand", keys: ["echo"] });
    assert.deepEqual(press("Enter", "live"), { type: "check", key: "live" });
    assert.equal(press("Tab", "shows"), undefined);
  });

  it("supports case and accent insensitive type-ahead, repeated letters and a timed prefix", () => {
    assert.deepEqual(press("E", "live"), { type: "search", query: { text: "e", at: 1000 }, key: "emerald" });
    assert.deepEqual(press("É", "emerald", 1100, { text: "e", at: 1000 }), { type: "search", query: { text: "e", at: 1100 }, key: "echo" });
    assert.deepEqual(press("m", "echo", 1200, { text: "e", at: 1100 }), { type: "search", query: { text: "em", at: 1200 }, key: "emerald" });
    assert.deepEqual(press("v", "emerald", 2000, { text: "em", at: 1200 }), { type: "search", query: { text: "v", at: 2000 }, key: "venues" });
  });
});
