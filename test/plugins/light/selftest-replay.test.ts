import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/**
 * What the self-test replays (docs/specs/midi.md, « Auto-test »): only the mappings whose commands it can put back.
 * No output route; a bar at address 1.
 */
describe("selftest.run replays only what it can put back", () => {
  let plugin: LightPlugin;
  const cfg = { discovery: false, output: { routes: [], standby: true }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
  const run = <T = unknown>(name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext()) as Promise<T>;
  type Report = { total: number; passed: number; failed: unknown[]; untested: { mapping: string; reason: string }[] };

  beforeEach(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-selftest-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    plugin.venue.fixtures.put({ id: "bar", name: "Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 1 });
    await run("fader.put", { fader: { id: "prog", name: "Programme", channels: [{ fixture: "bar", offset: 2 }], level: 0 } });
    plugin.runtime.groups.put({ id: "wall", name: "Mur", members: { fixtures: ["bar"], looks: [], groups: [] } } as never);
  });
  afterEach(async () => {
    await plugin.stop();
  });

  it("lists as untested the mappings on a channel fader, the grand master, the standby or a held flash, and leaves them all", async () => {
    const put = (id: string, number: number, on: { command: string; args?: Record<string, unknown> }, more: Record<string, unknown> = {}) =>
      run("midi.mapping.put", { mapping: { id, label: id, input: { type: "note", channel: 1, number }, on, ...more } });
    await put("fader", 1, { command: "fader.level", args: { id: "prog" } }, { levelArg: "level" });
    await put("gm", 2, { command: "grandmaster.set", args: { level: 0.2 } });
    await put("live", 3, { command: "output.standby", args: { on: false } });
    await put("flash", 4, { command: "group.flash", args: { id: "wall", on: true } }, { mode: "momentary", off: { command: "group.flash", args: { id: "wall", on: false } } });
    await put("off", 5, { command: "blackout", args: { on: true } }, { off: { command: "output.standby", args: { on: false } } });
    await put("dark", 6, { command: "blackout", args: { on: true } });
    const report = await run<Report>("selftest.run");
    expect(report.untested.map((u) => u.mapping)).to.deep.equal(["fader", "gm", "live", "flash", "off"]);
    for (const u of report.untested) expect(u.reason).to.match(/remettre|put back/);
    expect(report).to.deep.include({ total: 6, passed: 1, failed: [] });
    expect(plugin.runtime.faders.get("prog")!.level).to.equal(0);
    expect(plugin.runtime.grandMasterLevel()).to.equal(1);
    expect((await run<{ standby: boolean }>("output.status")).standby).to.equal(true);
    expect(plugin.engine.isBlackout()).to.equal(false);
  });
});
