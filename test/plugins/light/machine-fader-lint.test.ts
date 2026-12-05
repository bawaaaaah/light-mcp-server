import { expect } from "chai";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import type { ChannelFader } from "../../../src/plugins/light/show/model.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";

const patch = { id: "fx", name: "Stage FX", manufacturer: "Test", model: "Effects Box", mode: "Full", universe: 1, address: 10 };

const cap = (min: number, max: number, name: string, alias = "") =>
  `<Capability Min="${min}" Max="${max}">${name}${alias}</Capability>`;
const channel = (name: string, ranges: string) => `<Channel Name="${name}"><Group>Effect</Group>${ranges}</Channel>`;
const mode = (name: string, channels: string[]) =>
  `<Mode Name="${name}">${channels.map((channelName, offset) => `<Channel Number="${offset}">${channelName}</Channel>`).join("")}</Mode>`;
const stop = cap(0, 10, "No function");
const active = cap(11, 200, "Fog output");
const xml = `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>Effects Box</Model><Type>Smoke</Type>
  ${channel("Fog", stop + active)}
  ${channel("Haze", cap(0, 10, "Haze off") + cap(11, 40, "Haze output") + cap(35, 255, "Haze boost"))}
  ${channel("Bubbles", cap(0, 255, "Bubble output"))}
  ${channel("Halo", stop + cap(11, 255, "Halo auto program"))}
  ${channel("Smoke", cap(0, 5, "Smoke output") + cap(6, 20, "Off"))}
  ${channel("Fog fan", cap(0, 10, "Off") + cap(8, 30, "Reserved") + active.replace('Min="11"', 'Min="31"'))}
  ${channel("Fog control", cap(0, 10, "No function", '<Alias Mode="Native alias" Channel="Fog">Haze</Alias>') + active)}
  ${channel("Fog spare", cap(0, 9, "Off") + cap(10, 20, "Reserved") + cap(21, 255, "Fog output"))}
  ${channel("Fog service", cap(0, 9, "Off") + cap(10, 20, "Unused") + cap(21, 30, "") + cap(31, 40, "Reset") + cap(41, 50, "No effect") + cap(51, 255, "Fog output"))}
  ${mode("Full", ["Halo", "Fog", "Haze", "Bubbles", "Smoke", "Fog fan", "Fog control", "Fog spare", "Fog service"])}
  ${mode("Native alias", ["Fog control"])}
  ${mode("LED only", ["Halo"])}
</FixtureDefinition>`;

interface Issue { level: string; where: string; message: string }

describe("saved machine requests in show.lint", () => {
  let root: string;
  let plugin: LightPlugin;
  const put = (id: string, level: number, offsets: number[], extras: Partial<ChannelFader> = {}) =>
    plugin.runtime.faders.put({ id, name: id, level, channels: offsets.map(offset => ({ fixture: patch.id, offset })), ...extras });
  const notes = async () => {
    const lint = await plugin.commands.invoke("show.lint", {}, systemContext()) as { ok: boolean; issues: Issue[] };
    return lint.issues.filter((i) => i.message.includes("plage machine") || i.message.includes("requests machine range"));
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "light-machine-fader-"));
    const dir = join(root, "fixtures");
    mkdirSync(dir);
    writeFileSync(join(dir, "effects.qxf"), xml);
    plugin = new LightPlugin({ dataRoot: root, eventBus: new EventBus(), midiNative: null, serial: null });
    plugin.venue.fixtures.put(patch);
  });
  afterEach(() => {
    plugin.runtime.faders.cancelPendingLive();
    rmSync(root, { recursive: true, force: true });
  });

  it("reports the saved byte from the selected mode and fader travel without writing state", async () => {
    put("active", 0.5, [1, 1], { name: "Effects slider", range: { min: 10, max: 11 } });
    put("zero-is-active", 0, [4]);
    put("zero-level-limited", 0, [1], { range: { min: 11, max: 20 } });
    put("zero-is-off", 0, [1]);
    put("nonzero-is-off", 8 / 255, [1]);
    const frames = plugin.engine.frames;
    const faders = plugin.runtime.faders.list();
    const issues = await notes();
    expect(issues.map(i => [i.where, i.level])).to.deep.equal([
      ["fader active", "info"], ["fader zero-is-active", "info"], ["fader zero-level-limited", "info"],
    ]);
    expect(issues[0]?.message).to.include("Effects slider").and.include("Stage FX").and.include("Fog output").and.include("DMX 11");
    expect(issues[1]?.message).to.include("DMX 0");
    expect(await notes()).to.deep.equal(issues);
    expect(plugin.engine.frames).to.equal(frames);
    expect(plugin.runtime.faders.list()).to.deep.equal(faders);
    expect(plugin.engine.parked(1)).to.deep.equal({});
  });

  it("leaves uncovered, overlapping, untagged and continuously active ranges unreported", async () => {
    put("uncovered", 1, [1]);
    put("overlap", 36 / 255, [2]);
    put("no-rest", 1, [3]);
    put("auto-untagged", 1, [0]);
    put("ambiguous-rest", 40 / 255, [5]);
    put("unknown-offset", 1, [50]);
    expect(await notes()).to.be.empty;
  });

  it("ignores reserved, undocumented and maintenance ranges that inherit the machine tag", async () => {
    put("reserved", 12 / 255, [7]);
    put("unused", 12 / 255, [8]);
    put("blank", 24 / 255, [8]);
    put("reset", 34 / 255, [8]);
    put("no-effect", 44 / 255, [8]);
    put("active", 21 / 255, [7]);
    const issues = await notes();
    expect(issues.map(i => i.where)).to.deep.equal(["fader active"]);
    expect(issues[0]?.message).to.include("Fog output").and.include("DMX 21");
  });

  it("uses the saved file while a newer live fader move is pending", async () => {
    const fader = put("pending", 20 / 255, [1]);
    plugin.runtime.faders.putLive({ ...fader, level: 0 });
    expect(await notes()).to.have.length(1);
    plugin.runtime.faders.flushLive(fader.id);
    expect(await notes()).to.be.empty;
  });

  it("excludes absent fixtures, unknown modes, and both kinds of mode alias ambiguity", async () => {
    const fader = put("request", 20 / 255, [0]);
    plugin.venue.fixtures.put({ ...patch, mode: "LED only" });
    expect(await notes()).to.be.empty;
    plugin.venue.fixtures.put({ ...patch, mode: "Unknown" });
    expect(await notes()).to.be.empty;
    plugin.venue.fixtures.put({ ...patch, mode: "Native alias" });
    expect(await notes()).to.be.empty;

    const from = { manufacturer: "Clone", model: "Rebranded" };
    const to = { manufacturer: patch.manufacturer, model: patch.model };
    plugin.venue.aliases.put({ id: modelKey(from.manufacturer, from.model), from, to, modes: { Standard: "Full" } });
    plugin.venue.fixtures.put({ ...patch, ...from, mode: "Standard" });
    plugin.runtime.faders.put({ ...fader, channels: [{ fixture: patch.id, offset: 1 }] });
    expect(await notes()).to.be.empty;

    plugin.venue.fixtures.put(patch);
    expect(await notes()).to.have.length(1);
    await plugin.commands.invoke("venue.fixture.presence", { fixtures: [patch.id], present: false }, systemContext());
    expect(await notes()).to.be.empty;
  });
});
