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

type Row = { id: string; partialKind?: string; lights?: boolean };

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
});
