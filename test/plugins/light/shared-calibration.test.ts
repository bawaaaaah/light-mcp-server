import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { inventoryInstallFiles } from "../../../src/plugins/light/data/install-inventory.js";
import { packArchive, readArchive } from "../../../src/plugins/light/data/archive.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import type { SharedCalibrationSession } from "../../../src/plugins/light/commands/shared-calibration.js";
import { MappingSchema } from "../../../src/plugins/light/midi/mapping.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { SongSchema } from "../../../src/plugins/light/songs/songs.js";
import { PositionPresetSchema } from "../../../src/plugins/light/show/model.js";
import type { ResizePreview } from "../../../src/plugins/light/commands/survey-resize.js";
import { ellipsePolygon, zoneOutline } from "../../../src/plugins/light/venue/stage.js";
import { aimAt, expectedMiss } from "../../../src/plugins/light/venue/aim.js";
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

  const zone = { id: "stage", name: "Stage", type: "stage", polygon: [[-4, -3], [4, -3], [4, 3], [-4, 3]], floorHeight: 0.4, aim: { height: 1.5 } };
  it("keeps per-head margins through orientation and naming, warns and aims, then clears them on manual placement", async () => {
    await run("stage.zone.put", { zone });
    const uncertainty = { xy: 0.8, z: 0.4 };
    const head = plugin.venue.fixtures.get("h0")!;
    const position = { ...placed[0], uncertainty };
    await run("venue.fixture.put", { fixture: { ...head, position } });
    await run("venue.fixture.orient", { id: "h0", yaw: 12 });
    await run("venue.fixture.mark", { id: "h0", name: "Spot" });
    expect(plugin.venue.fixtures.get("h0")?.position?.uncertainty).to.deep.equal(uncertainty);
    const point = xyz(0, 0, 1.9);
    type Aim = { target: Point3; results: { fixture: string; missBy?: number; pan?: number }[] };
    const aimed = await run<Aim>("position.aim", { fixtures: ["h0", "h1"], zone: zone.id });
    expect(aimed.target).to.deep.equal(point);
    expect(aimed.results[0].pan).to.be.a("number");
    expect(aimed.results[0].missBy).to.be.closeTo(expectedMiss({ position }, uncertainty, point, 0.3), 1e-8);
    expect(aimed.results[1]).not.to.have.property("missBy");
    const pad = await run<{ zones: { id: string; missBy?: number }[] }>("stage.zone.project", { fixture: "h0" });
    expect(pad.zones.find(z => z.id === zone.id)?.missBy).to.equal(aimed.results[0].missBy);
    const dx = Math.hypot(3, 2, 4 - 1.9);
    const custom = await run<Aim>("position.aim", { fixtures: ["h0"], point, targetSigma: 0.6 });
    expect(custom.results[0].missBy).to.be.closeTo(Math.hypot(0.8, 0.4, 0.6, dx * 0.5 * Math.PI / 180), 1e-8);
    const roughlyOriented = { ...position, uncertainty: { ...uncertainty, angleDeg: 30 } };
    await run("venue.fixture.put", { fixture: { ...head, position: roughlyOriented } });
    const roughAim = await run<Aim>("position.aim", { fixtures: ["h0"], point });
    expect(roughAim.results[0].missBy).to.be.closeTo(Math.hypot(0.8, 0.4, dx * Math.hypot(0.5, 30) * Math.PI / 180), 1e-8);
    await refuses(run("venue.fixture.put", { fixture: { ...head, position: { ...position, uncertainty: { ...uncertainty, angleDeg: 181 } } } }), /180/);
    const check = await run<{ info: { approximate: { id: string }[] } }>("venue.patch.check");
    expect(check.info.approximate.map(h => h.id)).to.deep.equal(["h0"]);
    const lint = await run<{ issues: { message: string; level: string }[] }>("show.lint");
    expect(lint.issues.some(issue => issue.level === "attention" && /approximat/.test(issue.message))).to.equal(true);
    await run("venue.fixture.arrange", { fixtures: ["h0"], zone: zone.id });
    expect(plugin.venue.fixtures.get("h0")?.position).not.to.have.property("uncertainty");
    await run("venue.fixture.put", { fixture: { ...head, position } });
    await run("venue.fixture.put", { fixture: { ...head, position: xyz(1, 2, 3) } });
    expect(plugin.venue.fixtures.get("h0")?.position).not.to.have.property("uncertainty");
  });

  it("solves and reverts drawn marks with a typed or drawn width using the existing worker and proposal", async () => {
    await run("stage.zone.put", { zone });
    await shared("start", { fixtures, reference: "h0", priorSigma: { h1: { xy: 0.2, z: 0.1, yaw: 10 } }, fixedTilt: fixtures });
    const rough = fixtures.map(f => plugin.venue.fixtures.get(f)!);
    for (const [j, [x, y]] of zone.polygon.entries()) {
      const { point } = await shared("point", { known: { zone: zone.id, anchor: "corner-" + j }, priorSigma: 0.3, onFloor: zone.id });
      if (j === 0) {
        const helper = await shared<{ source: string; target: Point3 }>("aim", { fixture: "h1", point });
        expect(helper.source).to.equal("drawing");
        expect(helper.target).to.deep.equal(xyz(x, y, 0.4));
      }
      for (const [i, fixture] of fixtures.entries()) {
        const h = rough[i];
        const aimed = aimAt({ position: placed[i], yaw: h.orientation!.yaw!, tiltOffset: 2, panOffset: 3, panMax: 540, tiltMax: 270, hung: true }, xyz(x, y, 0.4));
        if ("error" in aimed) throw new Error(aimed.error);
        await run("position.set", { fixtures: [fixture], pan: aimed.pan, tilt: aimed.tilt });
        await shared("sight", { fixture, point });
      }
    }
    const hidden = await shared<Fit>("solve", { scale: { kind: "relative" } });
    expect(hidden).to.include({ units: "relative", applicable: false });
    const drawing = await shared<Fit>("solve");
    const scale = { kind: "stageWidth", zone: zone.id, metres: 8 };
    const typed = await shared<Fit>("solve", { scale });
    expect(typed).to.include({ units: "metres", applicable: true });
    expect(drawing.fixtures[0].positionSigma).to.be.greaterThan(typed.fixtures[0].positionSigma);
    const applied = await shared<Fit>("solve", { scale, apply: true, preview: typed.preview });
    for (const h of typed.fixtures) expect(plugin.venue.fixtures.get(h.id)?.position?.uncertainty).to.deep.equal(h.uncertainty);
    const repeated = await shared<Fit>("solve", { scale });
    for (const [i, h] of repeated.fixtures.entries()) expect(h.position.x).to.be.closeTo(typed.fixtures[i].position.x, 1e-5);
    await run("show.revert", { id: applied.proposal });
    expect(fixtures.map(id => plugin.venue.fixtures.get(id))).to.deep.equal(rough);
  });

  it("keeps the original pose priors when stage width is first selected in solve", async () => {
    await run("stage.zone.put", { zone });
    await record(false);
    const session = (await shared("get")).session;
    for (const [i, point] of session.points.entries()) await shared("point", { id: point.id, known: targets[i] });
    const scale = { kind: "stageWidth", zone: zone.id, metres: 8 };
    const preview = await shared<Fit>("solve", { scale });
    expect(preview).to.include({ ok: true, applicable: true });
    await shared("solve", { scale, apply: true, preview: preview.preview });
    await plugin.stop();
    open();
    const repeated = await shared<Fit>("solve", { scale });
    for (const [i, h] of repeated.fixtures.entries()) {
      const first = preview.fixtures[i];
      for (const axis of ["x", "y", "z"] as const) expect(h.position[axis]).to.be.closeTo(first.position[axis], 1e-5);
      expect(h.yaw).to.be.closeTo(first.yaw, 1e-4);
    }
  });

  it("previews, confirms and reverts a complete horizontal resize including linked shows", async () => {
    const stage = { ...zone, polygon: [[0, -3], [4, -3], [4, 3], [0, 3]], aim: { height: 1, point: [3, 1] } };
    await run("stage.zone.put", { zone: stage });
    const ellipse = { id: "side", name: "Side", polygon: ellipsePolygon(3, 0, 0.7, 0.5, 15), outline: { kind: "ellipse", cx: 3, cy: 0, rx: 0.7, ry: 0.5, rotation: 15 } };
    await run("stage.zone.put", { zone: ellipse });
    const spare = { ...plugin.venue.fixtures.get("h0")!, id: "spare", position: xyz(1, 1, 3), address: 41 };
    plugin.venue.fixtures.put(spare);
    await record(false);
    const originalSession = (await shared("get")).session;
    for (const [i, p] of originalSession.points.entries()) await shared("point", { id: p.id, known: targets[i] });
    const mark = await shared("point", { known: { zone: stage.id, anchor: "aim" } });
    const scale = { kind: "stageWidth", zone: stage.id, metres: 8 };
    const other = join(root, "shows", "second");
    mkdirSync(join(other, "positions"), { recursive: true });
    writeFileSync(join(other, "show.json"), JSON.stringify({ venue: basename(plugin.venue.store.root), name: "Second" }));
    const otherFile = join(other, "positions", "point.json");
    writeFileSync(otherFile, JSON.stringify({ id: "point", name: "Point", point: xyz(3, 2, 1) }));
    const target = plugin.runtime.targets.put({ id: "target", name: "Target", point: xyz(3, 1, 1), bounds: { min: xyz(0, 0, 0), max: xyz(4, 2, 2) } });
    const look = plugin.runtime.looks.put({ id: "path", name: "Path", canvas: "heads", technique: { kind: "aucune" }, move: { at: { path: { stops: [{ point: xyz(3, 1, 1) }, { zone: stage.id }] } } } });
    const snapshot = plugin.runtime.snapshots.put({ id: "state", name: "State", targets: { target: { point: xyz(3, 1, 1), engaged: false } } });
    const originals = fixtures.map(id => plugin.venue.fixtures.get(id));
    type Resized = Fit & { resize: ResizePreview };
    const preview = await shared<Resized>("solve", { scale });
    expect(preview).to.include({ ok: true, applicable: true });
    expect(preview.resize).to.include({ factor: 2, drawnWidth: 4, measuredWidth: 8 });
    expect(preview.resize.centre).to.deep.equal({ x: 2, y: 0 });
    expect(preview.resize.fixtures).to.include("spare");
    expect(preview.resize.positions).to.include("second/point");
    expect(preview.resize.looks).to.include("path");
    expect(preview.resize.zones).to.include.members(["stage", "side"]);
    const songs = plugin.show.collection("songs", SongSchema);
    songs.put({ id: "song", title: "Song", cues: [{ id: "move", atBar: 0, command: "target.set", args: { id: "target", x: 2 } }] });
    const blocked = await shared<Resized>("solve", { scale });
    expect(blocked.applicable).to.equal(false);
    expect(blocked.resize.blocked.join(" ")).to.include("song/move");
    songs.delete("song");
    const mappings = plugin.show.collection("mappings", MappingSchema);
    mappings.put({
      id: "axis-release", input: { type: "note", channel: 1, number: 60 }, mode: "momentary",
      on: { command: "target.engage", args: { id: "target", on: true } },
      off: { command: "target.set", args: { id: "target" } }, levelArg: "x",
    });
    const blockedRelease = await shared<Resized>("solve", { scale });
    expect(blockedRelease.applicable).to.equal(false);
    expect(blockedRelease.resize.blocked.join(" ")).to.include("axis-release");
    mappings.delete("axis-release");
    const apply = { scale, apply: true, shared: true, rescalePlan: true, preview: preview.preview };
    await refuses(shared("solve", { ...apply, rescalePlan: false }), /redimensionnement|resize/);
    await refuses(shared("solve", { ...apply, shared: false }), /partagé|shared/);
    const aimed = await shared<{ target: Point3 }>("aim", { fixture: "h0", point: mark.point });
    expect(aimed.target).to.deep.equal(xyz(3, 1, 1.4));
    plugin.runtime.targets.put({ ...target, point: xyz(2, 1, 1) });
    await refuses(shared("solve", apply), /aperçu|preview/);
    plugin.runtime.targets.put(target);
    const putTarget = plugin.runtime.targets.put.bind(plugin.runtime.targets);
    plugin.runtime.targets.put = () => { throw new Error("simulated target write"); };
    await refuses(shared("solve", apply), /simulated target write/);
    plugin.runtime.targets.put = putTarget;
    expect(plugin.runtime.zones.get("stage")?.polygon).to.deep.equal(stage.polygon);
    expect(plugin.venue.fixtures.get("spare")).to.deep.equal(spare);
    expect(fixtures.map(id => plugin.venue.fixtures.get(id))).to.deep.equal(originals);
    const changed = await shared<Resized>("solve", apply);
    expect(plugin.runtime.zones.get("stage")?.aim?.point).to.deep.equal([4, 2]);
    expect(zoneOutline(plugin.runtime.zones.get("side")!)).to.deep.equal({ kind: "ellipse", cx: 4, cy: 0, rx: 1.4, ry: 1, rotation: 15 });
    expect(plugin.venue.fixtures.get("spare")?.position).to.deep.equal(xyz(0, 2, 3));
    expect(plugin.runtime.targets.get("target")?.point).to.deep.equal(xyz(4, 2, 1));
    expect(plugin.runtime.targets.get("target")?.bounds?.min).to.deep.equal(xyz(-2, 0, 0));
    expect(plugin.runtime.looks.get("path")?.move?.at?.path?.stops).to.deep.equal([{ point: xyz(4, 2, 1) }, { zone: "stage" }]);
    expect(plugin.runtime.snapshots.get("state")?.targets?.target.point).to.deep.equal(xyz(4, 2, 1));
    expect(PositionPresetSchema.parse(JSON.parse(readFileSync(otherFile, "utf8"))).point).to.deep.equal(xyz(4, 4, 1));
    const reaimed = await shared<{ target: Point3 }>("aim", { fixture: "h0", point: mark.point });
    expect(reaimed.target).to.deep.equal(xyz(4, 2, 1.4));
    expect(await shared<Resized>("solve", { scale })).not.to.have.property("resize");
    const scaledHeads = fixtures.map(id => plugin.venue.fixtures.get(id));
    const putZone = plugin.runtime.zones.put.bind(plugin.runtime.zones);
    plugin.runtime.zones.put = () => { throw new Error("simulated zone restore"); };
    await refuses(run("show.revert", { id: changed.proposal }), /simulated zone restore/);
    plugin.runtime.zones.put = putZone;
    expect(fixtures.map(id => plugin.venue.fixtures.get(id))).to.deep.equal(scaledHeads);
    expect(plugin.runtime.targets.get("target")?.point).to.deep.equal(xyz(4, 2, 1));
    expect(PositionPresetSchema.parse(JSON.parse(readFileSync(otherFile, "utf8"))).point).to.deep.equal(xyz(4, 4, 1));
    await run("show.revert", { id: changed.proposal });
    expect(plugin.runtime.zones.get("stage")?.polygon).to.deep.equal(stage.polygon);
    expect(plugin.runtime.zones.get("stage")?.aim?.point).to.deep.equal([3, 1]);
    expect(plugin.runtime.snapshots.get("state")).to.deep.equal(snapshot);
    expect(plugin.runtime.looks.get("path")).to.deep.equal(look);
    expect(plugin.runtime.targets.get("target")).to.deep.equal(target);
    expect(plugin.venue.fixtures.get("spare")).to.deep.equal(spare);
    expect(fixtures.map(id => plugin.venue.fixtures.get(id))).to.deep.equal(originals);
    expect(PositionPresetSchema.parse(JSON.parse(readFileSync(otherFile, "utf8"))).point).to.deep.equal(xyz(3, 2, 1));
  });

  it("preflights every draft and commits its patch and survey together, including write failures", async () => {
    const originals = fixtures.map(id => plugin.venue.fixtures.get(id)!);
    const draftPlacements = originals.map((h, i) => ({ id: h.id, mount: "floor", position: { ...xyz(i, 0, 1), uncertainty: { xy: 1, z: 0.5, angleDeg: 30 } } }));
    const start = { fixtures, reference: "h0", priorSigma: {}, draftPlacements, revision: null };
    const unchanged = () => expect(fixtures.map(id => plugin.venue.fixtures.get(id))).to.deep.equal(originals);
    const old = (await shared("start", { fixtures, reference: "h0" })).session;
    await refuses(shared("start", start), /relire|reload/);
    unchanged();
    const replacement = { ...start, revision: old.revision };
    const denied = { ...systemContext(), can: () => false };
    await refuses(plugin.commands.invoke("calibration.shared.start", replacement, denied), /droit|right/i);
    unchanged();
    const other = join(root, "shows", "another");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "show.json"), JSON.stringify({ venue: basename(plugin.venue.store.root), name: "Other" }));
    await refuses(shared("start", replacement), /partagé|shared/);
    unchanged();
    const confirmed = { ...replacement, shared: true };
    await run("motion.freeze", { level: "hard", fixtures: ["h1"] });
    await refuses(shared("start", confirmed), /défiger|unfreeze/);
    unchanged();
    await run("motion.unfreeze", { fixtures: ["h1"] });
    const collection = plugin.venue.fixtures;
    const originalPut = collection.put.bind(collection);
    let writes = 0;
    collection.put = value => { if (++writes === 2) throw new Error("simulated second placement failure"); return originalPut(value); };
    try { await refuses(shared("start", confirmed), /second placement failure/); }
    finally { collection.put = originalPut; }
    unchanged();
    expect((await shared("get")).session).to.deep.equal(old);
    const manifestMethod = Object.getOwnPropertyDescriptor(FolderStore.prototype, "writeManifest")!;
    FolderStore.prototype.writeManifest = () => { throw new Error("simulated survey write failure"); };
    try { await refuses(shared("start", confirmed), /survey write failure/); }
    finally { Object.defineProperty(FolderStore.prototype, "writeManifest", manifestMethod); }
    unchanged();
    expect((await shared("get")).session).to.deep.equal(old);
    const result = await shared("start", confirmed);
    for (const { id, mount, position } of draftPlacements) {
      const head = plugin.venue.fixtures.get(id)!;
      expect(head.mount).to.equal(mount);
      expect(head.position).to.deep.equal(position);
      expect(result.session.priorPoses?.[id].position?.x).to.equal(position.x);
    }
  });

  it("finds programmed absolute coordinates, distinguishes normalized and symbolic calls, and guards live recovery coordinates", async () => {
    await run("stage.zone.put", { zone: { ...zone, polygon: [[0, -3], [4, -3], [4, 3], [0, 3]] } });
    const tall = plugin.venue.fixtures.get("h0")!;
    plugin.venue.fixtures.put({ ...tall, position: { ...tall.position!, z: 12 } });
    await record(false);
    const session = (await shared("get")).session;
    for (const [i, p] of session.points.entries()) await shared("point", { id: p.id, known: targets[i] });
    const scale = { kind: "stageWidth", zone: "stage", metres: 8 };
    const preview = () => shared<Fit & { resize: ResizePreview }>("solve", { scale });
    const head = plugin.venue.fixtures.get("h0")!;
    const path = (stop: object) => ({ look: { id: "path", name: "Path", canvas: "heads", technique: { kind: "aucune" }, move: { at: { path: { stops: [stop] } } } } });
    const command = (name: string, args: object) => ({ command: name, args });
    const at = xyz(1, 1, 1);
    const calls = [
      command("position.preset.save", { name: "P", point: at }),
      command("position.preset.put", { position: { id: "p", name: "P", point: at } }),
      command("venue.fixture.put", { fixture: head }),
      command("stage.zone.put", { zone }),
      command("look.put", path({ point: at })),
      command("show.propose", { changes: [command("look.put", path({ point: at }))] }),
      command("position.preset.save", { name: "P" }),
      command("target.set", { id: "x", nx: 0.5, z: 1 }),
      command("position.aim", { zone: "stage" }),
      command("look.put", path({ zone: "stage" })),
    ];
    await run("song.put", { song: { id: "cues", title: "Cues", cues: calls.map((c, i) => ({ ...c, id: "c" + i, atBar: 0 })) } });
    const messages = (await preview()).resize.blocked;
    expect(messages).to.have.length(6);
    const names = ["position.preset.save", "position.preset.put", "venue.fixture.put", "stage.zone.put", "look.put", "look.put"];
    for (const [i, name] of names.entries()) expect(messages.some(m => m.includes("cues/c" + i + "/" + name))).to.equal(true);
    plugin.show.collection("songs", SongSchema).delete("cues");
    const edge = plugin.runtime.targets.put({ id: "edge", name: "Edge", point: xyz(4.5, 0, 1) });
    const blockedEdge = await preview();
    expect(blockedEdge.applicable).to.equal(false);
    expect(blockedEdge.resize.blocked.join(" ")).to.include("edge");
    plugin.runtime.targets.put({ ...edge, point: xyz(1, 0, 12.4) });
    expect(plugin.runtime.targetBounds({}).max.z).to.be.greaterThan(12.4);
    const correction = await preview();
    expect(correction.fixtures.every(h => h.position.z < 11.9)).to.equal(true);
    expect(correction.resize.blocked.join(" ")).to.include("edge");
    plugin.runtime.targets.put({ ...edge, point: at });
    plugin.runtime.snapshots.put({ id: "edge-state", name: "Edge state", targets: { edge: { point: edge.point, engaged: false } } });
    expect((await preview()).resize.blocked.join(" ")).to.include("edge/edge-state");
    plugin.runtime.snapshots.delete("edge-state");
    plugin.runtime.rememberBeforePanic(false);
    expect((await preview()).resize.blocked.join(" ")).to.match(/Panic/);
    plugin.runtime.takeBeforePanic();
    const ready = await preview();
    expect(ready.applicable).to.equal(true);
    const changed = await shared<Fit>("solve", { scale, apply: true, rescalePlan: true, preview: ready.preview });
    plugin.runtime.rememberBeforePanic(false);
    await refuses(run("show.revert", { id: changed.proposal }), /Panic/);
    plugin.runtime.takeBeforePanic();
    await run("show.revert", { id: changed.proposal });
    expect(plugin.runtime.targets.get("edge")?.point).to.deep.equal(at);
  });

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
      expect(saved.position).not.to.have.property("uncertainty");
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
