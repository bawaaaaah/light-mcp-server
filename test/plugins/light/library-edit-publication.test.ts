import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { connect } from "../../../src/cli/client.js";
import { expect } from "chai";
import { z } from "zod";
import { chmodSync, statSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareDefinitionMigration } from "../../../src/plugins/light/commands/library-edit-publication.js";
import { definitionReferenceChanges } from "../../../src/plugins/light/commands/library-edit-migration.js";
import { migrationHistoryFile, prepareMigrationJournal, readMigrationHistory, recoverDefinitionMigration } from "../../../src/plugins/light/data/definition-migration-journal.js";
import { FolderStore, LIVE_WRITE_DELAY_MS } from "../../../src/plugins/light/data/store.js";
import { LookSchema } from "../../../src/plugins/light/show/model.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { writeWhole } from "../../../src/plugins/light/venue/library.js";
import { remapByName } from "../../../src/plugins/light/venue/mode-change.js";

const publishDefinitionMigration = (input: Parameters<typeof prepareDefinitionMigration>[0], write = writeWhole) =>
  prepareDefinitionMigration(input).publish(write);

const rgb = Buffer.from(readFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url), "utf8")
  .replace("</Mode>", "<Head><Channel>0</Channel></Head><Head><Channel>2</Channel></Head></Mode>"));
const swap = Buffer.from(rgb.toString().replace('Name="3 Channel"', 'Name="Reverse"').replace('Number="0">Red', 'Number="0">Blue').replace('Number="2">Blue', 'Number="2">Red'));
function rig(root: string, usePlugin = false) {
  const dir = path.join(root, "venues", "venue");
  const library = path.join(dir, "fixture-definitions");
  mkdirSync(library, { recursive: true });
  const target = path.join(library, "Test, éclat.qxf");
  writeFileSync(target, rgb);
  const clock = { now: 0, beats: 0, bpm: 120 };
  const plugin = usePlugin ? new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null, now: () => clock.now,
    config: { get: () => ({ show: "active", venue: "venue", discovery: false, output: { standby: true, routes: [] }, osc: { enabled: false } }), set: async () => undefined } }) : undefined;
  const venue = plugin?.venue ?? new Venue(new FolderStore(dir), [library, path.join(root, "fixtures")]);
  const runtime = plugin?.runtime ?? new ShowRuntime(new FolderStore(path.join(root, "shows", "active")), venue, { state: () => clock }, () => clock.now);
  const fixture = venue.fixtures.put({ id: "lamp", name: "Lamp", universe: 1, address: 1, manufacturer: "Test", model: "Par RGB", mode: "3 Channel" });
  venue.canvases.put({ id: "canvas", name: "Canvas", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "lamp", head: 0 }] }] });
  const child = runtime.looks.put({ id: "child", name: "Child", canvas: "canvas", technique: { kind: "aucune" }, timing: { every: { seconds: 1 }, exitFade: 2 },
    channels: { targets: [{ fixture: "lamp", offset: 0 }], steps: [[40], [96], [155]] } });
  runtime.looks.put({ id: "parent", name: "Parent", canvas: "canvas", technique: { kind: "aucune" }, subLooks: [{ look: "child" }] });
  const fader = runtime.faders.put({ id: "raw", name: "Raw", channels: [{ fixture: "lamp", offset: 2 }], level: 0 });
  const live = runtime.faders.putLive({ ...fader, level: 0.1 });
  const other = new FolderStore(path.join(root, "shows", "other"));
  other.collection("looks", LookSchema).put(child);
  const remaps = new Map([["lamp", remapByName({ channels: ["Red", "Green", "Blue"], heads: new Map([[0, [0]], [1, [2]]]) }, { channels: ["Blue", "Green", "Red"], heads: new Map([[0, [0]], [1, [2]]]) })]]);
  const { writes } = definitionReferenceChanges(remaps, remaps, [{ before: fixture, after: { ...fixture, mode: "Reverse" } }], venue.canvases.list(), [
    { id: "active", name: "Active", looks: runtime.looks.list(), faders: [live] }, { id: "other", name: "Other", looks: [child], faders: [] },
  ]);
  const input = { dataRoot: root, runtime, remaps, inverse: remaps, writes, qxf: { before: rgb, after: swap, target }, assertSource: () => undefined };
  runtime.go("parent");
  clock.now = 1250;
  clock.beats = 2.5;
  const frame = () => { const bytes = new Uint8Array(512); runtime.render([bytes]); return [...bytes.slice(0, 3)]; };
  const paths = [target, path.join(runtime.store.root, "looks/child.json"), path.join(runtime.store.root, "faders/raw.json"), path.join(other.root, "looks/child.json"), path.join(dir, "fixtures/lamp.json"), path.join(dir, "canvases/canvas.json")];
  return { input, frame, paths, plugin, original: paths.map(file => readFileSync(file)), runtime };
}

