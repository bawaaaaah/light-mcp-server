import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { inventoryInstallFiles } from "../../../src/plugins/light/data/install-inventory.js";
import { packArchive, readArchive } from "../../../src/plugins/light/data/archive.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import type { SharedCalibrationSession } from "../../../src/plugins/light/commands/shared-calibration.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { aimAt } from "../../../src/plugins/light/venue/aim.js";
import type { Point3 } from "../../../src/plugins/light/venue/target-aim.js";
import type { SurveySolution } from "../../../src/plugins/light/venue/triangulate.js";

const xyz = (x: number, y: number, z: number): Point3 => ({ x, y, z });
const placed = [xyz(-3, 2, 4), xyz(2, 2, 3), xyz(1, -2, 3.5)];
const targets = [xyz(-2, 0, 0), xyz(2.5, 1, 0), xyz(0, 4, 0), xyz(-1, 1.5, 1.2), xyz(1, -1, 1.7)];
const fixtures = ["h0", "h1", "h2"];
const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
type Report = { session: SharedCalibrationSession; point?: string };
type Fit = SurveySolution & { applicable: boolean; preview: string; proposal?: string; frozen: string[]; sharedWith: string[] };

async function refuses(task: Promise<unknown>, reason: RegExp): Promise<void> {
  const message = await task.then(() => "", e => String(e));
  expect(message).to.match(reason);
}

