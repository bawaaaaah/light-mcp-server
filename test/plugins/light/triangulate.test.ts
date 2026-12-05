import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { expect } from "chai";
import { aimAt, calibrate } from "../../../src/plugins/light/venue/aim.js";
import type { Point3 } from "../../../src/plugins/light/venue/target-aim.js";
import { surveyCoverage, triangulate, type Survey, type SurveyHead, type SurveySolution } from "../../../src/plugins/light/venue/triangulate.js";

const xyz = (x: number, y: number, z: number): Point3 => ({ x, y, z });
const distance = (a: Point3, b: Point3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const marks = [xyz(-2, 0, 0), xyz(2.5, 1, 0), xyz(0, 4, 0), xyz(-1, 1.5, 1.2), xyz(1, -1, 1.7)];
const heads = [xyz(-3, 2, 4), xyz(2, 2, 3), xyz(1, -2, 3.5)].map((position, i) => ({
  id: `H${i}`, position, hung: i !== 1, yaw: [20, -44, 96][i], tiltOffset: [3, 5, -2][i], panOffset: [2, 0, -4][i],
  panMax: 540, tiltMax: 360, invertPan: i === 1, invertTilt: i === 2, swapPanTilt: i === 2, solveTilt: true,
}));

function survey(noise = 0, targets = marks, rig = heads): Survey {
  return {
    fixtures: rig.map((h, i) => ({ ...h, yaw: h.yaw + (i ? 8 : 0), tiltOffset: 0,
      position: i ? xyz(h.position.x + 0.4, h.position.y - 0.6, h.position.z + 0.3) : h.position })),
    reference: "H0", scale: { kind: "height", fixture: "H0", metres: 4 },
    points: targets.map((p, j) => ({
      id: `P${j}`, ...(p.z === 0 ? { floorZ: 0 } : {}),
      sights: rig.map((h, i) => {
        const held = aimAt(h, p);
        if ("error" in held) throw new Error(held.error);
        let pan = held.pan + noise * Math.cos(3 * i + j) / h.panMax;
        let tilt = held.tilt + noise * Math.sin(2 * j + i) / h.tiltMax;
        if (h.invertPan) pan = 1 - pan;
        if (h.invertTilt) tilt = 1 - tilt;
        if (h.swapPanTilt) [pan, tilt] = [tilt, pan];
        return { fixture: h.id, pan, tilt };
      }),
    })),
  };
}

function solve(s: Survey): SurveySolution {
  const result = triangulate(s);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result;
}

describe("shared-sighting triangulation", () => {
  it("recovers three perturbed poses and unknown tilt offsets with half-degree aiming noise", () => {
    const result = solve(survey(0.5));
    expect(result.units).to.equal("metres");
    for (const [i, h] of result.fixtures.entries()) {
      expect(distance(h.position, heads[i].position)).to.be.lessThan(0.1);
      expect(Math.abs(h.yaw - heads[i].yaw)).to.be.lessThan(1);
      expect(Math.abs(h.tiltOffset - heads[i].tiltOffset)).to.be.lessThan(1);
      expect(h.positionSigma).to.satisfy((sigma: number) => Number.isFinite(sigma) && (i ? sigma > 0 : sigma === 0));
    }
    expect(result.checkInversions).to.deep.equal([]);
  });

  it("scales the drawing about its centre when neither stage edge was sighted", () => {
    const s = survey();
    const centre = { x: 1, y: -2 };
    const drawn = (p: Point3) => xyz(centre.x + (p.x - centre.x) / 2, centre.y + (p.y - centre.y) / 2, p.z);
    s.stageDrawing = { width: 4, centre };
    s.softFrame = true;
    s.scale = { kind: "stageWidth", metres: 8 };
    s.fixtures = heads.map(h => ({ ...h, position: drawn(h.position), positionPrior: { value: drawn(h.position), sigma: 1, zSigma: 0.5 }, yawPrior: { value: h.yaw, sigma: 30 } }));
    s.points = s.points.map((p, i) => ({ ...p, positionPrior: { value: drawn(marks[i]), sigma: 0.3 } }));
    for (const [i, h] of solve(s).fixtures.entries()) expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
  });

  it("calibrates the reported eye-placement uncertainties on 200 independently perturbed scenes", function () {
    this.timeout(60_000);
    let seed = 0x395784db;
    const uniform = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) + 0.5) / 2 ** 32;
    const gaussian = () => Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
    const corners = [xyz(-4, -3, 0), xyz(4, -3, 0), xyz(4, 3, 0), xyz(-4, 3, 0)];
    const errors: number[] = [];
    let covered = 0;
    for (let trial = 0; trial < 200; trial++) {
      const rig = heads.map(h => ({ ...h, position: xyz(h.position.x + uniform() - 0.5, h.position.y + uniform() - 0.5, h.position.z + uniform() - 0.5) }));
      const s = survey(0, corners, rig);
      s.softFrame = true;
      s.stageDrawing = { width: 8, centre: { x: 0, y: 0 }, edges: { left: "P0", right: "P1" } };
      s.scale = { kind: "stageWidth", metres: 8 + gaussian() * 0.16 };
      s.fixtures = rig.map(h => {
        const position = xyz(h.position.x + gaussian(), h.position.y + gaussian(), h.position.z + 0.5 * gaussian());
        const yaw = h.yaw + 25 * gaussian();
        return { ...h, position, yaw, tiltOffset: 0, positionPrior: { value: position, sigma: 1, zSigma: 0.5 }, yawPrior: { value: yaw, sigma: 30 } };
      });
      s.points = s.points.map((p, j) => ({
        ...p, positionPrior: { value: xyz(corners[j].x + 0.3 * gaussian(), corners[j].y + 0.3 * gaussian(), 0), sigma: 0.3 },
        sights: p.sights.map((sight, i) => {
          const h = rig[i];
          return { ...sight, pan: sight.pan + 0.5 * gaussian() / (h.swapPanTilt ? h.tiltMax : h.panMax),
            tilt: sight.tilt + 0.5 * gaussian() / (h.swapPanTilt ? h.panMax : h.tiltMax) };
        }),
      }));
      const fit = solve(s);
      // Rotate the inspected fixture to give each independent trial equal weight, including the reference.
      const checkedHead = trial % rig.length;
      const actual = rig[checkedHead].position;
      const estimate = fit.fixtures[checkedHead];
      errors.push(distance(estimate.position, actual));
      const planar = Math.hypot(estimate.position.x - actual.x, estimate.position.y - actual.y);
      if (planar <= 2 * estimate.uncertainty.xy && Math.abs(estimate.position.z - actual.z) <= 2 * estimate.uncertainty.z) covered++;
    }
    expect(covered).to.be.at.least(180);
    expect(errors.sort((a, b) => a - b)[99]).to.be.lessThan(0.3);
  });

  it("agrees with guided calibration on fixture-frame observations when the pan offset is zero", () => {
    const s = survey();
    const h = heads[1];
    const known = calibrate(h, s.points.map((p, j) => ({ ...p.sights[1], target: marks[j] })));
    if ("error" in known) throw new Error(known.error);
    const result = solve(s).fixtures[1];
    expect(result.yaw).to.be.closeTo(known.yaw, 0.1);
    expect(result.tiltOffset).to.be.closeTo(known.tiltOffset, 0.1);
  });

  it("keeps measured tilts and solves an occluded unplaced fixture", () => {
    const s = survey();
    s.fixtures = s.fixtures.map((h, i): SurveyHead => ({ ...h, position: i === 1 ? undefined : h.position, solveTilt: false, tiltOffset: heads[i].tiltOffset }));
    s.points = s.points.map((p, j) => ({ ...p, sights: j < 2 ? p.sights.filter((_, i) => i !== j) : p.sights }));
    const result = solve(s);
    for (const [i, h] of result.fixtures.entries()) {
      expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
      expect(h.tiltOffset).to.equal(heads[i].tiltOffset);
    }
  });

  it("sets scale by fixture or mark distance including when no floor is known", () => {
    for (const between of ["fixtures", "points"] as const) {
      const s = survey();
      s.points = s.points.map(({ floorZ: _floor, ...p }) => p);
      const positions = between === "fixtures" ? heads.map(h => h.position) : marks;
      const ids = between === "fixtures" ? ["H0", "H1"] : ["P0", "P1"];
      s.scale = { kind: "distance", between, a: ids[0], b: ids[1], metres: distance(positions[0], positions[1]) };
      const result = solve(s);
      expect(result.units).to.equal("metres");
      for (const [i, h] of result.fixtures.entries()) expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
    }
  });

  it("reports relative distance ratios with and without floor marks", () => {
    for (const withFloor of [false, true]) {
      const s = survey();
      s.scale = { kind: "relative" };
      if (!withFloor) s.points = s.points.map(({ floorZ: _floor, ...p }) => p);
      const result = solve(s);
      const ratio = (p: Point3[]) => distance(p[1], p[2]) / distance(p[0], p[1]);
      expect(result.units).to.equal("relative");
      expect(ratio(result.fixtures.map(h => h.position))).to.be.closeTo(ratio(heads.map(h => h.position)), 0.02);
    }
  });

  it("sets relative scale by a baseline when the reference pivot is level with the floor marks", () => {
    const rig = heads.map((h, i) => i === 0 ? { ...h, position: { ...h.position, z: 0 } } : h);
    const s = survey(0, marks, rig);
    s.scale = { kind: "relative" };
    const result = solve(s);
    const baseline = distance(rig[0].position, rig[1].position);
    expect(distance(result.fixtures[0].position, result.fixtures[1].position)).to.be.closeTo(1, 1e-9);
    for (const [i, h] of result.fixtures.entries()) {
      expect(h.position.x).to.be.closeTo((rig[i].position.x - rig[0].position.x) / baseline, 0.001);
      expect(h.position.y).to.be.closeTo((rig[i].position.y - rig[0].position.y) / baseline, 0.001);
      expect(h.position.z).to.be.closeTo(rig[i].position.z / baseline, 0.001);
    }
  });

  it("allows a relative head below an elevated platform used as the common floor plane", () => {
    const rig = heads.map((h, i) => i === 0 ? { ...h, position: { ...h.position, z: 0 } } : h);
    const targets = marks.map(p => ({ ...p, z: p.z + 1 }));
    const s = survey(0, targets, rig);
    s.scale = { kind: "relative" };
    s.points = s.points.map((p, i) => i < 3 ? { ...p, floorZ: 1 } : p);
    expect(solve(s).fixtures[0].position.z).to.be.closeTo(-1 / distance(rig[0].position, rig[1].position), 0.001);
  });

  it("uses a strictly vertical baseline between two marks at specified heights", () => {
    const positions = [...marks];
    positions[3] = { ...marks[0], z: 1.2 };
    const s = survey(0, positions);
    s.points = s.points.map((p, i) => i === 3 ? { ...p, floorZ: positions[i].z } : p);
    s.scale = { kind: "distance", between: "points", a: "P3", b: "P0", metres: 1.2 };
    expect(surveyCoverage(s).parameters).to.equal(21);
    const result = solve(s);
    expect(result.points[0].position.x).to.equal(result.points[3].position.x);
    expect(result.points[0].position.y).to.equal(result.points[3].position.y);
    for (const [i, h] of result.fixtures.entries()) expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
  });

  it("reports a locally undersighted head even when the global equation count is sufficient", () => {
    const s = survey();
    s.points = s.points.map((p, i) => ({ ...p, knownPosition: marks[i], sights: i === 4 ? p.sights : p.sights.slice(0, 2) }));
    const coverage = surveyCoverage(s);
    expect(2 * coverage.observations).to.be.greaterThan(coverage.parameters);
    expect(coverage.underseenFixtures).to.deep.equal([{ fixture: "H2", sights: 1, missingSights: 2 }]);
    expect(triangulate(s)).to.deep.equal({ ok: false, reason: "coverage", coverage });
  });

  it("excludes fixed reference axes and known mark positions from priors and uncertainty", () => {
    const s = survey();
    s.fixtures = s.fixtures.map((h, i) => i === 0 ? { ...h, solveTilt: false, tiltOffset: heads[i].tiltOffset } : h);
    const baseline = solve(s);
    const addPriors = (h: SurveyHead): SurveyHead => h.id === "H0" ? {
      ...h, positionPrior: { value: xyz(100, 200, 300), sigma: 0.001 }, yawPrior: { value: 180, sigma: 0.001 }, tiltPrior: { value: 90, sigma: 0.001 },
    } : h;
    expect(solve({ ...s, fixtures: s.fixtures.map(addPriors) })).to.deep.equal(baseline);
    s.points = s.points.slice(0, 1);
    expect(surveyCoverage({ ...s, fixtures: s.fixtures.map(addPriors) })).to.deep.equal(surveyCoverage(s));
    s.scale = { kind: "anchors" };
    s.points = survey().points.slice(0, 3).map((p, i) => ({ ...p, knownPosition: marks[i] }));
    const known = solve(s);
    s.points = s.points.map(p => ({ ...p, positionPrior: { value: xyz(100, 200, 300), sigma: 0.001 } }));
    expect(solve(s)).to.deep.equal(known);
  });

  it("uses measured objects in metres to recover the reference pose as well as unknown objects", () => {
    const s = survey();
    s.scale = { kind: "anchors" };
    s.fixtures = s.fixtures.map(h => ({ ...h, position: undefined, yaw: h.yaw + 20 }));
    s.points = s.points.map((p, i) => ({ ...p, floorZ: undefined, knownPosition: i < 3 ? marks[i] : undefined }));
    const result = solve(s);
    expect(result.units).to.equal("metres");
    for (const [i, h] of result.fixtures.entries()) {
      expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
      expect(h.yaw).to.be.closeTo(heads[i].yaw, 0.01);
      expect(h.positionSigma).to.be.greaterThan(0);
    }
    for (const [i, p] of result.points.entries()) expect(distance(p.position, marks[i])).to.be.lessThan(0.001);
    expect(triangulate({ ...s, points: s.points.map((p, i) => ({ ...p, knownPosition: i === 0 ? marks[i] : undefined })) })).to.have.property("reason", "insufficient-anchors");
  });

  it("uses one measured object to set translation alongside a fixture height or a measured distance", () => {
    const s = survey();
    s.points = s.points.map((p, i) => ({ ...p, floorZ: undefined, knownPosition: i === 0 ? marks[0] : undefined }));
    for (const scale of [s.scale, { kind: "distance", between: "points", a: "P1", b: "P0", metres: distance(marks[1], marks[0]) }] as const) {
      const result = solve({ ...s, scale });
      for (const [i, h] of result.fixtures.entries()) expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
    }
  });

  it("uses soft plan estimates with their own uncertainty and retains a weakly observed head's larger uncertainty", () => {
    const s = survey();
    s.fixtures = s.fixtures.map((h, i) => ({ ...h, positionPrior: { value: heads[i].position, sigma: 1 }, yawPrior: { value: heads[i].yaw, sigma: 20 } }));
    s.points = s.points.map((p, i) => i === 3 ? { ...p, positionPrior: { value: marks[i], sigma: 0.3 } } : p);
    const good = solve(s);
    s.points = s.points.map((p, i) => ({ ...p, sights: i < 2 ? p.sights.slice(0, 2) : p.sights }));
    const sparse = solve(s);
    expect(sparse.fixtures[2].positionSigma).to.be.greaterThan(good.fixtures[2].positionSigma);
  });

  it("requires an observed floor for a measured height and an anchor position", () => {
    const s = survey();
    expect(triangulate({ ...s, points: s.points.map(({ floorZ: _floor, ...p }) => p) })).to.deep.equal({ ok: false, reason: "height-needs-floor" });
    expect(triangulate({ ...s, fixtures: s.fixtures.map(h => ({ ...h, position: undefined })) })).to.deep.equal({ ok: false, reason: "reference-position" });
  });

  it("locates missing pairs, independent equation deficits and disconnected parts", () => {
    const s = survey();
    s.scale = { kind: "relative" };
    s.fixtures = s.fixtures.slice(0, 2);
    s.points = s.points.slice(0, 3).map((p, i) => ({ id: p.id, sights: p.sights.slice(0, i === 2 ? 1 : 2) }));
    const coverage = surveyCoverage(s);
    expect(coverage.parameters).to.equal(14);
    expect(coverage.additionalPoints).to.equal(2);
    expect(coverage.missingSights).to.equal(5);
    expect(coverage.underseen).to.deep.equal([{ point: "P2", fixtures: ["H0"] }]);
    expect(coverage.unseenPairs).to.deep.equal([{ point: "P2", fixture: "H1" }]);
    expect(triangulate(s)).to.deep.equal({ ok: false, reason: "coverage", coverage });
    s.points = s.points.map(p => ({ ...p, sights: p.sights.slice(0, 1) }));
    expect(surveyCoverage(s).connected).to.equal(false);
  });

  it("solves metric geometry from independent tape measurements while preserving a moving XYZ anchor", () => {
    const s = survey();
    s.scale = { kind: "anchors" };
    // No known XYZ marks: the relative XYZ between H1/H2 supplies the heading, one tape supplies another length.
    const a = heads[1].position;
    const b = heads[2].position;
    const offset = xyz(b.x - a.x, b.y - a.y, b.z - a.z);
    s.placements = [
      { fixture: "H2", anchor: { kind: "fixture", id: "H1" }, offset },
      { fixture: "H1", anchor: { kind: "fixture", id: "H0" }, metres: distance(heads[0].position, a) },
    ];
    s.fixtures = s.fixtures.map((h, i) => i === 0 ? { ...h, yaw: h.yaw + 15 } : h);
    const result = solve(s);
    expect(result.units).to.equal("metres");
    for (const [i, h] of result.fixtures.entries()) {
      expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
      expect(h.yaw).to.be.closeTo(heads[i].yaw, 0.01);
    }
    const [p, q] = result.fixtures.slice(1).map(h => h.position);
    expect(q.x - p.x).to.be.closeTo(offset.x, 1e-12);
    expect(q.y - p.y).to.be.closeTo(offset.y, 1e-12);
    expect(q.z - p.z).to.be.closeTo(offset.z, 1e-12);
  });

  it("uses two distance-only references independently, with no measured XYZ or floor", () => {
    const s = survey();
    s.scale = { kind: "anchors" };
    s.points = s.points.map(({ floorZ: _floor, ...p }) => p);
    s.placements = [
      { fixture: "H1", anchor: { kind: "fixture", id: "H0" }, metres: distance(heads[1].position, heads[0].position) },
      { fixture: "H2", anchor: { kind: "fixture", id: "H0" }, metres: distance(heads[2].position, heads[0].position) },
    ];
    for (const [i, h] of solve(s).fixtures.entries()) expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
    s.scale = { kind: "distance", between: "fixtures", a: "H2", b: "H0", metres: 100 };
    expect(triangulate(s)).to.have.property("reason", "inconsistent-controls");
    s.scale = { kind: "anchors" };
    s.placements = [...s.placements, { fixture: "H0", anchor: { kind: "fixture", id: "H2" }, metres: 2 }];
    expect(triangulate(s)).to.have.property("reason", "inconsistent-controls");
  });

  it("keeps the reference heading when a single observed fixture is offset from an unsighted object", () => {
    for (const i of [0, 1]) {
      const s = survey();
      s.scale = { kind: "anchors" };
      const object = xyz(1, 1, 0);
      const h = heads[i];
      s.points = [...s.points, { id: "base", knownPosition: object, sights: [] }];
      s.placements = [{ fixture: h.id, anchor: { kind: "point", id: "base" }, offset: xyz(h.position.x - object.x, h.position.y - object.y, h.position.z - object.z) }];
      const result = solve(s);
      expect(result.sights).to.have.length(15);
      expect(result.fixtures[0].yaw).to.equal(heads[0].yaw);
      for (const [j, fitted] of result.fixtures.entries()) expect(distance(fitted.position, heads[j].position)).to.be.lessThan(0.001);
    }
  });

  it("loads the source worker when the server starts outside the checkout", () => {
    const script = `
      const { fitInWorker } = await import(process.argv[1]);
      const result = await fitInWorker({ fixtures: [], points: [], reference: "none", scale: { kind: "relative" } });
      process.stdout.write(JSON.stringify(result));
    `;
    const scriptUrl = new URL("../../../src/plugins/light/venue/survey-worker.ts", import.meta.url).href;
    const output = execFileSync(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, "--input-type=module", "-e", script, scriptUrl], { cwd: tmpdir(), encoding: "utf8" });
    expect(JSON.parse(output)).to.deep.equal({ ok: false, reason: "reference-position" });
  });

  it("anchors a head to a known object with no sightings of the object and chains a second head to it", () => {
    const s = survey();
    s.scale = { kind: "anchors" };
    const object = xyz(1, 1, 0);
    s.points = [...s.points, { id: "base", knownPosition: object, sights: [] }];
    const offset = (a: Point3, b: Point3) => xyz(a.x - b.x, a.y - b.y, a.z - b.z);
    s.placements = [
      { fixture: "H1", anchor: { kind: "point", id: "base" }, offset: offset(heads[1].position, object) },
      { fixture: "H2", anchor: { kind: "fixture", id: "H1" }, offset: offset(heads[2].position, heads[1].position) },
    ];
    const result = solve(s);
    for (const [i, h] of result.fixtures.entries()) expect(distance(h.position, heads[i].position)).to.be.lessThan(0.001);
    expect(result.fixtures[1].positionSigma).to.equal(0);
    expect(result.fixtures[2].positionSigma).to.equal(0);
  });

  it("flags aligned marks and rejects duplicate or nonfinite measurements", () => {
    const s = survey(0, [0, 1, 2, 3, 4].map(x => xyz(x, 2, 0)));
    expect(triangulate(s)).to.have.property("reason", "aligned-points");
    const p = s.points[0];
    expect(triangulate({ ...s, points: [{ ...p, sights: [...p.sights, p.sights[0]] }] })).to.have.property("reason", "invalid-input");
    expect(triangulate({ ...s, sightSigmaDeg: NaN })).to.have.property("reason", "invalid-input");
  });

  it("refuses a fit far from its sightings and names the sights to take again", () => {
    // one sight taken on the wrong object, a hundred degrees away: the adjustment converges but explains nothing
    const s = survey(0, [...marks, xyz(3, 3, 0.8), xyz(-3, 0, 2), xyz(1.5, 2.5, 0)]);
    s.points = s.points.map((p, j) => ({ ...p, sights: p.sights.map((v, i) => i === 0 && j === 1 ? { ...v, pan: v.pan - 90 / 540, tilt: v.tilt - 60 / 360 } : v) }));
    const result = triangulate(s);
    expect(result).to.include({ ok: false, reason: "high-residual" });
    if (result.ok) return;
    expect(result.suspects).to.have.length.within(1, 3);
    expect(`${result.suspects![0].fixture}/${result.suspects![0].point}`).to.equal("H0/P1");
    expect(result.suspects![0].errorDeg).to.be.greaterThan(30);
  });

  it("refuses a fit whose error is spread over the survey, naming no sight", () => {
    const s = survey(0, [...marks, xyz(3, 3, 0.8), xyz(-3, 0, 2), xyz(1.5, 2.5, 0)]);
    s.points = s.points.map((p, j) => ({ ...p, sights: p.sights.map((v, i) => i === 0 && j === 1 ? { ...v, pan: v.pan - 120 / 540 } : v) }));
    const result = triangulate(s);
    expect(result).to.include({ ok: false, reason: "high-residual" });
    expect(result).not.to.have.property("suspects");
  });

  it("keeps a clumsy but honest survey, aimed three degrees off", () => {
    const result = solve(survey(3));
    expect(Math.max(...result.sights.map(v => v.errorDeg))).to.be.lessThan(10);
  });

  it("ranks a ten-degree bad sight and diagnoses a reversed pan without changing the input", () => {
    const s = survey();
    s.points = s.points.map((p, j) => ({ ...p, sights: p.sights.map((v, i) => i === 0 && j === 1 ? { ...v, tilt: v.tilt + 10 / heads[0].tiltMax } : v) }));
    const worst = solve(s).sights.sort((a, b) => b.errorDeg - a.errorDeg)[0];
    expect([worst.fixture, worst.point]).to.deep.equal(["H0", "P1"]);
    const wrong = survey();
    wrong.fixtures = wrong.fixtures.map((h, i) => i === 1 ? { ...h, invertPan: !h.invertPan } : h);
    const snapshot = JSON.stringify(wrong);
    expect(triangulate(wrong).checkInversions).to.deep.equal(["H1"]);
    expect(JSON.stringify(wrong)).to.equal(snapshot);
  });
});
