import { expect } from "chai";
import { mappingEditorChanged, newMapping, type MappingEditorState } from "../web/src/mappingActions.js";

describe("mappingEditorChanged: what the close guard of the mapping editor compares", () => {
  const opened: MappingEditorState = { m: newMapping(), action: "look", target: "a", colourGroup: "", stepPercent: "", range: "upper" };
  const axis: MappingEditorState = { ...opened, action: "pan", target: "spot", m: { ...newMapping(), input: { type: "cc", channel: 1, number: 20, encoding: "relative-twos" } } };

  it("is false for the state itself", () => {
    expect(mappingEditorChanged(opened, opened)).to.equal(false);
    expect(mappingEditorChanged({ ...opened, m: { ...opened.m } }, opened)).to.equal(false);
  });

  it("is true when any field the editor holds changes: the draft, the action, the target, the group, the step, the range", () => {
    expect(mappingEditorChanged({ ...opened, m: { ...opened.m, label: "x" } }, opened), "label").to.equal(true);
    expect(mappingEditorChanged({ ...opened, m: { ...opened.m, input: { ...opened.m.input, number: 37 } } }, opened), "number").to.equal(true);
    expect(mappingEditorChanged({ ...opened, action: "dca" }, opened), "action").to.equal(true);
    expect(mappingEditorChanged({ ...opened, target: "b" }, opened), "target").to.equal(true);
    expect(mappingEditorChanged({ ...opened, colourGroup: "g" }, opened), "colourGroup").to.equal(true);
    expect(mappingEditorChanged({ ...axis, stepPercent: "5" }, axis), "stepPercent").to.equal(true);
    expect(mappingEditorChanged({ ...opened, range: "full" }, opened), "range").to.equal(true);
  });

  it("reads an absent threshold as 0 and an absent encoding as absolute: what the fields show is no change", () => {
    expect(mappingEditorChanged({ ...opened, m: { ...opened.m, threshold: 0 } }, opened)).to.equal(false);
    expect(mappingEditorChanged({ ...opened, m: { ...opened.m, input: { ...opened.m.input, encoding: "absolute" } } }, opened)).to.equal(false);
    expect(mappingEditorChanged({ ...opened, m: { ...opened.m, threshold: 5 } }, opened)).to.equal(true);
  });

  it("ignores a typed step unless the axis is relative (typed, then the encoding put back on absolute), as a save does", () => {
    const absolute = { ...axis, m: { ...axis.m, input: { ...axis.m.input, encoding: "absolute" as const } } };
    expect(mappingEditorChanged({ ...absolute, stepPercent: "5" }, absolute)).to.equal(false);
    expect(mappingEditorChanged({ ...axis, stepPercent: "5" }, axis)).to.equal(true);
    // a relative axis opened with its step: the same step is no change
    expect(mappingEditorChanged({ ...axis, stepPercent: "5" }, { ...axis, stepPercent: "5" })).to.equal(false);
  });
});
