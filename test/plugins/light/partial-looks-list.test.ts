import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/** test/fixtures/gobo-spot.qxf at 1: gobo wheel 5, prism 6, dimmer 7; Bar 4 at 40. */
const GOBO = 5;
const PRISM = 6;
const DIM = 7;

type Row = { id: string; partialKind?: string; lights?: boolean; lit?: boolean };

async function plugin() {
  const dataRoot = join(mkdtempSync(join(tmpdir(), "light-partial-cmd-")), "data");
  mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
  copyFileSync(new URL("../../fixtures/gobo-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "gobo-spot.qxf"));
  copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
  const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
  const p = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
  const run = (name: string, args: unknown = {}) => p.commands.invoke(name, args, systemContext());
  await run("venue.fixture.put", { fixture: { id: "spot", name: "Lyre", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 1 } });
  await run("venue.fixture.put", { fixture: { id: "bar", name: "Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 40 } });
  await run("venue.canvas.put", { canvas: { id: "all", name: "all", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] } });
  await run("venue.canvas.put", { canvas: { id: "barre", name: "barre", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "bar", head: -1 }] }] } });
  return run;
}

describe("partial looks: the badge and the « lights » flag of look.list", () => {
  it("names a gobo, a dimmer, a move and a mix, and says whether the look lights", async () => {
    const run = await plugin();
    const put = (id: string, extra: object) => run("look.put", { look: { id, name: id, canvas: "all", technique: { kind: "aucune" }, ...extra } });
    await put("gobo", { channels: { targets: [{ fixture: "spot", offset: GOBO }, { fixture: "spot", offset: PRISM }], steps: [[0, 0]] } });
    await put("dim", { channels: { targets: [{ fixture: "spot", offset: DIM }], steps: [[153]] } });
    await put("move", { move: { shape: "fixe" } });
    await put("mix", { move: { shape: "fixe" }, channels: { targets: [{ fixture: "spot", offset: GOBO }], steps: [[20]] } });
    await put("empty", {});
    await run("look.put", { look: { id: "red", name: "red", canvas: "all", technique: { kind: "plat", color: "#ff0000" }, channels: { targets: [{ fixture: "spot", offset: GOBO }], steps: [[20]] } } });
    const list = (await run("look.list")) as Row[];
    const of = (id: string) => list.find((l) => l.id === id)!;
    expect([of("gobo").partialKind, of("gobo").lights]).to.deep.equal(["gobo", false]);
    expect([of("dim").partialKind, of("dim").lights]).to.deep.equal(["dimmer", true]);
    expect([of("move").partialKind, of("move").lights]).to.deep.equal(["move", false]);
    expect([of("mix").partialKind, of("mix").lights]).to.deep.equal(["partial", false]);
    expect(of("empty").partialKind).to.equal(undefined); // writes nothing: not a partial look
    expect(of("red").partialKind).to.equal(undefined); // paints: a colour look
  });

  it("a colour channel written alone lights and is a mix, not a gobo", async () => {
    const run = await plugin();
    const [, bar] = (await run("venue.fixture.channels")) as { channels: { offset: number; color?: string }[] }[];
    const red = bar!.channels.find((c) => c.color === "red")!.offset;
    await run("look.put", { look: { id: "r", name: "r", canvas: "barre", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "bar", offset: red }], steps: [[255]] } } });
    const [r] = (await run("look.list")) as Row[];
    expect([r!.partialKind, r!.lights]).to.deep.equal(["partial", true]);
  });

  it("group.list names the fixtures of a group, sub-groups included, for the editor's choice of lyres", async () => {
    const run = await plugin();
    await run("group.put", { group: { id: "lyres", name: "Lyres", members: { fixtures: ["spot"] } } });
    await run("group.put", { group: { id: "tout", name: "Tout", members: { fixtures: ["bar"], groups: ["lyres"] } } });
    const groups = (await run("group.list")) as { id: string; fixtureIds: string[] }[];
    expect(groups.find((g) => g.id === "lyres")!.fixtureIds).to.deep.equal(["spot"]);
    expect(groups.find((g) => g.id === "tout")!.fixtureIds.sort()).to.deep.equal(["bar", "spot"]);
  });

  it("`lit` says whether something lights the fixtures of a partial look: another look that paints them or writes their dimmer", async () => {
    const run = await plugin();
    const put = (id: string, canvas: string, extra: object) => run("look.put", { look: { id, name: id, canvas, technique: { kind: "aucune" }, ...extra } });
    await put("gobo", "all", { channels: { targets: [{ fixture: "spot", offset: GOBO }], steps: [[20]] } });
    await put("move", "all", { move: { shape: "fixe" } });
    await put("dim", "all", { channels: { targets: [{ fixture: "spot", offset: DIM }], steps: [[153]] } });
    await put("other-gobo", "all", { channels: { targets: [{ fixture: "spot", offset: PRISM }], steps: [[0]] } });
    await run("look.put", { look: { id: "red", name: "red", canvas: "all", technique: { kind: "plat", color: "#ff0000" } } });
    await run("look.put", { look: { id: "bar-red", name: "bar-red", canvas: "barre", technique: { kind: "plat", color: "#ff0000" } } });
    const lit = async (id: string) => ((await run("look.list")) as Row[]).find((l) => l.id === id)!.lit;
    // alone, nothing lights the lyre: the gobo and the move are dark, the dimmer look lights by itself
    expect([await lit("gobo"), await lit("move"), await lit("dim")]).to.deep.equal([false, false, true]);
    // another gobo look is no light, and neither is a colour look on a canvas without the lyre
    await run("look.go", { id: "other-gobo" });
    await run("look.go", { id: "bar-red" });
    expect([await lit("gobo"), await lit("move")]).to.deep.equal([false, false]);
    // a colour look that paints the lyre lights it; stopped, the mark comes back
    await run("look.go", { id: "red" });
    expect([await lit("gobo"), await lit("move")]).to.deep.equal([true, true]);
    await run("look.stop", { id: "red" });
    expect(await lit("gobo")).to.equal(false);
    // a dimmer look playing lights it too
    await run("look.go", { id: "dim" });
    expect([await lit("gobo"), await lit("move")]).to.deep.equal([true, true]);
  });

  it("`writes` names what a partial look writes: the fixtures that have each channel, two named and the rest counted", async () => {
    const run = await plugin();
    await run("venue.fixture.put", { fixture: { id: "spot2", name: "Lyre 2", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 20 } });
    await run("venue.fixture.put", { fixture: { id: "spot3", name: "Lyre 3", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 60 } });
    const put = (id: string, targets: { fixture: string; offset: number }[]) => run("look.put", { look: { id, name: id, canvas: "all", technique: { kind: "aucune" }, channels: { targets, steps: [targets.map(() => 0)] } } });
    await put("one", [{ fixture: "spot", offset: GOBO }]);
    await put("three", ["spot", "spot2", "spot3"].map((fixture) => ({ fixture, offset: GOBO })));
    await put("two-channels", [{ fixture: "spot", offset: GOBO }, { fixture: "spot", offset: DIM }]);
    await run("look.put", { look: { id: "move", name: "move", canvas: "all", technique: { kind: "aucune" }, move: { shape: "fixe" } } });
    await run("look.put", { look: { id: "red", name: "red", canvas: "all", technique: { kind: "plat", color: "#ff0000" } } });
    const list = (await run("look.list")) as (Row & { writes?: string[] })[];
    const writes = (id: string) => list.find((l) => l.id === id)!.writes;
    expect(writes("one")).to.deep.equal(["Lyre · Gobo Wheel"]);
    expect(writes("three")).to.deep.equal(["Lyre, Lyre 2 +1 · Gobo Wheel"]);
    expect(writes("two-channels")).to.have.length(2);
    expect(writes("move")).to.equal(undefined); // nothing written but a move
    expect(writes("red")).to.equal(undefined); // a colour look is not partial
  });

  it("look.go says in `notes` (not `warnings`) that a partial look lights nothing alone, and stays quiet once a colour look covers it", async () => {
    const run = await plugin();
    await run("look.put", { look: { id: "gobo", name: "Gobo", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: GOBO }], steps: [[20]] } } });
    await run("look.put", { look: { id: "red", name: "red", canvas: "all", technique: { kind: "plat", color: "#ff0000" } } });
    await run("look.put", { look: { id: "dim", name: "Dim", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: DIM }], steps: [[153]] } } });
    const go = (id: string) => run("look.go", { id }) as Promise<{ warnings?: string[]; notes?: string[] }>;
    const dark = await go("gobo");
    expect(dark.notes?.join()).to.match(/Gobo.*(n'éclaire pas seul|does not light)/);
    expect(dark.warnings).to.equal(undefined); // the sub-look conflicts stay apart
    expect((await go("dim")).notes).to.equal(undefined); // lights by itself
    await run("look.stopall");
    await go("red");
    expect((await go("gobo")).notes).to.equal(undefined); // lit by the colour look
    expect((await go("red")).notes).to.equal(undefined); // not partial
  });

  it("a move look counts only the moving heads of its canvas: a colour look on a bar beside the lyre does not light it", async () => {
    const run = await plugin();
    await run("venue.canvas.put", { canvas: { id: "mix", name: "mix", cells: 2, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }, { from: 1, to: 1, targets: [{ fixture: "bar", head: -1 }] }] } });
    await run("look.put", { look: { id: "move", name: "move", canvas: "mix", technique: { kind: "aucune" }, move: { shape: "fixe" } } });
    await run("look.put", { look: { id: "bar-red", name: "bar-red", canvas: "barre", technique: { kind: "plat", color: "#ff0000" } } });
    await run("look.go", { id: "bar-red" });
    const row = ((await run("look.list")) as Row[]).find((l) => l.id === "move")!;
    expect(row.lit).to.equal(false);
  });

  it("two fixtures sharing a name are two fixtures", async () => {
    const run = await plugin();
    await run("venue.fixture.put", { fixture: { id: "twin", name: "Lyre", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 60 } });
    await run("look.put", { look: { id: "twins", name: "twins", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: GOBO }, { fixture: "twin", offset: GOBO }], steps: [[0, 0]] } } });
    const list = (await run("look.list")) as (Row & { writes?: string[] })[];
    expect(list.find((l) => l.id === "twins")!.writes).to.deep.equal(["Lyre, Lyre · Gobo Wheel"]);
  });

  it("a colour look lights only the fixtures whose cells it really paints, not every fixture of its canvas", async () => {
    const run = await plugin();
    await run("venue.fixture.put", { fixture: { id: "spot2", name: "Lyre 2", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 20 } });
    await run("venue.canvas.put", { canvas: { id: "ab", name: "ab", cells: 2, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }, { from: 1, to: 1, targets: [{ fixture: "spot2", head: -1 }] }] } });
    await run("look.put", { look: { id: "only-a", name: "only-a", canvas: "ab", technique: { kind: "pas", steps: [["#ff0000", ""]] } } });
    await run("look.put", { look: { id: "gobo-b", name: "gobo-b", canvas: "ab", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot2", offset: GOBO }], steps: [[0]] } } });
    await run("look.put", { look: { id: "gobo-a", name: "gobo-a", canvas: "ab", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: GOBO }], steps: [[20]] } } });
    await run("look.go", { id: "only-a" });
    const lit = async (id: string) => ((await run("look.list")) as Row[]).find((l) => l.id === id)!.lit;
    expect(await lit("gobo-a")).to.equal(true); // its cell is painted
    expect(await lit("gobo-b")).to.equal(false); // its cell stays empty
  });

  it("a dimmer look set to stay dark lights nothing alone, and is no light for the gobo look beside it", async () => {
    const run = await plugin();
    await run("look.put", { look: { id: "dark-dim", name: "Dark dim", canvas: "all", technique: { kind: "aucune" }, dimmerAlone: "dark", channels: { targets: [{ fixture: "spot", offset: DIM }], steps: [[153]] } } });
    await run("look.put", { look: { id: "white-dim", name: "White dim", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: DIM }], steps: [[153]] } } });
    await run("look.put", { look: { id: "gobo", name: "Gobo", canvas: "all", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: GOBO }], steps: [[20]] } } });
    await run("look.put", { look: { id: "red", name: "red", canvas: "all", technique: { kind: "plat", color: "#ff0000" } } });
    const row = async (id: string) => ((await run("look.list")) as Row[]).find((l) => l.id === id)!;
    expect(await row("dark-dim")).to.include({ lights: false, lit: false });
    expect((await row("white-dim")).lights).to.equal(true); // the default still lights
    const alone = (await run("look.go", { id: "dark-dim" })) as { notes?: string[] };
    expect(alone.notes?.join()).to.match(/Dark dim.*(n'éclaire pas seul|does not light)/);
    expect((await row("gobo")).lit).to.equal(false); // a dark dimmer is no light for the gobo beside it
    await run("look.go", { id: "red" });
    expect((await row("dark-dim")).lit).to.equal(true); // a colour look now lights the lyre
    expect((await row("gobo")).lit).to.equal(true);
    await run("look.stopall");
    await run("look.go", { id: "white-dim" });
    expect((await row("gobo")).lit).to.equal(true); // the default dimmer is a light
  });
});