describe("definition migration publication", () => {
  let root: string;
  let t: ReturnType<typeof rig>;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "light-migrate-")); t = rig(root); });
  afterEach(() => { t?.runtime.faders.flushLive(); rmSync(root, { recursive: true, force: true }); });

  it("restores exact bytes after a mid-write failure without restarting a held child or flushing its fader", () => {
    const before = t.frame();
    const events: string[] = [];
    t.runtime.venue.store.onChange(e => events.push(e.collection));
    t.runtime.store.onChange(e => events.push(e.collection));
    let changes = 0;
    expect(() => publishDefinitionMigration(t.input, (file, bytes, exclusive, verify) => {
      if (++changes === 4) throw new Error("simulated write failure");
      writeWhole(file, bytes, exclusive, verify);
    })).to.throw("simulated write failure");
    expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
    expect(events).to.deep.equal([]);
    expect(t.frame()).to.deep.equal(before);
    expect(t.runtime.heldBy("child")).to.deep.equal(["parent"]);
    expect(t.runtime.faders.get("raw")?.level).to.equal(0.1);
    expect(t.runtime.faders.hasPendingLive("raw")).to.equal(true);
  });

  it("keeps the old library and runtime when the candidate reload fails after every file was replaced", () => {
    const { venue } = t.runtime;
    const original = venue.prepareDefinitionRefresh.bind(venue);
    const definitions = [...venue.definitions];
    const frame = t.frame();
    venue.prepareDefinitionRefresh = (force, required) => {
      if (required) throw new Error("reload failed");
      return original(force, required);
    };
    expect(() => publishDefinitionMigration(t.input)).to.throw("reload failed");
    expect(venue.definitions[0]).to.equal(definitions[0]);
    expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
    expect(t.frame()).to.deep.equal(frame);
    expect(t.runtime.heldBy("child")).to.deep.equal(["parent"]);
    expect(t.runtime.faders.hasPendingLive("raw")).to.equal(true);
  });

  it("publishes both shows before notifying, preserving the live phase, owners and deferred fader level", () => {
    const before = t.frame();
    if (process.platform !== "win32") chmodSync(t.paths[1], 0o600);
    expect(before[0]).to.equal(96);
    const seen: number[][] = [];
    t.runtime.store.onChange(() => seen.push(t.frame()));
    t.runtime.venue.store.onChange(() => seen.push(t.frame()));
    const stamp = publishDefinitionMigration(t.input)!;
    const receipt = readMigrationHistory(root, stamp, path.relative(root, t.paths[0]).split(path.sep).join("/"))!;
    expect(receipt.files.size).to.equal(t.paths.length);
    t.paths.forEach((file, index) => {
      const member = receipt.files.get(path.relative(root, file).split(path.sep).join("/"));
      expect(member?.before).to.deep.equal(t.original[index]);
      expect(member?.after).to.deep.equal(readFileSync(file));
    });
    expect(t.frame()).to.deep.equal([before[2], before[1], before[0]]);
    expect(seen).to.deep.equal([t.frame(), t.frame()]);
    expect(t.runtime.heldBy("child")).to.deep.equal(["parent"]);
    expect(t.runtime.faders.hasPendingLive("raw")).to.equal(false);
    expect(JSON.parse(readFileSync(t.paths[2], "utf8"))).to.deep.include({ level: 0.1, channels: [{ fixture: "lamp", offset: 0 }] });
    expect(readFileSync(t.paths[1])).to.deep.equal(readFileSync(t.paths[3]));
    expect(t.runtime.looks.get("child")?.channels?.targets[0].offset).to.equal(2);
    expect(readFileSync(t.paths[0])).to.deep.equal(swap);
    if (process.platform !== "win32") expect(statSync(t.paths[1]).mode & 0o777).to.equal(0o600);
    expect(t.runtime.venue.fixtures.get("lamp")?.mode).to.equal("Reverse");
    expect(t.runtime.venue.canvases.get("canvas")?.render[0].targets[0].head).to.equal(1);
  });

  it("remaps a child in its exit fade without relaunching it", () => {
    t.runtime.stop("parent");
    const before = t.frame();
    expect(before[0]).to.be.greaterThan(0);
    publishDefinitionMigration(t.input);
    expect(t.frame()).to.deep.equal([before[2], before[1], before[0]]);
    expect(t.runtime.isActive("child")).to.equal(false);
  });

  for (const phase of ["partial write", "before commit", "after commit"] as const) it(`recovers a SIGKILL (${phase}) when the offline CLI reopens`, async () => {
    const journalModule = new URL("../../../src/plugins/light/data/definition-migration-journal.ts", import.meta.url);
    const clientModule = new URL("../../../src/cli/client.ts", import.meta.url);
    const options = { dataRoot: root, configPath: path.join(root, "machine", "config.json"), offline: true };
    const program = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { connect } from ${JSON.stringify(clientModule.href)};
      import { publishMigrationFiles } from ${JSON.stringify(journalModule.href)};
      import { writeWhole } from ${JSON.stringify(new URL("../../../src/plugins/light/venue/library.ts", import.meta.url).href)};
      import path from "node:path";
      const options = JSON.parse(process.argv[1]);
      const phase = process.argv[2];
      await connect({ ...options, token: async () => "" });
      const files = process.argv.slice(3).map(file => {
        const before = fs.readFileSync(file);
        return { file: path.relative(options.dataRoot, file).split(path.sep).join("/"), before, after: Buffer.concat([before, Buffer.from(" ")]) };
      });
      const pause = () => { fs.writeSync(1, "ready"); fs.readSync(0, Buffer.alloc(1)); };
      const original = fs.rmSync;
      fs.rmSync = (file, ...args) => {
        if (phase === "after commit" && file === path.join(options.dataRoot, ".definition-migration.pending.json")) pause();
        return original(file, ...args);
      };
      syncBuiltinESMExports();
      publishMigrationFiles(options.dataRoot, files, "definition", {
        write: (...args) => { writeWhole(...args); if (phase === "partial write") pause(); },
        checkPublished: () => { if (phase === "before commit") pause(); }, requireRecovery: () => {},
      });
    `;
    const child = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", program, JSON.stringify(options), phase, t.paths[0], t.paths[3]], { stdio: ["pipe", "pipe", "pipe"] });
    const ended = once(child, "exit");
    const pending = path.join(root, ".definition-migration.pending.json");
    try {
      await Promise.race([once(child.stdout, "data"), ended.then(() => { throw new Error("Writer exited before commit checkpoint"); })]);
      expect(readFileSync(t.paths[0])).to.deep.equal(Buffer.concat([rgb, Buffer.from(" ")]));
    } finally { child.kill("SIGKILL"); await ended; }
    const { stamp } = z.object({ stamp: z.string() }).parse(JSON.parse(readFileSync(pending, "utf8")));
    const next = await connect({ ...options, token: async () => "" });
    try {
      const historical = readMigrationHistory(root, stamp, "venues/venue/fixture-definitions/" + path.basename(t.paths[0]));
      for (const i of [0, 3]) {
        const after = Buffer.concat([t.original[i], Buffer.from(" ")]);
        expect(readFileSync(t.paths[i])).to.deep.equal(phase === "after commit" ? after : t.original[i]);
        if (phase === "after commit") {
          const member = historical?.files.get(path.relative(root, t.paths[i]).split(path.sep).join("/"));
          expect(member?.before).to.deep.equal(t.original[i]);
          expect(member?.after).to.deep.equal(after);
        } else expect(historical).to.equal(undefined);
      }
      expect(existsSync(pending)).to.equal(false);
    } finally { await next.close(); }
  });

  it("rejects a damaged receipt and one copied under another venue or definition", () => {
    const stamp = publishDefinitionMigration(t.input)!;
    const name = path.basename(t.paths[0]);
    const member = "venues/venue/fixture-definitions/" + name;
    const saved = path.join(root, "backups/venues/venue", stamp, migrationHistoryFile(name));
    const bytes = readFileSync(saved);
    for (const [venue, file] of [["other", name], ["venue", "other.qxf"]]) {
      const foreign = path.join(root, "backups/venues", venue, stamp, migrationHistoryFile(file));
      mkdirSync(path.dirname(foreign), { recursive: true });
      writeFileSync(foreign, bytes);
      expect(() => readMigrationHistory(root, stamp, ["venues", venue, "fixture-definitions", file].join("/"))).to.throw(/mismatched/i);
    }
    const receipt = readMigrationHistory(root, stamp, member)!;
    writeFileSync(saved, bytes.toString().replace(rgb.toString("base64"), swap.toString("base64")));
    expect(receipt.isCurrent()).to.equal(false);
    expect(() => readMigrationHistory(root, stamp, member)).to.throw(/damaged/i);
  });

  it("recovers a legacy V1 definition journal without creating a migration history entry", () => {
    const file = path.relative(root, t.paths[0]).split(path.sep).join("/");
    const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const journal = { version: 1, members: [{ file, before: rgb.toString("base64"), beforeHash: sha(rgb), afterHash: sha(swap) }] };
    writeFileSync(path.join(root, ".definition-migration.pending.json"), JSON.stringify(journal));
    writeFileSync(t.paths[0], swap);
    recoverDefinitionMigration(root);
    expect(readFileSync(t.paths[0])).to.deep.equal(rgb);
    expect(existsSync(path.join(root, "backups/venues/venue"))).to.equal(false);
  });

  it("preserves a conflicting history file and suspends recovery until its identity is resolved", () => {
    const file = path.relative(root, t.paths[0]).split(path.sep).join("/");
    const commit = prepareMigrationJournal(root, [{ file, before: rgb, after: swap }]);
    const pending = path.join(root, ".definition-migration.pending.json");
    const { stamp } = z.object({ stamp: z.string() }).parse(JSON.parse(readFileSync(pending, "utf8")));
    const receipt = path.join(root, "backups/venues/venue", stamp, migrationHistoryFile(path.basename(file)));
    mkdirSync(path.dirname(receipt), { recursive: true });
    writeFileSync(receipt, "foreign");
    writeFileSync(t.paths[0], swap);
    expect(commit).to.throw();
    expect(() => recoverDefinitionMigration(root)).to.throw(/conflicting/i);
    expect(readFileSync(receipt, "utf8")).to.equal("foreign");
    expect(readFileSync(t.paths[0])).to.deep.equal(swap);
    expect(existsSync(pending)).to.equal(true);
    rmSync(receipt);
    recoverDefinitionMigration(root);
    expect(readFileSync(t.paths[0])).to.deep.equal(rgb);
  });

  it("refuses an exit-fade-only raw slot moving from 511 to 513, before touching files", () => {
    const fixture = t.runtime.venue.fixtures.put({ ...t.input.writes.fixtures[0].before, address: 511 });
    t.input.writes.fixtures[0] = { before: fixture, after: { ...fixture, mode: "Reverse" } };
    t.runtime.stop("parent");
    const look = t.runtime.looks.get("child")!;
    t.runtime.looks.put({ ...look, channels: undefined });
    t.input.writes.shows[0].looks = [];
    const before = t.paths.map(file => readFileSync(file));
    expect(() => publishDefinitionMigration(t.input)).to.throw(/child.*lamp/i);
    expect(t.paths.map(file => readFileSync(file))).to.deep.equal(before);
    expect(existsSync(path.join(root, ".definition-migration.pending.json"))).to.equal(false);
  });

  it("checks an outgoing crossfade even after its saved raw reference was removed", () => {
    const show = t.runtime;
    show.resetLive();
    const fixture = show.venue.fixtures.get("lamp")!;
    show.venue.fixtures.put({ ...fixture, address: 511 });
    const child = show.looks.get("child")!;
    show.looks.put({ ...child, id: "follow", name: "Follow", timing: { ...child.timing, entryFade: 2 }, channels: undefined });
    show.groups.put({ id: "exclusive", name: "Exclusive", exclusive: true, members: { looks: ["child", "follow"] } });
    show.go("child");
    expect(show.go("follow").released).to.include("child");
    show.looks.put({ ...child, channels: undefined });
    expect(() => show.prepareDefinitionPlayback(t.input.remaps, t.input.inverse)).to.throw(/child.*lamp/i);
  });

  it("checks the inverse of moved playback slots and permits unchanged already-out-of-range slots", () => {
    const forward = t.input.remaps.get("lamp")!;
    const inverse = new Map([["lamp", { ...forward, channel: (offset: number) => ({ kind: "same" as const, offset, name: "Unchanged" }) }]]);
    expect(() => t.runtime.prepareDefinitionPlayback(t.input.remaps, inverse)).to.throw(/child.*lamp/i);
    const fixture = t.runtime.venue.fixtures.get("lamp")!;
    t.runtime.venue.fixtures.put({ ...fixture, address: 512 });
    const same = new Map([["lamp", { ...forward, channel: (offset: number) => ({ kind: "same" as const, offset, name: "Unchanged" }) }]]);
    const look = t.runtime.looks.get("child")!;
    t.runtime.looks.put({ ...look, channels: { ...look.channels!, targets: [{ fixture: "lamp", offset: 2 }] } });
    expect(() => t.runtime.prepareDefinitionPlayback(same, new Map())).not.to.throw();
  });

  it("keeps unknown top-level and nested target fields when migrating persisted legacy JSON", () => {
    for (const i of [1, 3]) {
      const look = JSON.parse(readFileSync(t.paths[i], "utf8")) as Record<string, unknown> & { channels: { targets: Record<string, unknown>[] } };
      look.legacy = { notes: ["kept"] };
      look.channels.targets[0].legacyTarget = { identifier: 17 };
      writeFileSync(t.paths[i], JSON.stringify(look));
    }
    publishDefinitionMigration(t.input);
    for (const i of [1, 3]) {
      const look = JSON.parse(readFileSync(t.paths[i], "utf8")) as { legacy: unknown; channels: { targets: unknown[] } };
      expect(look.legacy).to.deep.equal({ notes: ["kept"] });
      expect(look.channels.targets).to.deep.equal([{ fixture: "lamp", offset: 2, legacyTarget: { identifier: 17 } }]);
    }
  });

  it("keeps exact numeric literals in target metadata alongside identical quoted text", () => {
    const literal = "9007199254740993";
    const original = readFileSync(t.paths[3], "utf8");
    const metadata = `"hardwareId":${literal},"label":"${literal}","calibration":1.00000000000000001`;
    const augmented = original.replace('"offset": 0', `"offset": 0e+0,${metadata}`);
    expect(augmented).not.to.equal(original);
    writeFileSync(t.paths[3], augmented);
    publishDefinitionMigration(t.input);
    const migrated = readFileSync(t.paths[3], "utf8");
    expect(migrated).to.include('"hardwareId": ' + literal + ",");
    expect(migrated).to.include('"label": "' + literal + '"');
    expect(migrated).to.include('"calibration": 1.00000000000000001');
    expect(LookSchema.parse(JSON.parse(migrated)).channels?.targets[0].offset).to.equal(2);
  });

  it("waits for any older command to finish before permitting an operation that could fence its writer", async () => {
    const q = rig(path.join(root, "inflight"), true);
    const registry = q.plugin!.commands;
    let finish!: () => void;
    const wait = new Promise<void>(done => { finish = done; });
    const command = { title: "Test", titleEn: "Test", description: "Test", schema: z.object({}), right: "show:write", readOnly: true };
    registry.register({ ...command, name: "test.wait", run: () => wait });
    registry.register({ ...command, name: "test.publish", run: () => publishDefinitionMigration(q.input) });
    const older = registry.invoke("test.wait", {}, systemContext());
    try {
      const refused = await registry.invoke("test.publish", {}, systemContext()).then(() => expect.fail("must wait"), (e: Error) => e);
      expect(refused.message).to.match(/commande|command/);
      expect(q.paths.map(file => readFileSync(file))).to.deep.equal(q.original);
      finish();
      await older;
      await registry.invoke("test.publish", {}, systemContext());
      expect(readFileSync(q.paths[0])).to.deep.equal(swap);
    } finally { finish(); await older; await q.plugin!.stop(); }
  });

  it("fences normal commands, output and delayed or shutdown writes after ambiguous rollback, then recovers on restart", async () => {
    const otherRoot = path.join(root, "quarantined");
    const q = rig(otherRoot, true);
    const plugin = q.plugin!;
    let n = 0;
    expect(() => publishDefinitionMigration(q.input, (file, bytes, exclusive, verify, mode) => {
      if (++n === 4) {
        writeFileSync(q.paths[1], "external");
        throw new Error("interrupted publication");
      }
      writeWhole(file, bytes, exclusive, verify, mode);
    })).to.throw(/recovery/);
    expect(q.runtime.store.quarantined).to.equal(true);
    const partial = q.paths.map(file => readFileSync(file));
    expect(partial[0]).to.deep.equal(swap);
    expect(partial[1].toString()).to.equal("external");
    for (const name of ["library.list", "group.put"]) {
      const error = await plugin.commands.invoke(name, {}, systemContext()).then(() => expect.fail("command must fail"), (e: Error) => e);
      expect(error.message).to.match(/suspend/i);
    }
    expect(() => q.runtime.venue.refreshDefinitions(true)).to.throw(/suspend/i);
    expect(() => plugin.exportArchive(true)).to.throw(/suspend/i);
    expect(() => q.frame()).to.throw(/suspend/i);
    expect((await plugin.getHealth()).status).to.equal("ERROR");
    expect(() => q.runtime.faders.putLive(q.runtime.faders.get("raw"))).to.throw(/suspend/i);
    await delay(LIVE_WRITE_DELAY_MS + 30);
    q.runtime.store.flushLive();
    await plugin.stop();
    expect(q.paths.map(file => readFileSync(file))).to.deep.equal(partial);
    writeFileSync(q.paths[1], q.original[1]);
    const caller = await connect({ dataRoot: otherRoot, configPath: path.join(otherRoot, "machine", "config.json"), offline: true, token: async () => "" });
    try { expect(q.paths.map(file => readFileSync(file))).to.deep.equal(q.original); }
    finally { await caller.close(); }
  });

  it("checks the whole recovery journal before touching a member and resumes interrupted recovery", () => {
    const files = [0, 1].map(i => ({ file: path.relative(root, t.paths[i]).split(path.sep).join("/"), before: t.original[i], after: Buffer.from("new") }));
    prepareMigrationJournal(root, files);
    writeFileSync(t.paths[0], "new");
    writeFileSync(t.paths[1], "external");
    expect(() => recoverDefinitionMigration(root)).to.throw(t.paths[1].split(path.sep).at(-1)!);
    expect(() => new LightPlugin({ dataRoot: root, eventBus: new EventBus(), midiNative: null })).to.throw(/migration/i);
    expect(readFileSync(t.paths[0], "utf8")).to.equal("new");
    expect(readFileSync(t.paths[1], "utf8")).to.equal("external");
    writeFileSync(t.paths[1], t.original[1]);
    recoverDefinitionMigration(root);
    expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
    expect(existsSync(path.join(root, ".definition-migration.pending.json"))).to.equal(false);
  });
});
