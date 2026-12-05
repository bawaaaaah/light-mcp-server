import { expect } from "chai";
import { TOOLS_OPEN_MAX_SHARE, toolsOpen, toolsStartOpen } from "../web/src/edit-tools.js";

describe("dashboard edit tools: open or folded", () => {
  it("on a touch screen, starts folded when the tools would take more than 40 % of the window's height", () => {
    expect(TOOLS_OPEN_MAX_SHARE).to.equal(0.4);
    expect(toolsStartOpen(true, 540, 1180)).to.equal(false); // an iPad upright: about half the window
    expect(toolsStartOpen(true, 480, 820)).to.equal(false); // an iPad sideways
    expect(toolsStartOpen(true, 300, 1366)).to.equal(true); // a tall tablet with a short palette
  });

  it("on a computer, always starts open, however short the window", () => {
    expect(toolsStartOpen(false, 480, 600)).to.equal(true);
    expect(toolsStartOpen(false, 900, 600)).to.equal(true);
  });

  it("keeps them open at the limit, folded just above it", () => {
    expect(toolsStartOpen(true, 400, 1000)).to.equal(true);
    expect(toolsStartOpen(true, 401, 1000)).to.equal(false);
  });

  it("keeps them open in a window with no height yet", () => {
    expect(toolsStartOpen(true, 500, 0)).to.equal(true);
    expect(toolsStartOpen(true, 500, Number.NaN)).to.equal(true);
  });

  it("follows the choice kept on the device over what the window decided", () => {
    expect(toolsOpen(null, false)).to.equal(false);
    expect(toolsOpen(null, true)).to.equal(true);
    expect(toolsOpen(true, false)).to.equal(true);
    expect(toolsOpen(false, true)).to.equal(false);
  });
});
