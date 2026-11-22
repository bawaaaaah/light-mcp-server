import { expect } from "chai";
import { actionOf, build, newMapping, positionAxisOf } from "../web/src/mappingActions.js";

/**
 * A named position played from MIDI (T32, lot 4; docs/specs/ui-dashboards.md, « Position nommée »): the mapping the
 * widget's « Apprendre » and the mapping editor build recalls the position, in « Déclencher » whatever the mode asked
 * (a recall has nothing to switch off), and is read back as the same action and position.
 */
describe("named position as a MIDI action (T32)", () => {
  it("builds position.preset.go in trigger mode, without an off command, and reads it back", () => {
    const m = build({ ...newMapping(), mode: "latch" }, "position", "avant-scene");
    expect(m.on).to.deep.equal({ command: "position.preset.go", args: { id: "avant-scene" } });
    expect(m.off).to.equal(undefined);
    expect(m.mode).to.equal("trigger");
    expect(actionOf(m)).to.deep.equal({ action: "position", target: "avant-scene" });
  });
});

describe("absolute Pan/Tilt MIDI mappings (T9)", () => {
  it("reads back a single CC axis without changing the input", () => {
    const input = { type: "cc", number: 48, channel: 2, port: "Test pad", exactPort: true } as const;
    const mapping = build({ ...newMapping(), input }, "pan", "spot");
    expect(actionOf(mapping)).to.deep.equal({ action: "pan", target: "spot" });
    expect(build(mapping, "pan", "spot").input).to.deep.equal(input);
  });

  it("gives a converted fader the full axis range", () => {
    const fader = build({ ...newMapping(), scale: { outMax: 0.5 }, pickup: true }, "fader", "level");
    const axis = build(fader, "tilt", "spot");
    expect(axis.scale).to.equal(undefined);
    expect(axis.pickup).to.equal(false);
    expect(positionAxisOf(axis)).to.deep.equal({ action: "tilt", target: "spot" });
  });

  it("keeps an existing combined or custom position command out of the absolute editor", () => {
    const mapping = build(newMapping(), "pan", "spot");
    for (const legacy of [
      { ...mapping, input: { ...mapping.input, type: "pitchbend" as const } },
      { ...mapping, on: { ...mapping.on, args: { fixtures: ["spot"], tilt: 0.74 } } },
      { ...mapping, off: { command: "position.release", args: { fixtures: ["spot"] } } },
      { ...mapping, feedback: "cc" as const },
      { ...mapping, threshold: 64 },
      { ...mapping, scale: { outMax: 0.7 } },
    ]) {
      expect(positionAxisOf(legacy)).to.equal(undefined);
    }
  });
});
