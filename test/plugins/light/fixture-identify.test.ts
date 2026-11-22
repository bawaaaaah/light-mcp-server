import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext, type Origin } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";

describe("Fixture identification", () => {
  let root: string;
  let plugin: LightPlugin;
  let now: number;

  const run = (name: string, args: unknown = {}, origin: Origin = "ui") =>
    plugin.commands.invoke(name, args, systemContext(origin));
  const identify = (id = "spot") => run("venue.fixture.identify", { id });
  const rejection = (call: Promise<unknown>) => call.then(() => "", (error: Error) => error.message);
  const render = () => plugin.engine.render()[0]!.slice();

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "light-identify-"));
    mkdirSync(join(root, "fixtures"));
    for (const file of ["spot.qxf", "bar4.qxf"]) {
      copyFileSync(new URL(`../../fixtures/${file}`, import.meta.url), join(root, "fixtures", file));
    }
    copyFileSync(new URL("../../../docs/fixtures/Chauvet-DJ-Freedom-Flex-Stick.qxf", import.meta.url), join(root, "fixtures", "flex-stick.qxf"));
    const config = { discovery: false, output: { routes: [] } };
    now = 1000;
    plugin = new LightPlugin({
      eventBus: new EventBus(),
      config: { get: () => config, set: async () => undefined },
      dataRoot: root, midiNative: null, now: () => now,
    });
    for (const [id, model, mode, address] of [["spot", "Spot 7", "Standard", 1], ["bar", "Bar 4", "15 Channel", 21]] as const) {
      await run("venue.fixture.put", { fixture: { id, name: id, manufacturer: "Test", model, mode, universe: 1, address } });
    }
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("raises only the dimmer and returns to the current render after one second", async () => {
    const before = render();
    expect(await identify()).to.deep.equal({ durationMs: 1000 });
    const expected = before.slice();
    expected[5] = 64;
    expect(render()).to.deep.equal(expected);
    now += 999;
    expect(render()).to.deep.equal(expected);
    expect(await rejection(identify("bar"))).to.contain("repérage");
    now += 1;
    expect(render()).to.deep.equal(before);
    expect(plugin.engine.parkedCount()).to.equal(0);
  });

  it("lights a dark RGB bar without changing its shutter or program", async () => {
    const before = render();
    expect(await identify("bar")).to.deep.equal({ durationMs: 1000 });
    const expected = before.slice();
    expected.fill(64, 23, 35);
    expect(render()).to.deep.equal(expected);
    now += 1000;
    expect(render()).to.deep.equal(before);
  });

  for (const mode of ["4CH", "15CH", "18CH", "34CH", "66CH", "94CH"]) {
    it(`identifies the Freedom Flex Stick in ${mode} mode with no change to its programs or strobe`, async () => {
      await run("venue.fixture.put", { fixture: { id: "tube", name: "Tube", manufacturer: "Chauvet DJ", model: "Freedom Flex Stick", mode, universe: 1, address: 101 } });
      const resolved = plugin.venue.resolve("tube");
      if ("error" in resolved) {
        throw new Error(resolved.error);
      }
      const before = render();
      await identify("tube");
      const expected = before.slice();
      resolved.mode.channels.forEach((name, offset) => {
        if (resolved.def.channels.get(name)?.attribute === "color") {
          expected[100 + offset] = 64;
        }
      });
      expect(render()).to.deep.equal(expected);
      now += 1000;
      expect(render()).to.deep.equal(before);
    });
  }

  it("restores a look started while identification is active", async () => {
    await run("venue.canvas.auto", { id: "stage", name: "Stage", fixtures: ["spot"] });
    await run("look.put", { look: {
      id: "raw", name: "Raw", canvas: "stage", technique: { kind: "aucune" },
      channels: { targets: [{ fixture: "spot", offset: 5 }], steps: [[20]] },
    } });
    render();
    await identify();
    await run("look.go", { id: "raw" });
    expect(render()[5]).to.equal(64);
    now += 1000;
    expect(render()[5]).to.equal(20);
  });

  it("reports a fixture whose current lighting or rules leave nothing to add", async () => {
    await run("rule.put", { where: "show", rule: { id: "cap", scope: { fixture: "spot" }, target: { attribute: "intensity" }, max: 0 } });
    render();
    expect(await rejection(identify())).to.contain("ajouterait pas de lumière");
  });

  it("lets rules limit the level and cancels if the show switches the shutter to strobe", async () => {
    await run("rule.put", { where: "show", rule: { id: "cap", scope: { fixture: "bar" }, target: { attribute: "intensity" }, max: 35 } });
    render();
    await identify("bar");
    expect(render()[20]).to.equal(35);
    await run("rule.put", { where: "show", rule: { id: "shutter", scope: { fixture: "bar" }, target: { attribute: "strobe" }, min: 100 } });
    const blocked = render();
    expect(blocked.slice(23, 35)).to.deep.equal(new Uint8Array(12));
    expect(blocked[21]).to.equal(100);
    now += 1000;
    expect(await rejection(identify("bar"))).to.contain("lumière fixe");
  });

  it("cancels even when blackout or standby is reversed between frames", async () => {
    render();
    await identify();
    expect(render()[5]).to.equal(64);
    plugin.engine.setBlackout(true);
    expect(await rejection(identify())).to.contain("Blackout");
    plugin.engine.setBlackout(false);
    expect(render()[5]).to.equal(0);
    now += 1000;
    await identify();
    plugin.router.setStandby(true);
    expect(await rejection(identify())).to.contain("veille");
    plugin.router.setStandby(false);
    expect(render()[5]).to.equal(0);
  });

  it("requires the trigger right and rejects automation, parks and a shared DMX footprint", async () => {
    const context = { ...systemContext("ui"), can: (right: string) => right !== "commands:trigger" };
    expect(await rejection(plugin.commands.invoke("venue.fixture.identify", { id: "spot" }, context))).to.contain("commands:trigger");
    expect(await rejection(run("venue.fixture.identify", { id: "spot" }, "midi"))).to.contain("commands:trigger");
    plugin.engine.park(1, 6, 0);
    expect(await rejection(identify())).to.contain("patch actuel");
    plugin.engine.release(1);
    await run("venue.fixture.put", { fixture: { id: "twin", name: "Twin", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1 } });
    expect(await rejection(identify())).to.contain("patch actuel");
  });
});
