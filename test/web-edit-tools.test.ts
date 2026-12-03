import { expect } from "chai";
import { TOOLS_OPEN_MAX_SHARE, toolsOpen, toolsStartOpen } from "../web/src/edit-tools.js";

describe("dashboard edit tools: open or folded", () => {
  it("starts folded when the tools would take more than 40 % of the window's height", () => {
    expect(TOOLS_OPEN_MAX_SHARE).to.equal(0.4);
    expect(toolsStartOpen(540, 1180)).to.equal(false); // an iPad upright: half the window
    expect(toolsStartOpen(480, 820)).to.equal(false); // an iPad sideways
    expect(toolsStartOpen(327, 900)).to.equal(true); // a desktop window of 1440 x 900, a few looks: about 36 %
  });

  it("keeps them open at the limit, folded just above it", () => {
    expect(toolsStartOpen(400, 1000)).to.equal(true);
    expect(toolsStartOpen(401, 1000)).to.equal(false);
  });

  it("keeps them open in a window with no height yet", () => {
    expect(toolsStartOpen(500, 0)).to.equal(true);
    expect(toolsStartOpen(500, Number.NaN)).to.equal(true);
  });

  it("follows the choice kept on the device over what the window decided", () => {
    expect(toolsOpen(null, false)).to.equal(false);
    expect(toolsOpen(null, true)).to.equal(true);
    expect(toolsOpen(true, false)).to.equal(true);
    expect(toolsOpen(false, true)).to.equal(false);
  });
});
