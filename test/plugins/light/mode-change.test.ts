import { expect } from "chai";
import { freeAddress, planFixtureReferences, planReferences, remapByName, type ModeLayout } from "../../../src/plugins/light/venue/mode-change.js";

const layout = (channels: string[], heads: [number, number[]][] = [[-1, []]]): ModeLayout => ({ channels, heads: new Map(heads) });

/** A fixture's DMX mode changed (T6, A): its channels and heads carried over by name. */
describe("mode change plan (venue/mode-change.ts)", () => {
  const six = layout(["Dimmer", "Red", "Green", "Blue", "Program", "Speed"]);
  const eight = layout(["Strobe", "Dimmer", "Red", "Green", "Blue", "White", "Program", "Speed"]);
  const pixel = layout(["Dimmer", "Red 1", "Green 1", "Blue 1", "Red 2", "Green 2", "Blue 2", "Macro", "Macro"], [
    [0, [1, 2, 3]],
    [1, [4, 5, 6]],
  ]);
  const reversed = layout(["Dimmer", "Red 2", "Green 2", "Blue 2", "Red 1", "Green 1", "Blue 1", "Macro"], [
    [0, [1, 2, 3]],
    [1, [4, 5, 6]],
  ]);

  it("carries a channel by its name: unchanged, moved, lost when absent, past the old mode, or repeated", () => {
    const r = remapByName(six, eight);
    expect(r.channel(0)).to.deep.equal({ kind: "moved", offset: 0, to: 1, name: "Dimmer" });
    expect(r.channel(5)).to.deep.equal({ kind: "moved", offset: 5, to: 7, name: "Speed" });
    expect(remapByName(eight, eight).channel(3)).to.deep.equal({ kind: "same", offset: 3, name: "Green" });
    expect(remapByName(eight, six).channel(0)).to.deep.equal({ kind: "lost", offset: 0, name: "Strobe", why: "absent" });
    expect(r.channel(9)).to.deep.equal({ kind: "lost", offset: 9, why: "beyond" });
    // repeated in the new mode, or in the old one: ambiguous, lost
    expect(remapByName(reversed, pixel).channel(7)).to.deep.equal({ kind: "lost", offset: 7, name: "Macro", why: "ambiguous" });
    expect(remapByName(pixel, reversed).channel(8)).to.deep.equal({ kind: "lost", offset: 8, name: "Macro", why: "ambiguous" });
  });

  it("knows a head by its channels' names: reordered heads follow, the whole fixture stays whole, an unmatched head is lost", () => {
    const r = remapByName(pixel, reversed);
    expect(r.head(0)).to.deep.equal({ kind: "moved", head: 0, to: 1 });
    expect(r.head(1)).to.deep.equal({ kind: "moved", head: 1, to: 0 });
    expect(r.head(-1)).to.deep.equal({ kind: "same", head: -1, to: -1 });
    expect(remapByName(pixel, six).head(0)).to.deep.equal({ kind: "lost", head: 0 });
    // a single head becomes the whole fixture when the new mode has no distinct heads
    const single = layout(["Dimmer", "Red 1", "Green 1", "Blue 1"], [[0, [1, 2, 3]]]);
    expect(remapByName(single, six).head(0)).to.deep.equal({ kind: "moved", head: 0, to: -1 });
  });

  it("rewrites the looks' raw channels (a lost column goes with its channel), the faders and the canvases; lists the rest untouched", () => {
    const looks = [
      { id: "smoke", name: "Fumée", channels: { targets: [{ fixture: "par", offset: 4 }, { fixture: "other", offset: 0 }, { fixture: "par", offset: 0 }], steps: [[10, 20, 30], [11, 21, 31]] } },
      { id: "plain", name: "Sans canal" },
      { id: "elsewhere", name: "Ailleurs", channels: { targets: [{ fixture: "other", offset: 2 }], steps: [[5]] } },
    ];
    const faders = [
      { id: "prog", name: "Programme", channels: [{ fixture: "par", offset: 4 }] },
      { id: "mixed", name: "Mixte", channels: [{ fixture: "par", offset: 5 }, { fixture: "other", offset: 1 }] },
    ];
    const plan = planReferences("par", remapByName(six, pixel), { looks, faders, canvases: [] });
    // Program and Speed are not in Pixel: lost; Dimmer stays at 0
    expect(plan.looks).to.deep.equal([{ id: "smoke", name: "Fumée", channels: { targets: [{ fixture: "other", offset: 0 }, { fixture: "par", offset: 0 }], steps: [[20, 30], [21, 31]] } }]);
    expect(plan.faders).to.deep.equal([{ id: "mixed", name: "Mixte", channels: [{ fixture: "other", offset: 1 }] }]);
    expect(plan.emptied.map((f) => f.id)).to.deep.equal(["prog"]);
    expect(plan.carried.filter((c) => c.fate === "lost").map((c) => `${c.kind}:${c.id}:${c.channel}`)).to.deep.equal(["look:smoke:Program", "fader:prog:Program", "fader:mixed:Speed"]);
    // six → eight: everything moves, nothing lost; a look whose only raw channel goes keeps no channels at all
    const moved = planReferences("par", remapByName(six, eight), { looks, faders, canvases: [] });
    expect(moved.looks[0]!.channels!.targets).to.deep.equal([{ fixture: "par", offset: 6 }, { fixture: "other", offset: 0 }, { fixture: "par", offset: 1 }]);
    expect(moved.faders.map((f) => f.channels[0]!.offset)).to.deep.equal([6, 7]);
    expect(moved.carried.every((c) => c.fate === "moved")).to.equal(true);
    const gone = planReferences("par", remapByName(six, pixel), { looks: [{ id: "only", name: "Seul", channels: { targets: [{ fixture: "par", offset: 5 }], steps: [[1]] } }], faders: [], canvases: [] });
    expect(gone.looks).to.deep.equal([{ id: "only", name: "Seul" }]);
  });

  it("takes a lost canvas target out of its cells, counts the cells left dark, and renumbers moved heads", () => {
    const canvas = {
      id: "row",
      name: "Rang",
      cells: 3,
      render: [
        { from: 0, to: 0, targets: [{ fixture: "par", head: 0 }] },
        { from: 1, to: 1, targets: [{ fixture: "par", head: 1 }, { fixture: "other", head: -1 }] },
        { from: 2, to: 2, targets: [{ fixture: "other", head: -1 }] },
      ],
    };
    const swapped = planReferences("par", remapByName(pixel, reversed), { looks: [], faders: [], canvases: [canvas] });
    expect(swapped.canvases[0]!.render.map((r) => r.targets)).to.deep.equal([[{ fixture: "par", head: 1 }], [{ fixture: "par", head: 0 }, { fixture: "other", head: -1 }], [{ fixture: "other", head: -1 }]]);
    expect(swapped.cellsWithoutRender).to.deep.equal([]);
    const lost = planReferences("par", remapByName(pixel, six), { looks: [], faders: [], canvases: [canvas] });
    expect(lost.canvases[0]!.render).to.deep.equal([
      { from: 1, to: 1, targets: [{ fixture: "other", head: -1 }] },
      { from: 2, to: 2, targets: [{ fixture: "other", head: -1 }] },
    ]);
    expect(lost.cellsWithoutRender).to.deep.equal([{ canvas: "row", name: "Rang", cells: [0] }]);
    expect(lost.carried.filter((c) => c.kind === "canvas").map((c) => c.fate)).to.deep.equal(["lost", "lost"]);
  });

  it("composes both fixtures in every shared step, fader and canvas cell, in either order", () => {
    const left = remapByName(
      layout(["Red", "Blue", "Gobo"], [[0, [0]], [1, [2]]]),
      layout(["Blue", "Red"], [[0, [0]], [1, [1]]]),
    );
    const right = remapByName(
      layout(["Green", "Program", "Dimmer"], [[0, [1]], [1, [0]]]),
      layout(["Dimmer", "Green"], [[0, [1]], [1, [0]]]),
    );
    const channel = (fixture: string, offset: number) => ({ fixture, offset });
    const head = (fixture: string, index: number) => ({ fixture, head: index });
    const raw = [channel("left", 2), channel("right", 0), channel("other", 6), channel("left", 0), channel("right", 1)];
    const look = { id: "steps", name: "Steps", timing: { bpm: 127 }, channels: { targets: raw, steps: [[11, 12, 13, 14, 15], [21, 22, 23, 24, 25]] } };
    const fader = { id: "master", name: "Master", limit: 0.6, channels: raw };
    const emptied = { id: "wheel", name: "Wheel", limit: 1, channels: [channel("left", 2), channel("right", 1)] };
    const alreadyDark = { from: 4, to: 4, targets: [] };
    const unrelated = { from: 5, to: 8, targets: [head("other", -1)] };
    const canvas = {
      id: "strip", name: "Strip", cells: 6, topology: "line",
      render: [
        { from: 0, to: 1, targets: [head("left", 1), head("right", 0)] },
        { from: 1, to: 2, targets: [head("right", 1), head("left", 0)] },
        { from: 2, to: 3, targets: [head("right", 0), head("left", 1)] },
        alreadyDark, unrelated,
      ],
    };
    const parts = { looks: [look], faders: [fader, emptied], canvases: [canvas] };
    const before = structuredClone(parts);
    const plan = planFixtureReferences(new Map([["left", left], ["right", right]]), parts);
    expect(planFixtureReferences(new Map([["right", right], ["left", left]]), parts)).to.deep.equal(plan);
    expect(parts).to.deep.equal(before);
    const kept = [channel("right", 1), channel("other", 6), channel("left", 1)];
    const { carried, ...rewrites } = plan;
    expect(rewrites).to.deep.equal({
      looks: [{ ...look, channels: { targets: kept, steps: [[12, 13, 14], [22, 23, 24]] } }],
      faders: [{ ...fader, channels: kept }],
      emptied: [emptied],
      canvases: [{ ...canvas, render: [{ from: 1, to: 2, targets: [head("right", 0), head("left", 1)] }, alreadyDark, unrelated] }],
      cellsWithoutRender: [{ canvas: "strip", name: "Strip", cells: [0, 3] }],
    });
    // The same numeric head on different fixtures means different things. Each is reported
    // once per canvas, including when more than one range targets it.
    expect(carried.map((c) => [c.kind, c.id, c.fixture, c.from, c.to, c.channel, c.fate, c.why])).to.deep.equal([
      ["look", "steps", "left", 2, undefined, "Gobo", "lost", "absent"],
      ["look", "steps", "right", 0, 1, "Green", "moved", undefined],
      ["look", "steps", "left", 0, 1, "Red", "moved", undefined],
      ["look", "steps", "right", 1, undefined, "Program", "lost", "absent"],
      ["fader", "master", "left", 2, undefined, "Gobo", "lost", "absent"],
      ["fader", "master", "right", 0, 1, "Green", "moved", undefined],
      ["fader", "master", "left", 0, 1, "Red", "moved", undefined],
      ["fader", "master", "right", 1, undefined, "Program", "lost", "absent"],
      ["fader", "wheel", "left", 2, undefined, "Gobo", "lost", "absent"],
      ["fader", "wheel", "right", 1, undefined, "Program", "lost", "absent"],
      ["canvas", "strip", "left", 1, undefined, undefined, "lost", undefined],
      ["canvas", "strip", "right", 0, undefined, undefined, "lost", undefined],
      ["canvas", "strip", "right", 1, 0, undefined, "moved", undefined],
      ["canvas", "strip", "left", 0, 1, undefined, "moved", undefined],
    ]);
  });

  it("omits writes for unchanged references and keeps the T6 single-fixture report shape", () => {
    const look = { id: "level", name: "Level", channels: { targets: [{ fixture: "patch", offset: 0 }], steps: [[125]] } };
    const parts = { looks: [look], faders: [], canvases: [] };
    const unchanged = remapByName(six, six);
    const row = { kind: "look", id: "level", name: "Level", from: 0, to: 0, channel: "Dimmer", fate: "same" };
    const nothing = { looks: [], faders: [], canvases: [], emptied: [], cellsWithoutRender: [] };
    expect(planFixtureReferences(new Map(), parts)).to.deep.equal({ ...nothing, carried: [] });
    expect(planFixtureReferences(new Map([["patch", unchanged]]), parts)).to.deep.equal({ ...nothing, carried: [{ ...row, fixture: "patch" }] });
    expect(planReferences("patch", unchanged, parts)).to.deep.equal({ ...nothing, carried: [row] });
  });

  it("represents a rewritten look without its final raw channel even when its input requires channels", () => {
    const removed = {
      id: "single", name: "Single", priority: 4,
      channels: { source: "manual", targets: [{ fixture: "patch", offset: 4 }], steps: [[170]] },
    };
    const mixed = {
      ...removed, id: "mixed",
      channels: { ...removed.channels, targets: removed.channels.targets.concat({ fixture: "other", offset: 0 }), steps: [[170, 32]] },
    };
    const plan = planFixtureReferences(new Map([["patch", remapByName(six, pixel)]]), { looks: [removed, mixed], faders: [], canvases: [] });
    const [empty, kept] = plan.looks;
    // @ts-expect-error A required input channel block is optional on a rewritten look.
    const required: typeof removed.channels = empty.channels;
    expect(required).to.equal(undefined);
    const priority: number = empty.priority;
    const source: string | undefined = kept.channels?.source;
    expect(priority).to.equal(4);
    expect(source).to.equal("manual");
    expect(empty).not.to.have.property("channels");
    expect(kept.channels?.steps).to.deep.equal([[32]]);
  });

  it("widens rewritten tuples, offsets, heads and DMX values while retaining typed metadata", () => {
    type Channel = { fixture: "patch"; offset: 1 | 2; label: string };
    type Head = { fixture: "patch"; head: 0 | 1; label: string };
    const targets: [Channel & { role: "old" }, Channel & { role: "kept"; wheel: number }] = [
      { fixture: "patch", offset: 1, label: "old", role: "old" },
      { fixture: "patch", offset: 2, label: "keep", role: "kept", wheel: 3 },
    ];
    const steps: [[77], [77, 77]] = [[77], [77, 77]];
    const heads: [Head, Head] = [
      { fixture: "patch", head: 0, label: "old" }, { fixture: "patch", head: 1, label: "keep" },
    ];
    const range = { from: 0, to: 0, targets: heads, label: "range" };
    const render: [typeof range, typeof range] = [range, { ...range, targets: [heads[0], heads[0]] }];
    const parts = {
      looks: [{ id: "look", name: "Look", label: "look", channels: { targets, steps, label: "block" } }],
      faders: [{ id: "fader", name: "Fader", channels: targets, label: "fader" }],
      canvases: [{ id: "canvas", name: "Canvas", cells: 1, render, label: "canvas" }],
    };
    const remap = remapByName(layout(["Dimmer", "Old", "Keep"], [[0, [1]], [1, [2]]]), layout(["Keep"], [[2, [0]]]));
    const plan = planFixtureReferences(new Map([["patch", remap]]), parts);
    const channelBlock = plan.looks[0].channels!;
    const fader = plan.faders[0];
    const canvas = plan.canvases[0];
    // @ts-expect-error Losing a target invalidates the original look target tuple length.
    const targetCount: 2 = channelBlock.targets.length;
    // @ts-expect-error The number of step rows is no longer a tuple contract.
    const stepCount: 2 = channelBlock.steps.length;
    // @ts-expect-error The surviving columns can give a step a different length.
    const columnCount: 2 = channelBlock.steps[1].length;
    // @ts-expect-error A missing step value may become zero.
    const level: 77 = channelBlock.steps[0][0];
    // @ts-expect-error The translated offset need not be an offset found in the input.
    const offset: 1 | 2 = channelBlock.targets[0].offset;
    // @ts-expect-error A partly lost fader no longer has two channels.
    const faderCount: 2 = fader.channels.length;
    // @ts-expect-error A fader offset is translated as well.
    const faderOffset: 1 | 2 = fader.channels[0].offset;
    // @ts-expect-error A range that lost all of its heads is removed.
    const rangeCount: 2 = canvas.render.length;
    // @ts-expect-error A surviving canvas range can have fewer targets.
    const headCount: 2 = canvas.render[0].targets.length;
    // @ts-expect-error The translated head need not be an index found in the input.
    const headIndex: 0 | 1 = canvas.render[0].targets[0].head;
    expect([targetCount, stepCount, columnCount, level, offset, faderCount, faderOffset, rangeCount, headCount, headIndex])
      .to.deep.equal([1, 2, 1, 0, 0, 1, 0, 1, 1, 2]);
    const labels: string[] = [
      plan.looks[0].label, channelBlock.label, channelBlock.targets[0].label, fader.label,
      fader.channels[0].label, canvas.label, canvas.render[0].label, canvas.render[0].targets[0].label,
    ];
    expect(labels).to.deep.equal(["look", "block", "keep", "fader", "keep", "canvas", "range", "keep"]);
    const remaining = channelBlock.targets[0];
    const wheel: number | undefined = remaining.role === "kept" ? remaining.wheel : undefined;
    expect(wheel).to.equal(3);
  });

  it("keeps the historical T6 coverage report separate from newly dark cells in a batch", () => {
    const empty = { from: 0, to: 0, targets: [] };
    const lost = { from: 1, to: 1, targets: [{ fixture: "patch", head: 1 }] };
    const canvas = { id: "line", name: "Line", cells: 2, render: [empty, lost] };
    const parts = { looks: [], faders: [], canvases: [canvas] };
    const remap = remapByName(pixel, six);
    const legacy = planReferences("patch", remap, parts);
    expect(legacy.canvases[0].render).to.deep.equal([]);
    expect(legacy.cellsWithoutRender).to.deep.equal([{ canvas: "line", name: "Line", cells: [0, 1] }]);
    const batch = planFixtureReferences(new Map([["patch", remap]]), parts);
    expect(batch.canvases[0].render).to.deep.equal([empty]);
    expect(batch.cellsWithoutRender).to.deep.equal([{ canvas: "line", name: "Line", cells: [1] }]);
  });

  it("finds the first address where a footprint fits, leaving the fixture itself out", () => {
    const ranges = [
      { id: "a", universe: 1, address: 1, channels: 6 },
      { id: "par", universe: 1, address: 7, channels: 6 },
      { id: "b", universe: 1, address: 15, channels: 4 },
      { id: "c", universe: 2, address: 1, channels: 512 },
    ];
    expect(freeAddress(ranges, 1, 8, "par")).to.equal(7);
    expect(freeAddress(ranges, 1, 9, "par")).to.equal(19);
    expect(freeAddress(ranges, 2, 1, "par")).to.equal(undefined);
  });
});
