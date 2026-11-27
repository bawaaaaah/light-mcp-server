import { expect } from "chai";
import { directAccount, drawerTaps, GROUPS, NARROW_MAX_WIDTH, NARROW_QUERY, PAGES, settleDrawer, swipeClosesDrawer } from "../web/src/nav.js";

describe("page drawer", () => {
  it("lists the fourteen pages once, in five groups", () => {
    expect(GROUPS.length).to.equal(5);
    expect(PAGES.length).to.equal(14);
    expect(new Set(PAGES).size).to.equal(14);
  });
  it("writes its threshold once", () => {
    expect(NARROW_QUERY).to.equal(`(max-width: ${NARROW_MAX_WIDTH}px)`);
  });
  it("is closed for good when the screen turns wide, so a later portrait does not reopen it", () => {
    expect(settleDrawer(true, true)).to.equal(true);
    expect(settleDrawer(true, false)).to.equal(false);
    // the state a rotation to wide then back to narrow starts from
    expect(settleDrawer(settleDrawer(true, false), true)).to.equal(false);
    expect(settleDrawer(false, true)).to.equal(false);
  });
  it("closes on a clear swipe to the left only", () => {
    expect(swipeClosesDrawer(-120, 10)).to.equal(true);
    expect(swipeClosesDrawer(-59, 0)).to.equal(false);
    expect(swipeClosesDrawer(120, 0)).to.equal(false);
    expect(swipeClosesDrawer(-100, 80)).to.equal(false);
  });
  it("a volunteer (Live and account) has a direct account button instead of ☰", () => {
    expect(directAccount(["live", "account"])).to.equal(true);
    expect(directAccount(["account"])).to.equal(true);
    expect(directAccount(PAGES)).to.equal(false);
    expect(directAccount(["live", "songs", "account"])).to.equal(false);
    expect(directAccount(["live"])).to.equal(false);
  });
  it("counts taps: one back to the Live, two through ☰, one to a direct account", () => {
    expect(drawerTaps(PAGES, "midi", "live")).to.equal(2);
    expect(drawerTaps(PAGES, "live", "midi")).to.equal(1);
    expect(drawerTaps(PAGES, "midi", "midi")).to.equal(0);
    expect(drawerTaps(["live", "account"], "account", "live")).to.equal(1);
  });
});
