import { expect } from "chai";
import { canvasBlocks, canvasCovering, fixtureColors, stageOrder, stripColumns, blockEdges } from "../web/src/canvas-blocks.js";

const fixtures = [
  { id: "b1", name: "B1 · barre (gauche)", color: "#22c55e" },
  { id: "b2", name: "B2 · barre" },
  { id: "par", name: "P1 · PAR" },
];

describe("look editor: the fixtures behind a canvas's cells", () => {
  it("names each run of cells after its fixture, with its marker colour", () => {
    const render = [
      ...[0, 1, 2].map((k) => ({ from: k, to: k, targets: [{ fixture: "b1", head: k }] })),
      { from: 3, to: 5, targets: [{ fixture: "b2", head: -1 }] },
      { from: 6, to: 6, targets: [{ fixture: "par", head: -1 }] },
    ];
    expect(canvasBlocks(8, render, fixtures)).to.deep.equal([
      { from: 0, to: 2, label: "B1 · barre (gauche)", fixtures: ["b1"], color: "#22c55e" },
      { from: 3, to: 5, label: "B2 · barre", fixtures: ["b2"] },
      { from: 6, to: 6, label: "P1 · PAR", fixtures: ["par"] },
      { from: 7, to: 7, label: "", fixtures: [] }, // a cell nothing drives
    ]);
  });

  it("reads a cell driving two fixtures as both, and an unknown fixture by its id", () => {
    expect(canvasBlocks(2, [{ from: 0, to: 1, targets: [{ fixture: "b2", head: 0 }, { fixture: "gone", head: 0 }] }], fixtures)).to.deep.equal([{ from: 0, to: 1, label: "B2 · barre + gone", fixtures: ["b2", "gone"] }]);
    expect(canvasBlocks(2, [], fixtures)).to.deep.equal([{ from: 0, to: 1, label: "", fixtures: [] }]); // no render: one block, unnamed
  });

  it("shows the blocks from jardin to cour, the steps keeping the canvas's order", () => {
    const blocks = canvasBlocks(7, [
      { from: 0, to: 2, targets: [{ fixture: "b1", head: -1 }] },
      { from: 3, to: 5, targets: [{ fixture: "b2", head: -1 }] },
      { from: 6, to: 6, targets: [{ fixture: "par", head: -1 }] },
    ], fixtures);
    // on stage: the PAR between the bars, b2 on the jardin side
    const { order, blocks: shown } = stageOrder(blocks, new Map([["b1", 1], ["b2", -2], ["par", 0]]));
    expect(order).to.deep.equal([3, 4, 5, 6, 0, 1, 2]);
    expect(shown.map((b) => [b.label, b.from, b.to])).to.deep.equal([["B2 · barre", 0, 2], ["P1 · PAR", 3, 3], ["B1 · barre (gauche)", 4, 6]]);
    expect(stageOrder(blocks, new Map([["par", 0]])).order).to.deep.equal([6, 0, 1, 2, 3, 4, 5]); // the unplaced after, in the canvas's order
  });

  it("turns a frame of cells into each fixture's heads, for the stage plan", () => {
    const render = [
      { from: 0, to: 0, targets: [{ fixture: "b1", head: 0 }] },
      { from: 1, to: 1, targets: [{ fixture: "b1", head: 2 }] },
      { from: 2, to: 2, targets: [{ fixture: "par", head: -1 }] },
    ];
    expect(fixtureColors(["#ff0000", "#0000ff", "#ffffff"], render)).to.deep.equal({ b1: ["#ff0000", "#000000", "#0000ff"], par: ["#ffffff"] });
    expect(fixtureColors([null, null, null], render)).to.deep.equal({}); // not driven: the stage shows the live output there
  });

  it("widens a spot beside long LED bars in a look's strip, so its colour still shows", () => {
    const bars = [0, 1].map((i) => ({ from: i * 30, to: i * 30 + 29, label: `bar ${i}`, fixtures: [`bar-${i}`] }));
    const spot = { from: 60, to: 60, label: "spot", fixtures: ["spot"] };
    const { template, width } = stripColumns([bars[0]!, spot, bars[1]!]);
    expect(template).to.equal("repeat(30, minmax(0, 1fr)) repeat(1, minmax(0, 10fr)) repeat(30, minmax(0, 1fr))");
    expect(width).to.deep.equal([30, 10, 30]); // a third of a bar
    // a canvas of spots only: one column each, as before
    expect(stripColumns([spot, { ...spot, from: 61, to: 61 }]).width).to.deep.equal([3, 3]);
  });
});

describe("look strips: which cells open or close a block", () => {
  it("one block: only its first cell opens and its last cell closes", () => {
    const edges = blockEdges(4, new Set());
    expect(edges.map((e) => e.first)).to.deep.equal([true, false, false, false]);
    expect(edges.map((e) => e.last)).to.deep.equal([false, false, false, true]);
  });
  it("several blocks: each opens on its first cell and closes on its last", () => {
    const edges = blockEdges(6, new Set([2, 4]));
    expect(edges.map((e) => e.first)).to.deep.equal([true, false, true, false, true, false]);
    expect(edges.map((e) => e.last)).to.deep.equal([false, true, false, true, false, true]);
  });
  it("a lone cell is both the first and the last of its block", () => {
    const edges = blockEdges(1, new Set());
    expect(edges.map((e) => e.first)).to.deep.equal([true]);
    expect(edges.map((e) => e.last)).to.deep.equal([true]);
  });
});

describe("look editor: the canvas that covers the ticked fixtures", () => {
  const drives = (...ids: string[]) => ({ render: ids.map((fixture, k) => ({ from: k, to: k, targets: [{ fixture, head: -1 }] })) });
  const canvases = [{ id: "first", ...drives("x") }, { id: "pair", ...drives("a", "b") }, { id: "all", ...drives("a", "b", "c") }];

  it("keeps the current canvas when it drives everything ticked, or as much as any other", () => {
    expect(canvasCovering(canvases, ["a", "b"], "all")).to.equal("all");
    expect(canvasCovering(canvases, ["a", "b"], "pair")).to.equal("pair"); // a tie: no change
  });
  it("moves to the first canvas that drives the most", () => {
    expect(canvasCovering(canvases, ["a", "b"], "first")).to.equal("pair");
    expect(canvasCovering(canvases, ["a", "c"], "first")).to.equal("all");
  });
  it("takes the canvas covering the most when none covers everything", () => {
    expect(canvasCovering(canvases, ["a", "b", "z"], "first")).to.equal("pair"); // z is driven nowhere
  });
  it("leaves the canvas alone with nothing ticked, or when no canvas drives any ticked fixture", () => {
    expect(canvasCovering(canvases, [], "first")).to.equal("first");
    expect(canvasCovering(canvases, ["z"], "first")).to.equal("first");
  });
});
