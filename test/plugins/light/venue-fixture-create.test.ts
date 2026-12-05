import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { PROMPTS } from "../../../src/plugins/light/mcp-prompts.js";
import { inLang } from "../../../src/core/lang.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/** « Ajouter un appareil » never replaces a fixture already patched: venue.fixture.put with `create` refuses an existing id. */
describe("venue.fixture.put create (B1)", () => {
  let plugin: LightPlugin;
  const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
  const fixture = (id: string, name: string, address: number) => ({ id, name, manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address });
  beforeEach(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-create-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    await run("import.qxw", { xml: readFileSync(new URL("../../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true });
  });

  it("refuses an id already patched and leaves that fixture untouched", async () => {
    await run("venue.fixture.put", { fixture: fixture("lamp", "Lamp", 100), create: true });
    let refused = "";
    await run("venue.fixture.put", { fixture: fixture("lamp", "Other", 200), create: true }).catch((e: Error) => (refused = e.message));
    expect(refused).to.contain("Lamp");
    const kept = (await run("venue.fixture.list")) as { id: string; name: string; address: number }[];
    expect(kept.find((f) => f.id === "lamp")).to.include({ name: "Lamp", address: 100 });
  });

  it("a deleted fixture is listed in « Récemment supprimés » and comes back; not over a fixture that took its id", async () => {
    await run("venue.fixture.put", { fixture: fixture("lamp", "Lamp", 100), create: true });
    await run("venue.fixture.delete", { id: "lamp" });
    const gone = (await run("history.deleted", { collection: "fixtures" })) as { id: string; name?: string; stamp: string }[];
    expect(gone.map((g) => g.id)).to.include("lamp");
    const entry = gone.find((g) => g.id === "lamp")!;
    await run("venue.fixture.put", { fixture: fixture("lamp", "Newer", 200), create: true });
    let refused = "";
    await run("history.restore", { collection: "fixtures", id: "lamp", stamp: entry.stamp }).catch((e: Error) => (refused = e.message));
    expect(refused).to.contain("Newer");
    await run("venue.fixture.delete", { id: "lamp" });
    const again = (await run("history.deleted", { collection: "fixtures" })) as { id: string; stamp: string }[];
    await run("history.restore", { collection: "fixtures", id: "lamp", stamp: again.find((g) => g.id === "lamp")!.stamp });
    const list = (await run("venue.fixture.list")) as { id: string; address: number }[];
    expect(list.find((f) => f.id === "lamp")?.address).to.equal(200);
  });

  it("a restored fixture comes back as absent, resting and frozen as it was (not lit)", async () => {
    await run("venue.fixture.put", { fixture: { id: "head", name: "Head", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 300 }, create: true });
    await run("position.rest.set", { fixtures: ["head"], pan: 0.2, tilt: 0.8 });
    await run("motion.freeze", { fixtures: ["head"], level: "hard" });
    await run("venue.fixture.presence", { fixtures: ["head"], present: false });
    await run("venue.fixture.delete", { id: "head", force: true });
    expect(plugin.runtime.settings.absentFixtures).to.not.include("head");
    const gone = (await run("history.deleted", { collection: "fixtures" })) as { id: string; stamp: string }[];
    await run("history.restore", { collection: "fixtures", id: "head", stamp: gone.find((g) => g.id === "head")!.stamp });
    expect(plugin.runtime.settings.absentFixtures).to.include("head");
    expect(plugin.runtime.settings.restPositions.head).to.deep.equal({ pan: 0.2, tilt: 0.8 });
    expect(plugin.runtime.settings.motionLock?.heads.head).to.equal("hard");
    expect(plugin.runtime.settings.forgottenFixtures).to.deep.equal({});
  });

  it("a restore that takes channels another fixture holds returns the warning", async () => {
    await run("venue.fixture.put", { fixture: fixture("old", "Old", 300), create: true });
    await run("venue.fixture.delete", { id: "old" });
    await run("venue.fixture.put", { fixture: fixture("newer", "Newer", 305), create: true });
    const gone = (await run("history.deleted", { collection: "fixtures" })) as { id: string; stamp: string }[];
    const result = (await run("history.restore", { collection: "fixtures", id: "old", stamp: gone.find((g) => g.id === "old")!.stamp })) as { warning?: string };
    expect(result.warning).to.be.a("string");
  });

  it("a stale forgotten entry never makes a restore fail: a new fixture under the id, or a plain delete, drops it", async () => {
    await run("venue.fixture.put", { fixture: { id: "head", name: "Head", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 300 }, create: true });
    await run("motion.freeze", { fixtures: ["head"], level: "hard" });
    await run("venue.fixture.presence", { fixtures: ["head"], present: false });
    await run("venue.fixture.delete", { id: "head", force: true });
    expect(plugin.runtime.settings.forgottenFixtures).to.have.property("head");
    // a bar is created under the same id (MCP, CLI), then deleted: nothing to keep, the old entry goes
    await run("venue.fixture.put", { fixture: fixture("head", "Bar", 100), create: true });
    expect(plugin.runtime.settings.forgottenFixtures).to.not.have.property("head");
    await run("venue.fixture.delete", { id: "head", force: true });
    const gone = (await run("history.deleted", { collection: "fixtures" })) as { id: string; stamp: string }[];
    await run("history.restore", { collection: "fixtures", id: "head", stamp: gone.find((g) => g.id === "head")!.stamp });
    expect((plugin.runtime.settings.motionLock?.heads ?? {}).head).to.equal(undefined);
    expect(plugin.runtime.settings.absentFixtures).to.not.include("head");
  });

  it("deleting a fixture with nothing to keep drops an entry left for that id (an import or an archive restore can leave one)", async () => {
    await run("venue.fixture.put", { fixture: fixture("plain", "Plain", 100), create: true });
    plugin.runtime.saveSettings({ forgottenFixtures: { plain: { absent: true }, other: { absent: true } } });
    await run("venue.fixture.delete", { id: "plain", force: true });
    expect(plugin.runtime.settings.forgottenFixtures).to.deep.equal({ other: { absent: true } });
  });

  it("show.settings.set refuses the internal forgottenFixtures state", async () => {
    let code = "";
    await run("show.settings.set", { forgottenFixtures: { x: { absent: true } } }).catch((e: { code?: string }) => (code = e.code ?? ""));
    expect(code).to.equal("invalid");
    let message = "";
    await run("show.settings.set", { forgottenFixtures: { x: { absent: true } } }).catch((e: Error) => (message = e.message));
    expect(message).to.equal("forgottenFixtures est interne et ne se règle pas");
    await inLang("en", () => run("show.settings.set", { forgottenFixtures: {} }).catch((e: Error) => (message = e.message)));
    expect(message).to.equal("forgottenFixtures is internal and cannot be set");
  });

  it("a freeze that cannot be given back keeps the absence and the rest position, and is said", async () => {
    await run("venue.fixture.put", { fixture: { id: "head", name: "Head", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 300 }, create: true });
    await run("position.rest.set", { fixtures: ["head"], pan: 0.2, tilt: 0.8 });
    await run("motion.freeze", { fixtures: ["head"], level: "hard" });
    await run("venue.fixture.presence", { fixtures: ["head"], present: false });
    await run("venue.fixture.delete", { id: "head", force: true });
    const gone = (await run("history.deleted", { collection: "fixtures" })) as { id: string; stamp: string }[];
    // the freeze cannot be given back (the lamp's definition gone, say): the command refuses
    const freeze = plugin.commands.get("motion.freeze") as unknown as { run: () => unknown };
    const original = freeze.run;
    freeze.run = () => { throw new Error("aucune lyre installée à figer"); };
    try {
      const result = (await run("history.restore", { collection: "fixtures", id: "head", stamp: gone.find((g) => g.id === "head")!.stamp })) as { warning?: string };
      expect(result.warning).to.contain("gel");
    } finally {
      freeze.run = original;
    }
    expect(plugin.runtime.settings.absentFixtures).to.include("head");
    expect(plugin.runtime.settings.restPositions.head).to.deep.equal({ pan: 0.2, tilt: 0.8 });
    expect(plugin.runtime.settings.forgottenFixtures).to.deep.equal({});
  });

  it("the QLC+ import report speaks French, without the words of the code (M4)", async () => {
    const report = ((await run("import.qxw", { xml: readFileSync(new URL("../../fixtures/synthetic.qxw", import.meta.url), "utf8") })) as { report: { converted: string[] } }).report;
    expect(report.converted.join("\n")).to.match(/\d+ appareils patchés/).and.to.not.match(/fixtures patchées/);
  });

  it("the MCP setup prompt tells to create fixtures with create: true, a flag the tool accepts (no other adapter creates a fixture)", () => {
    expect(PROMPTS.find((p) => p.name === "setup_venue")!.text({})).to.contain("create: true");
    const schema = plugin.commands.get("venue.fixture.put")!.schema as unknown as { shape: Record<string, unknown> };
    expect(Object.keys(schema.shape)).to.include("create");
  });

  it("creates a new id, and a put without create still replaces (an edit)", async () => {
    await run("venue.fixture.put", { fixture: fixture("lamp", "Lamp", 100), create: true });
    await run("venue.fixture.put", { fixture: fixture("lamp", "Lamp", 120) });
    const list = (await run("venue.fixture.list")) as { id: string; address: number }[];
    expect(list.find((f) => f.id === "lamp")?.address).to.equal(120);
  });
});