describe("shared calibration commands", () => {
  let root: string;
  let engineTime = 0;
  let plugin: LightPlugin;
  const run = <T = unknown>(command: string, args: unknown = {}) => plugin.commands.invoke(command, args, systemContext()) as Promise<T>;
  const shared = <T = Report>(cmd: string, args: unknown = {}) => run<T>("calibration.shared." + cmd, args);
  function open(): void {
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot: root, midiNative: null, now: () => engineTime });
    (plugin as unknown as { nextFrame(): Promise<boolean> }).nextFrame = () => {
      (plugin.engine as unknown as { frame(t: number): void }).frame(engineTime += 20);
      return Promise.resolve(true);
    };
  }
  function patch(): void {
    fixtures.forEach((id, i) => plugin.venue.fixtures.put({
      id, name: id, manufacturer: "Test", model: "Spot 7", mode: "Standard", address: 1 + i * 8, universe: 1, mount: "hung", notes: "keep",
      position: { ...placed[i], x: placed[i].x + (i ? 0.3 : 0) }, orientation: {
        yaw: [20, -44, 96][i], pitch: -90, roll: 17, panOffset: 3, tiltOffset: 2,
        invertPan: i === 1, invertTilt: i === 2, swapPanTilt: i === 2, limits: { pan: [-265, 265] },
      },
    }));
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "light-sightings-"));
    mkdirSync(join(root, "fixtures"));
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(root, "fixtures", "spot.qxf"));
    open();
    patch();
  });
  afterEach(async () => { await plugin.stop(); });

  async function record(anchors = true): Promise<void> {
    const origin = xyz(1, -1, 0.2);
    await shared("start", { fixtures, reference: "h0", origin, fixedTilt: fixtures });
    for (const [j, p] of targets.entries()) {
      const args = anchors && j < 3 ? { xyz: xyz(p.x - origin.x, p.z - origin.z, p.y - origin.y) } : {};
      const { point } = await shared("point", { label: "P" + j, ...args });
      for (const [i, fixture] of fixtures.entries()) {
        const held = aimAt({ position: placed[i], yaw: [20, -44, 96][i], panOffset: 3, tiltOffset: 2, hung: true, panMax: 540, tiltMax: 270 }, p);
        if ("error" in held) throw new Error(held.error);
        await run("position.set", { fixtures: [fixture], pan: held.pan, tilt: held.tilt });
        await shared("sight", { fixture, point });
      }
    }
  }

  it("records output values, recovers after restart, applies a metric preview and reverts the entire patch", async () => {
    await record();
    const before = fixtures.map(id => plugin.venue.fixtures.get(id)!);
    const s = (await shared("get")).session;
    expect(s.points[2].sights).to.have.length(3);
    await plugin.stop();
    open();
    expect((await shared("get")).session).to.deep.equal(s);
    const fit = await shared<Fit>("solve");
    expect(fit).to.include({ ok: true, applicable: true, units: "metres" });
    for (const [i, h] of fit.fixtures.entries()) expect(h.position.x).to.be.closeTo(placed[i].x, 0.002);
    const aimed = await shared<{ target: Point3; source: string }>("aim", { point: s.points[1].id, fixture: "h0" });
    expect(aimed.target).to.deep.equal(targets[1]);
    expect(aimed.source).to.equal("known");
    await refuses(shared("solve", { apply: true }), /aperçu|preview/);
    const applied = await shared<Fit>("solve", { apply: true, preview: fit.preview });
    expect(applied.proposal).to.be.a("string");
    for (const [i, fixture] of fixtures.entries()) {
      const saved = plugin.venue.fixtures.get(fixture)!;
      expect(saved.position!.x).to.be.closeTo(placed[i].x, 0.002);
      expect(saved).to.deep.equal({ ...before[i], position: saved.position, orientation: { ...before[i].orientation, yaw: saved.orientation!.yaw, tiltOffset: 2 } });
    }
    await run("show.revert", { id: applied.proposal });
    expect(fixtures.map(id => plugin.venue.fixtures.get(id))).to.deep.equal(before);
  });

  it("keeps the survey outside both archives and aims at an unfinished mark from two placed heads", async () => {
    const { session } = await shared("start", { fixtures, reference: "h0" });
    await refuses(shared("start", { fixtures, reference: "h0", revision: null }), /changé|changed/);
    const p = (await shared("point", { label: "P" })).point!;
    for (const [i, fixture] of fixtures.slice(0, 2).entries()) {
      const patchEntry = plugin.venue.fixtures.get(fixture)!;
      plugin.venue.fixtures.put({ ...patchEntry, position: placed[i] });
      const target = targets[0];
      await run("position.aim", { fixtures: [fixture], point: target });
      await shared("sight", { fixture, point: p });
    }
    const backup = readArchive(packArchive({ show: { id: "test", dir: plugin.show.root }, venue: { id: "test", dir: plugin.venue.store.root } }));
    expect(JSON.stringify(backup)).not.to.contain(session.id);
    expect(inventoryInstallFiles(root).flatMap(item => item.paths).some(file => file.includes("machine/calibration/"))).to.equal(false);
    const estimated = await shared<{ source: string; target: Point3 }>("aim", { fixture: "h2", point: p });
    expect(estimated.source).to.equal("rays");
    for (const axis of ["x", "y", "z"] as const) expect(estimated.target[axis]).to.be.closeTo(targets[0][axis], 0.002);
    await run("motion.freeze", { level: "hard", fixtures: ["h2"] });
    await refuses(shared("aim", { fixture: "h2", point: p }), /figées|frozen/);
    await refuses(plugin.commands.invoke("calibration.shared.aim", { fixture: "h2", point: p }, { origin: "ui", can: right => right === "show:write" }), /commands:position/);
  });

  it("blocks stale previews, concurrent revisions, unacknowledged shared venues and hard locks", async () => {
    await record();
    const fit = await shared<Fit>("solve");
    const first = plugin.venue.fixtures.get("h0")!;
    plugin.venue.fixtures.put({ ...first, notes: "edited" });
    await refuses(shared("solve", { apply: true, preview: fit.preview }), /aperçu|preview/);
    const s = (await shared("get")).session;
    await shared("point", { id: s.points[0].id, label: "renamed", revision: s.revision });
    await refuses(shared("clear", { revision: s.revision }), /changé|changed/);
    const other = join(root, "shows", "second");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "show.json"), JSON.stringify({ venue: basename(plugin.venue.store.root), name: "Second" }));
    const forBoth = await shared<Fit>("solve");
    expect(forBoth.sharedWith).to.have.length(1);
    await refuses(shared("solve", { apply: true, preview: forBoth.preview }), /partagé|shared/);
    await run("motion.freeze", { level: "hard", fixtures: ["h1"] });
    const frozen = await shared<Fit>("solve");
    expect(frozen.frozen).to.deep.equal(["h1"]);
    expect(frozen.applicable).to.equal(false);
    await refuses(shared("solve", { apply: true, shared: true, preview: frozen.preview }), /figées|frozen/);
  });

  it("places fixtures from another fixture or a known object, saves operator axes and guards referenced marks", async () => {
    await record(true);
    const initial = (await shared("get")).session;
    const anchor = { kind: "point", id: initial.points[0].id };
    const measured = placed[1];
    const object = targets[0];
    const offset = xyz(measured.x - object.x, measured.z - object.z, measured.y - object.y);
    await shared("place", { fixture: "h1", anchor, offset, revision: initial.revision });
    const metres = Math.hypot(placed[2].x - measured.x, placed[2].y - measured.y, placed[2].z - measured.z);
    const next = await shared("place", { fixture: "h2", anchor: { kind: "fixture", id: "h1" }, metres });
    expect(next.session.placements[0]).to.deep.equal({ fixture: "h1", anchor, offset });
    await refuses(shared("place", { fixture: "h1", anchor: { kind: "fixture", id: "h2" }, metres }), /circulaire|cyclic/);
    await refuses(shared("forget", { point: anchor.id }), /référence|anchor/);
    await refuses(shared("point", { id: anchor.id, xyz: null }), /référence|anchor/);
    const fit = await shared<Fit>("solve", { scale: null });
    expect(fit).to.include({ applicable: true, units: "metres" });
    expect(fit.fixtures[1].position).to.deep.equal(measured);
    await shared("place", { fixture: "h1", anchor: null });
    expect((await shared("get")).session.placements).to.have.length(1);
  });

  it("keeps a relative result in preview only", async () => {
    await record(false);
    const fit = await shared<Fit>("solve");
    expect(fit).to.include({ ok: true, applicable: false, units: "relative" });
    await refuses(shared("solve", { apply: true, preview: fit.preview }), /métrique|metric/);
  });

  it("refuses rest positions and a survey edited while a frame is pending; marks can be corrected or removed", async () => {
    await shared("start", { fixtures, reference: "h0" });
    const a = await shared("point", { label: "P", xyz: xyz(1, 0, 2) });
    const point = a.point!;
    await refuses(shared("sight", { fixture: "h1", point }), /deux axes|both axes/);
    await run("position.set", { fixtures: ["h1"], pan: 0.45, tilt: 0.6 });
    await shared("sight", { fixture: "h1", point });
    expect((await shared("unsight", { fixture: "h1", point })).session.points[0].sights).to.deep.equal([]);
    (plugin as unknown as { nextFrame(): Promise<boolean> }).nextFrame = async () => { await shared("point", { id: point, label: "P2", xyz: null }); return true; };
    await refuses(shared("sight", { fixture: "h1", point }), /changé|changed/);
    expect((await shared("get")).session.points[0].sights).to.deep.equal([]);
    expect((await shared("forget", { point })).session.points).to.be.empty;
    expect((await shared("clear")).session).to.equal(null);
  });
});
