import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { MappingSchema } from "../../../src/plugins/light/midi/mapping.js";
import { FakeClock } from "./ticker-clock.js";

const mapping = {
  id: "pan",
  input: { type: "cc", channel: 2, number: 17 },
  on: { command: "position.set", args: { fixtures: ["spot"] } },
  levelArg: "pan",
  feedback: "position-cc",
};

describe("position MIDI feedback", () => {
  it("accepts only the absolute single-fixture axis for feedback from rendered frames", () => {
    expect(MappingSchema.safeParse(mapping).success).to.equal(true);
    expect(MappingSchema.safeParse({ ...mapping, input: { ...mapping.input, type: "note" } }).success).to.equal(false);
    expect(MappingSchema.safeParse({ ...mapping, on: { ...mapping.on, args: { fixtures: ["spot", "other"] } } }).success).to.equal(false);
    expect(MappingSchema.safeParse({ ...mapping, scale: { outMin: 0.2 } }).success).to.equal(false);
  });

  it("reads the published logical position, coalesces changes and resends after reconnection and standby", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "light-midi-position-"));
    const definitions = join(dataRoot, "fixtures");
    mkdirSync(definitions);
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(definitions, "spot.qxf"));
    const clock = new FakeClock();
    const config = { universes: 2, output: { routes: [] }, discovery: false, osc: { enabled: false }, os2l: { enabled: false } };
    const plugin = new LightPlugin({
      eventBus: new EventBus(), config: { get: () => config, set: async () => undefined },
      dataRoot, midiNative: null, serial: null, tickerClock: clock, now: () => clock.now(),
    });
    let generation: number | undefined = 1;
    const sent: number[][] = [];
    Object.defineProperty(plugin.hub, "feedbackGeneration", { get: () => generation });
    plugin.hub.sendFeedback = (messages) => { sent.push(...messages); };
    const run = (name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext());
    const advance = (): void => clock.advance(85);
    try {
      plugin.venue.fixtures.put({ id: "spot", name: "Spot", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 42, orientation: { invertPan: true, swapPanTilt: true } });
      await run("midi.mapping.put", { mapping });
      const shared = { ...mapping, id: "tilt", input: { ...mapping.input, port: "Other controller" }, levelArg: "tilt" };
      try {
        await run("midi.mapping.put", { mapping: shared });
        expect.fail("expected the shared output CC to be rejected");
      } catch (error) {
        expect(error).to.have.property("code", "invalid");
        expect((error as Error).message).to.match(/canal 2/);
      }
      await run("midi.mapping.put", { mapping: { ...shared, feedback: "none" } });
      try {
        await run("midi.mapping.put", { mapping: { ...shared, feedback: "cc" } });
        expect.fail("expected a legacy CC feedback collision to be rejected");
      } catch (error) {
        expect(error).to.have.property("code", "invalid");
      }
      await run("midi.mapping.delete", { id: shared.id });
      await run("position.set", { fixtures: ["spot"], pan: 0.25 });
      expect(sent).to.deep.equal([]);
      plugin.engine.start();
      clock.advance(0);
      expect(sent).to.deep.equal([[0xb1, 17, 32]]);

      plugin.engine.park(2, 44, 0x20);
      plugin.engine.requestFrame();
      clock.advance(10);
      expect(sent).to.have.length(1);
      plugin.engine.park(2, 44, 0x80);
      plugin.engine.park(2, 45, 0x80);
      await run("midi.in", { port: "Web MIDI · Test", bytes: [0xb1, 17, 120] });
      expect(sent).to.have.length(1);
      advance();
      expect(sent).to.deep.equal([[0xb1, 17, 32], [0xb1, 17, 63]]);
      advance();
      expect(sent).to.have.length(2);

      generation = undefined;
      advance();
      expect(sent).to.have.length(2);
      generation = 2;
      advance();
      expect(sent.at(-1)).to.deep.equal([0xb1, 17, 63]);
      expect(sent).to.have.length(3);

      await run("output.standby", { on: true });
      plugin.engine.park(2, 44, 0x40);
      advance();
      expect(sent).to.have.length(3);
      await run("output.standby", { on: false });
      advance();
      expect(sent.at(-1)).to.deep.equal([0xb1, 17, 95]);
      expect(sent).to.have.length(4);

      await run("midi.mapping.put", { mapping: { ...mapping, input: { ...mapping.input, number: 18 } } });
      advance();
      expect(sent.at(-1)).to.deep.equal([0xb1, 18, 95]);
      // A file restored outside midi.mapping.put cannot publish conflicting position returns.
      plugin.mapper.setMappings([MappingSchema.parse(mapping), MappingSchema.parse(shared)]);
      plugin.engine.park(2, 44, 0x10);
      advance();
      expect(sent).to.have.length(5);
      await run("midi.mapping.delete", { id: mapping.id });
      plugin.engine.park(2, 44, 0x02);
      advance();
      expect(sent).to.have.length(5);
    } finally {
      await plugin.engine.stop();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
