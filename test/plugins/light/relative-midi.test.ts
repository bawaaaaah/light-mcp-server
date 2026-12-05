import { expect } from "chai";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { MappingSchema, MidiMapper } from "../../../src/plugins/light/midi/mapping.js";
import { parseMidi } from "../../../src/plugins/light/midi/parse.js";
import { DEFAULT_RELATIVE_STEP, type RelativeCcEncoding } from "../../../src/plugins/light/midi/relative-cc.js";
import { FakeClock } from "./ticker-clock.js";

const port = "Web MIDI · Encoder";
const axis = (encoding: RelativeCcEncoding) => ({
  id: "pan",
  input: { type: "cc", channel: 2, number: 17, port, exactPort: true, encoding },
  mode: "trigger",
  on: { command: "position.nudge", args: { fixtures: ["spot"] } },
  levelArg: "pan",
  feedback: "position-cc",
});
const bytes = (value: number) => [0xb1, 17, value];

describe("relative pan/tilt CCs", () => {
  const encodings = [
    { encoding: "relative-twos", neutral: [0, 64], positive: 3, negative: 125 },
    { encoding: "relative-offset", neutral: [64], positive: 67, negative: 61 },
    { encoding: "relative-signbit", neutral: [0, 64], positive: 3, negative: 67 },
  ] as const;

  for (const { encoding, neutral, positive, negative } of encodings) {
    it(`decodes ${encoding} once per detent, with no neutral movement or optimistic feedback`, () => {
      const mapper = new MidiMapper();
      mapper.setMappings([MappingSchema.parse(axis(encoding))]);
      const messages = [...neutral, positive, positive, negative];
      const outputs = messages.map((value) => mapper.handle(parseMidi(bytes(value)), port));
      expect(outputs.flatMap((output) => output.feedback)).to.deep.equal([]);
      expect(outputs.flatMap((output) => output.calls).map((call) => call.args.pan)).to.deep.equal(
        [3, 3, -3].map((steps) => steps * DEFAULT_RELATIVE_STEP),
      );
      expect(mapper.handle(parseMidi(bytes(positive)), `${port} 2`).calls).to.deep.equal([]);
    });
  }

  it("filters each relayed CC against the server's current mappings", () => {
    const relative = axis("relative-offset");
    const absolute = { ...relative, id: "absolute", input: { ...relative.input, encoding: undefined }, feedback: "none", on: { command: "position.set", args: { fixtures: ["other"] } } };
    const mapper = new MidiMapper();
    mapper.setMappings([MappingSchema.parse(relative), MappingSchema.parse(absolute)]);
    const msg = parseMidi(bytes(65));
    expect(mapper.handle(msg, port).calls.map((call) => call.command)).to.deep.equal(["position.nudge", "position.set"]);
    expect(mapper.handle(msg, port, undefined, "relative").calls.map((call) => call.command)).to.deep.equal(["position.nudge"]);
    expect(mapper.handle(msg, port, undefined, "absolute").calls.map((call) => call.command)).to.deep.equal(["position.set"]);
    mapper.setMappings([MappingSchema.parse(absolute)]);
    expect(mapper.handle(msg, port, undefined, "relative").calls).to.deep.equal([]);
  });

  it("rejects incompatible command, mode, scale or output for relative CCs", () => {
    const mapping = axis("relative-twos");
    for (const invalid of [
      { ...mapping, on: { ...mapping.on, command: "position.set" } },
      { ...mapping, input: { ...mapping.input, type: "note" } },
      { ...mapping, mode: "momentary" },
      { ...mapping, threshold: 2 },
      { ...mapping, feedback: "cc" },
      { ...mapping, scale: { step: 0 } },
      { ...mapping, scale: { step: 1.01 } },
      { ...mapping, on: { ...mapping.on, args: { fixtures: ["spot", "other"] } } },
    ]) expect(MappingSchema.safeParse(invalid).success).to.equal(false);
  });

  it("uses the last guarded output, accumulates a relayed burst, and respects locks and rights", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "light-relative-midi-"));
    const definitions = join(dataRoot, "fixtures");
    mkdirSync(definitions);
    const xml = readFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), "utf8");
    writeFileSync(join(definitions, "spot.qxf"), xml.replace("</FixtureDefinition>", '<Mode Name="Pan only"><Channel Number="0">Pan</Channel></Mode></FixtureDefinition>'));
    const clock = new FakeClock();
    const config = { universes: 1, output: { routes: [] }, discovery: false, osc: { enabled: false }, os2l: { enabled: false } };
    const plugin = new LightPlugin({
      eventBus: new EventBus(), config: { get: () => config, set: async () => undefined },
      dataRoot, midiNative: null, serial: null, tickerClock: clock, now: () => clock.now(),
    });
    const feedback: number[][] = [];
    Object.defineProperty(plugin.hub, "feedbackGeneration", { get: () => 1 });
    plugin.hub.sendFeedback = (batch) => { feedback.push(...batch); };
    const run = (name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext());
    const mapping = { ...axis("relative-offset"), scale: { step: 0.02 } };
    try {
      plugin.venue.fixtures.put({ id: "spot", name: "Spot", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 1 });
      plugin.venue.fixtures.put({ id: "one-axis", name: "One axis", manufacturer: "Test", model: "Spot 7", mode: "Pan only", universe: 1, address: 15, orientation: { swapPanTilt: true } });
      const midiConfig = { origin: "ui" as const, can: (right: string) => right === "midi:configure" };
      for (const denied of [mapping, { ...mapping, input: { ...mapping.input, encoding: undefined }, on: { command: "look.stopall" }, off: mapping.on, feedback: "none" }]) {
        try {
          await plugin.commands.invoke("midi.mapping.put", { mapping: denied }, midiConfig);
          expect.fail("the position right is required");
        } catch (error) {
          expect(error).to.have.property("code", "forbidden");
        }
      }
      await run("midi.mapping.put", { mapping });
      try {
        await run("position.nudge", { fixtures: ["spot"], pan: 0.02 });
        expect.fail("a first nudge needs a rendered position");
      } catch (error) {
        expect(error).to.have.property("code", "failed");
      }
      expect(plugin.runtime.manualPosition("spot")).to.equal(undefined);
      plugin.engine.start();
      plugin.engine.park(1, 1, 0x60);
      plugin.engine.requestFrame();
      clock.advance(80);
      const before = plugin.runtime.sentPosition("spot");
      expect(before?.pan).to.be.closeTo(0.375, 0.005);
      expect(plugin.runtime.manualPosition("spot")).to.equal(undefined);
      const candidate = new Uint8Array(512);
      candidate[0] = 0xc0;
      candidate[2] = 0x80;
      plugin.runtime.guard([candidate]);
      expect(plugin.runtime.sentPosition("spot")?.pan).to.be.closeTo(0.75, 0.005);
      await run("midi.in", { port, messages: [
        { bytes: bytes(64) },
        { bytes: bytes(65) },
        { bytes: bytes(65), ccScope: "relative" },
        { bytes: bytes(65), ccScope: "relative" },
        { bytes: bytes(65), ccScope: "absolute" },
      ] });
      expect(plugin.runtime.manualPosition("spot")?.pan).to.be.closeTo((before?.pan ?? 0) + 0.06, 1e-10);
      expect(plugin.runtime.manualPosition("spot")?.tilt).to.equal(before?.tilt);
      expect(plugin.runtime.motionStatus().get("spot")?.tilt.layer).not.to.equal("manual");
      expect(feedback.length).to.be.greaterThan(0);
      expect(feedback.at(-1)).to.deep.equal(bytes(Math.round((before?.pan ?? 0) * 127)));

      await run("position.nudge", { fixtures: ["one-axis"], tilt: 0.1 });
      expect(plugin.runtime.manualPosition("one-axis")?.tilt).to.be.closeTo(0.6, 0.005);
      try {
        await run("position.nudge", { fixtures: ["one-axis"], pan: 0.1 });
        expect.fail("the swapped fixture has no logical pan");
      } catch (error) {
        expect(error).to.have.property("code", "failed");
      }

      await run("position.nudge", { fixtures: ["spot"], pan: 1 });
      expect(plugin.runtime.manualPosition("spot")?.pan).to.equal(1);
      await run("position.nudge", { fixtures: ["spot"], pan: -2 });
      expect(plugin.runtime.manualPosition("spot")?.pan).to.equal(0);
      await run("motion.freeze", { fixtures: ["spot"], level: "hard" });
      await run("midi.in", { port, bytes: bytes(65) });
      expect(plugin.runtime.manualPosition("spot")?.pan).to.equal(0);
      await run("motion.unfreeze", { fixtures: ["spot"] });
      expect(plugin.runtime.manualPosition("spot")?.pan).to.equal(0);
    } finally {
      await plugin.engine.stop();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });
});
