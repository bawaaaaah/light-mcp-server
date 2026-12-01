import { expect } from "chai";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";

/** A synthetic definition: the channels given as [name, preset], one mode listing them all. */
const definition = (model: string, channels: [string, string][]): string => `<?xml version="1.0" encoding="UTF-8"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Creator><Name>Q Light Controller Plus</Name><Version>4.13.0</Version><Author>light-mcp-server tests</Author></Creator>
 <Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Dimmer</Type>
${channels.map(([name, preset]) => ` <Channel Name="${name}" Preset="${preset}"/>`).join("\n")}
 <Mode Name="Standard">
${channels.map(([name], i) => `  <Channel Number="${i}">${name}</Channel>`).join("\n")}
 </Mode>
</FixtureDefinition>`;

/** venue.fixture.channels flags the channel that carries a fixture's light, by the rule of the frame and not by a name. */
describe("venue.fixture.channels: the dimmer flag", () => {
  let run: (name: string, args?: unknown) => Promise<unknown>;
  const flagged = async (id: string): Promise<string[]> => {
    const rows = (await run("venue.fixture.channels")) as { id: string; channels: { name: string; dimmer?: true }[] }[];
    return rows.find((r) => r.id === id)!.channels.filter((c) => c.dimmer).map((c) => c.name);
  };

  before(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-dimmer-flag-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    writeFileSync(join(dataRoot, "fixtures", "cells.qxf"), definition("Cells", [["Dimmer 1", "IntensityDimmer"], ["Dimmer 2", "IntensityDimmer"], ["Dimmer 3", "IntensityDimmer"], ["Dimmer 4", "IntensityDimmer"], ["Dimmer", "IntensityMasterDimmer"], ["Dimmer fine", "IntensityMasterDimmerFine"]]));
    writeFileSync(join(dataRoot, "fixtures", "francais.qxf"), definition("Francais", [["Gradateur", "IntensityDimmer"], ["Gradateur fin", "IntensityDimmerFine"], ["Strobe", "ShutterStrobeSlowFast"]]));
    writeFileSync(join(dataRoot, "fixtures", "twins.qxf"), definition("Twins", [["Niveau A", "IntensityDimmer"], ["Niveau B", "IntensityDimmer"]]));
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    run = (name, args = {}) => plugin.commands.invoke(name, args, systemContext());
    for (const [id, model, address] of [["cells", "Cells", 1], ["fr", "Francais", 20], ["twins", "Twins", 40]] as const) {
      await run("venue.fixture.put", { fixture: { id, name: id, manufacturer: "Test", model, mode: "Standard", universe: 1, address } });
    }
  });

  it("flags the master dimmer alone when it sits beside per-cell dimmers, whatever its name", async () => {
    expect(await flagged("cells")).to.deep.equal(["Dimmer"]);
  });

  it("flags a dimmer with a name in another language, and never its fine channel", async () => {
    expect(await flagged("fr")).to.deep.equal(["Gradateur"]);
  });

  it("flags every coarse dimmer when none is declared the master (the editor then cannot tell which)", async () => {
    expect(await flagged("twins")).to.deep.equal(["Niveau A", "Niveau B"]);
  });
});
