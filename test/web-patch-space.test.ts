import { expect } from "chai";
import { firstFreeAddress, overlapping, type PatchSpan } from "../web/src/patch-space.js";

const f = (id: string, universe: number, address: number, channels?: number): PatchSpan => ({ id, name: id, universe, address, ...(channels ? { channels } : {}) });

describe("patch space (the first free address and the overlaps of a new fixture)", () => {
  it("proposes address 1 in an empty universe, and skips what is patched", () => {
    expect(firstFreeAddress([], 1, 6)).to.equal(1);
    expect(firstFreeAddress([f("bar", 1, 1, 15)], 1, 6)).to.equal(16);
    expect(firstFreeAddress([f("bar", 1, 1, 15), f("spot", 2, 1, 10)], 2, 6)).to.equal(11);
  });
  it("fills a gap that is wide enough, and not one that is too narrow", () => {
    const patch = [f("a", 1, 1, 10), f("b", 1, 20, 10)];
    expect(firstFreeAddress(patch, 1, 9)).to.equal(11);
    expect(firstFreeAddress(patch, 1, 10)).to.equal(30);
  });
  it("counts a fixture without a definition as one channel, and gives up past 512", () => {
    expect(firstFreeAddress([f("x", 1, 1)], 1, 3)).to.equal(2);
    expect(firstFreeAddress([f("a", 1, 1, 510)], 1, 6)).to.equal(undefined);
  });
  it("names the fixtures a run would overlap, in its universe only", () => {
    const patch = [f("bar", 1, 1, 15), f("far", 1, 100, 5), f("other", 2, 1, 15)];
    expect(overlapping(patch, 1, 1, 6).map((x) => x.id)).to.deep.equal(["bar"]);
    expect(overlapping(patch, 1, 15, 2).map((x) => x.id)).to.deep.equal(["bar"]);
    expect(overlapping(patch, 1, 16, 84)).to.deep.equal([]);
    expect(overlapping(patch, 1, 16, 85).map((x) => x.id)).to.deep.equal(["far"]);
  });
});
