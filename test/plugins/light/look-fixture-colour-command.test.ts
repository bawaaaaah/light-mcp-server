import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/**
 * look.put carries the colour choice per fixture (look.fixtureColour, docs/specs/engine-effects-timing.md, « Couleur par
 * appareil »): kept as given, refused on a look without a colour technique or for a fixture off its canvas; look.preview
 * shows a fixture turned off black and one left to the others untouched; deleting a fixture drops its choice.
 * MCP, HTTP and the CLI are thin adapters on these commands.
 */
describe("look.put and look.preview: the colour choice per fixture", () => {
  let plugin: LightPlugin;
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const look = (extra: object = {}) => ({ id: "l", name: "Look", canvas: "c", technique: { kind: "plat", color: "#ff0000" }, ...extra });
  const failure = async (args: unknown): Promise<string> => {
    try {
      await run("look.put", args);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  beforeEach(() => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-fixture-colour-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    copyFileSync(new URL("../../fixtures/gobo-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "gobo-spot.qxf"));
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const venue = plugin.runtime.venue;
    for (const [id, address] of [["a", 1], ["b", 20], ["c", 40], ["far", 60]] as const) venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address });
    venue.canvases.put({ id: "c", name: "c", topology: "line", cells: 3, render: ["a", "b", "c"].map((fixture, i) => ({ from: i, to: i, targets: [{ fixture, head: -1 }] })) });
  });

  it("stores the choices as given, and a look without them stays without the field", async () => {
    await run("look.put", { look: look({ fixtureColour: { a: "off", b: "others" } }) });
    expect(((await run("look.get", { id: "l" })) as { fixtureColour?: object }).fixtureColour).to.deep.equal({ a: "off", b: "others" });
    await run("look.put", { look: look() });
    expect((await run("look.get", { id: "l" })) as object).to.not.have.property("fixtureColour");
  });

  it("refuses another value, a look without a colour technique and a fixture off its canvas", async () => {
    expect(await failure({ look: look({ fixtureColour: { a: "black" } }) })).to.match(/fixtureColour/);
    expect(await failure({ look: look({ technique: { kind: "aucune" }, fixtureColour: { a: "off" } }) })).to.match(/technique/);
    expect(await failure({ look: look({ fixtureColour: { far: "off" } }) })).to.match(/far/);
  });

  it("keeps a choice the stored look already made on a fixture the canvas lost since", async () => {
    await run("look.put", { look: look({ fixtureColour: { c: "off" } }) });
    plugin.runtime.venue.canvases.put({ id: "c", name: "c", topology: "line", cells: 2, render: ["a", "b"].map((fixture, i) => ({ from: i, to: i, targets: [{ fixture, head: -1 }] })) });
    await run("look.put", { look: look({ name: "Renamed", fixtureColour: { c: "off" } }) });
    expect(((await run("look.get", { id: "l" })) as { name: string }).name).to.equal("Renamed");
  });

  it("previews a fixture turned off black and one left to the others untouched", async () => {
    const preview = (await run("look.preview", { look: look({ fixtureColour: { a: "off", b: "others" } }) })) as { steps: (string | null)[][] };
    expect(preview.steps).to.deep.equal([["#000000", null, "#ff0000"]]);
  });

  it("draws the choices on a song's board as the preview does", async () => {
    await run("look.put", { look: look({ fixtureColour: { a: "off", b: "others" } }) });
    await run("song.put", { song: { id: "s", title: "Song", sections: [{ id: "x", name: "Verse", look: "l" }] } });
    const svg = (await run("export.board", { song: "s" })) as string;
    expect(svg).to.contain('fill="#000000"');
    expect(svg).to.contain('fill="#ff0000"');
  });

  it("drops the choice on a fixture deleted from the patch instead of refusing the delete", async () => {
    await run("look.put", { look: look({ fixtureColour: { a: "off", b: "others" } }) });
    // the canvas no longer names b: only the look's choice still does, and it never blocks the delete
    plugin.runtime.venue.canvases.put({ id: "c", name: "c", topology: "line", cells: 2, render: ["a", "c"].map((fixture, i) => ({ from: i, to: i, targets: [{ fixture, head: -1 }] })) });
    expect(((await run("venue.fixture.delete", { id: "b" })) as { deleted: boolean }).deleted).to.equal(true);
    expect(((await run("look.get", { id: "l" })) as { fixtureColour?: object }).fixtureColour).to.deep.equal({ a: "off" });
    await run("venue.fixture.delete", { id: "a", force: true }); // the canvas still names it
    expect((await run("look.get", { id: "l" })) as object).to.not.have.property("fixtureColour");
  });

  it("stores an empty choice as no field", async () => {
    await run("look.put", { look: look({ fixtureColour: {} }) });
    expect((await run("look.get", { id: "l" })) as object).to.not.have.property("fixtureColour");
  });

  it("a fixture turned off is no light for a gobo look beside it, and the raw dimmer it drops neither", async () => {
    const venue = plugin.runtime.venue;
    venue.fixtures.put({ id: "spot", name: "spot", manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: 1, address: 80 });
    venue.canvases.put({ id: "lyre", name: "lyre", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] });
    await run("look.put", { look: { id: "gobo", name: "Gobo", canvas: "lyre", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: 5 }], steps: [[20]] } } });
    await run("look.put", { look: { id: "off", name: "Off", canvas: "lyre", technique: { kind: "plat", color: "#ff0000" }, fixtureColour: { spot: "off" }, channels: { targets: [{ fixture: "spot", offset: 7 }], steps: [[200]] } } });
    await run("look.go", { id: "off" });
    const gobo = ((await run("look.list")) as { id: string; lit?: boolean }[]).find((l) => l.id === "gobo")!;
    expect(gobo.lit).to.equal(false);
    expect(((await run("look.go", { id: "gobo" })) as { notes?: string[] }).notes?.join()).to.match(/Gobo.*(n'éclaire pas seul|does not light)/);
  });
});
