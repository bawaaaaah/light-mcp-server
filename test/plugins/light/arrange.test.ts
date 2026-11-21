import { expect } from "chai";
import { arrangeAlong, mountHeight } from "../../../src/plugins/light/venue/arrange.js";
import { beamCrosses, landing, ZoneSchema } from "../../../src/plugins/light/venue/stage.js";

describe("placing fixtures along a zone", () => {
  const stage: [number, number][] = [[-4, 0], [4, 0], [4, 5], [-4, 5]];

  it("spreads them evenly along the edge asked, from jardin to cour or from the front to the back", () => {
    expect(arrangeAlong(stage, "front", 4)).to.deep.equal([{ x: -3, y: 0.3 }, { x: -1, y: 0.3 }, { x: 1, y: 0.3 }, { x: 3, y: 0.3 }]);
    expect(arrangeAlong(stage, "back", 2)).to.deep.equal([{ x: -2, y: 4.7 }, { x: 2, y: 4.7 }]);
    expect(arrangeAlong(stage, "middle", 1)).to.deep.equal([{ x: 0, y: 2.5 }]);
    expect(arrangeAlong(stage, "houseLeft", 2)).to.deep.equal([{ x: -3.7, y: 1.3 }, { x: -3.7, y: 3.8 }]);
    expect(arrangeAlong(stage, "houseRight", 1, 0)).to.deep.equal([{ x: 4, y: 2.5 }]);
  });

  it("stays inside a zone narrower than the inset, and gives each mount its height", () => {
    expect(arrangeAlong([[0, 0], [2, 0], [2, 0.4], [0, 0.4]], "front", 1)).to.deep.equal([{ x: 1, y: 0.2 }]);
    expect([mountHeight("truss"), mountHeight("stand"), mountHeight("wall"), mountHeight(undefined)]).to.deep.equal([5, 1.8, 3, 0.3]);
  });

  const floorZone = (id: string, left: number, right: number, floorHeight: number) =>
    ZoneSchema.parse({ id, name: id, polygon: [[left, -1], [right, -1], [right, 1], [left, 1]], floorHeight });
  const origin = { x: 0, y: 0, z: 3 };
  const slope = { x: 0.8, y: 0, z: -0.6 };

  it("stops an inclined beam on the first overlapping floor at its own height in either zone order", () => {
    const base = floorZone("stage", 0, 5, 0);
    const lower = floorZone("step", 0, 5, 0.3);
    const riser = floorZone("riser", 3, 3.5, 0.6);
    for (const zones of [[base, lower, riser], [riser, lower, base]]) {
      expect(landing(origin, slope, zones)).to.deep.equal({ x: 3.2, y: 0, z: 0.6, floor: true });
    }
    // Only the ground intersection is inside this polygon; the beam clears the riser's top.
    expect(landing(origin, slope, [floorZone("riser", 3.9, 4.3, 0.6)])).to.deep.equal({ x: 4, y: 0, z: 0, floor: true });
  });

  it("includes all floor edges and corners and uses the actual outline inside its bounding box", () => {
    const riser = floorZone("riser", 0, 2, 0.6);
    const height = (x: number, y: number) => landing({ x, y, z: 3 }, { x: 0, y: 0, z: -1 }, [riser]).z;
    for (const [x, y] of [[0, 0], [2, 0], [1, -1], [1, 1], [0, -1], [2, 1]] as const) {
      expect(height(x, y)).to.equal(0.6);
    }
    // An edited polygon replaces its previous bounds, including when its zone ID is unchanged.
    riser.polygon = [[3, 0], [5, 0], [3, 2]];
    expect(height(3.5, 0.5)).to.equal(0.6);
    expect(height(4, 1 + Number.EPSILON)).to.equal(0.6);
    expect(height(4, 1.00001)).to.equal(0);
    expect(height(5, 2)).to.equal(0);
    expect(height(1, 0)).to.equal(0);
  });

  it("allows recessed floors inside their opening, and keeps the ordinary room floor outside it", () => {
    const pit = floorZone("pit", 3.7, 5, -0.6);
    const hit = landing(origin, slope, [pit]);
    expect(hit).to.include({ z: -0.6, floor: true });
    expect(hit.x).to.be.closeTo(4.8, 1e-12);
    expect(landing(origin, slope, [floorZone("pit", 4.7, 5, -0.6)])).to.deep.equal({ x: 4, y: 0, z: 0, floor: true });
  });

  it("keeps the two-metre direction at the reach limit and ignores a floor behind the fixture", () => {
    const down = { x: 0, y: 0, z: -1 };
    const high = { x: 1, y: 0, z: 20 };
    expect(landing(high, down, [])).to.deep.equal({ x: 1, y: 0, z: 18, floor: false });
    expect(landing(high, down, [floorZone("platform", 0, 2, 1)])).to.deep.equal({ x: 1, y: 0, z: 1, floor: true });
    expect(landing(origin, slope, [floorZone("overhead", -8, 8, 4)])).to.deep.equal({ x: 4, y: 0, z: 0, floor: true });
  });

  it("finds where a beam lands, and whether it crosses a zone up to head height", () => {
    const riser = ZoneSchema.parse({ id: "r", name: "R", polygon: [[0, 0], [2, 0], [2, 2], [0, 2]], floorHeight: 0.5 });
    const down = { x: 0, y: 0, z: -1 };
    expect(landing({ x: 1, y: 1, z: 5 }, down, [riser])).to.deep.equal({ x: 1, y: 1, z: 0.5, floor: true }); // on the riser's floor
    expect(landing({ x: 1, y: 1, z: 5 }, { x: 1, y: 0, z: 0 }, [riser])).to.include({ x: 3, floor: false }); // level: 2 m out
    const face = { x: 0, y: Math.SQRT1_2, z: -Math.SQRT1_2 };
    expect(beamCrosses({ x: 1, y: -2, z: 4 }, face, riser)).to.equal(true); // through it at head height
    expect(beamCrosses({ x: 5, y: 5, z: 4 }, down, riser)).to.equal(false); // straight down beside it
    expect(beamCrosses({ x: 1, y: -6, z: 0.5 }, { x: 0, y: -1, z: 0 }, riser)).to.equal(false); // away from it
  });
});
