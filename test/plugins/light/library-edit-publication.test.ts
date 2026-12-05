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
import fs, { chmodSync, statSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
  runtime.store.writeManifest("show.json", { venue: "venue" });
  other.writeManifest("show.json", { venue: "venue" });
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

  for (const change of ["deleted", "both deleted", "replaced", "overwritten"] as const) {
    it(`refuses a ${change} pending journal at commit and preserves the authentic history boundary`, () => {
      const pending = path.join(root, ".definition-migration.pending.json");
      const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
      const wrong = Buffer.from("other transaction");
      const foreign = Buffer.from(JSON.stringify({ version: 1, members: [{ file: path.relative(root, t.paths[0]).split(path.sep).join("/"),
        before: wrong.toString("base64"), beforeHash: hash(wrong), afterHash: hash(swap) }] }));
      let stamp = "";
      let original: Buffer = Buffer.alloc(0);
      const refresh = t.runtime.venue.prepareDefinitionRefresh.bind(t.runtime.venue);
      t.runtime.venue.prepareDefinitionRefresh = (...args) => {
        const adopt = refresh(...args);
        original = readFileSync(pending);
        stamp = z.object({ stamp: z.string() }).parse(JSON.parse(original.toString())).stamp;
        if (change === "replaced") {
          writeFileSync(pending + ".foreign", foreign);
          renameSync(pending + ".foreign", pending);
        } else if (change === "overwritten") writeFileSync(pending, foreign);
        else {
          rmSync(pending);
          if (change === "both deleted") rmSync(path.join(root, readdirSync(root).find(name => name.endsWith(".prepared"))!));
        }
        return adopt;
      };
      expect(() => publishDefinitionMigration(t.input)).to.throw(/journal changed|needs recovery/);
      expect(readMigrationHistory(root, stamp, path.relative(root, t.paths[0]).split(path.sep).join("/"))).to.equal(undefined);
      if (change === "replaced" || change === "overwritten") {
        expect(t.runtime.store.quarantined).to.equal(true);
        expect(readFileSync(pending)).to.deep.equal(foreign);
        expect(() => recoverDefinitionMigration(root)).to.throw(/conflicting/i);
        if (change === "overwritten") writeFileSync(pending, original);
        else rmSync(pending);
        recoverDefinitionMigration(root);
      } else expect(t.runtime.store.quarantined).to.equal(false);
      expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
      expect(readdirSync(root).some(name => name.endsWith(".prepared"))).to.equal(false);
    });
  }

  it("refuses to report success when the receipt differs immediately after publication", () => {
    const link = fs.linkSync;
    let receipt: string | undefined;
    try {
      fs.linkSync = (existing, file) => {
        link(existing, file);
        if (typeof file === "string" && path.basename(path.dirname(file)) === "definition-migrations") {
          receipt = file;
          writeFileSync(file, "foreign history");
        }
      };
      syncBuiltinESMExports();
      expect(() => publishDefinitionMigration(t.input)).to.throw(/needs recovery/);
    } finally { fs.linkSync = link; syncBuiltinESMExports(); }
    expect(t.runtime.store.quarantined).to.equal(true);
    expect(receipt).to.be.a("string");
    expect(readFileSync(receipt!, "utf8")).to.equal("foreign history");
    expect(() => recoverDefinitionMigration(root)).to.throw(/conflicting/i);
    rmSync(receipt!);
    recoverDefinitionMigration(root);
    expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
  });

  it("fences a missing pending journal when a member no longer matches either captured image", () => {
    const refresh = t.runtime.venue.prepareDefinitionRefresh.bind(t.runtime.venue);
    t.runtime.venue.prepareDefinitionRefresh = (...args) => {
      const adopt = refresh(...args);
      rmSync(path.join(root, ".definition-migration.pending.json"));
      writeFileSync(t.paths[3], "foreign");
      return adopt;
    };
    expect(() => publishDefinitionMigration(t.input)).to.throw(/needs recovery/);
    expect(t.runtime.store.quarantined).to.equal(true);
    expect(readFileSync(t.paths[3], "utf8")).to.equal("foreign");
    expect(readFileSync(t.paths[0])).to.deep.equal(swap);
    expect(() => recoverDefinitionMigration(root)).to.throw("looks/child.json");
    writeFileSync(t.paths[3], t.original[3]);
    recoverDefinitionMigration(root);
    expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
  });

  it("preserves ordinary permission bits despite umask and keeps new files subject to it", function () {
    if (process.platform === "win32") this.skip();
    const old = process.umask(0o022);
    try {
      chmodSync(t.paths[1], 0o660);
      let written = 0;
      expect(() => publishDefinitionMigration(t.input, (...args) => {
        writeWhole(...args);
        if (++written === 3) throw new Error("abort");
      })).to.throw("abort");
      expect(statSync(t.paths[1]).mode & 0o7777).to.equal(0o660);
      expect(() => publishDefinitionMigration(t.input, (...args) => {
        if (args[0] === t.paths[1]) chmodSync(t.paths[1], 0o600);
        writeWhole(...args);
      })).to.throw("member changed");
      expect(statSync(t.paths[1]).mode & 0o7777).to.equal(0o600);
      expect(t.paths.map(file => readFileSync(file))).to.deep.equal(t.original);
      chmodSync(t.paths[1], 0o660);
      publishDefinitionMigration(t.input);
      expect(statSync(t.paths[1]).mode & 0o7777).to.equal(0o660);
      const fresh = path.join(root, "new-file");
      writeWhole(fresh, Buffer.from("a"), true);
      expect(statSync(fresh).mode & 0o7777).to.equal(0o644);
      writeWhole(fresh, Buffer.from("b"), false, undefined, 0o4660);
      expect(statSync(fresh).mode & 0o7777).to.equal(0o660);
    } finally { process.umask(old); }
  });

  for (const version of [1, 2]) it(`refuses every V${version} rollback write while a peer show belongs to a different venue`, () => {
    const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const files = [0, 3].map(i => ({ file: path.relative(root, t.paths[i]).split(path.sep).join("/"),
      before: t.original[i], after: Buffer.concat([t.original[i], Buffer.from(" ")]) }));
    if (version === 2) prepareMigrationJournal(root, files);
    else writeFileSync(path.join(root, ".definition-migration.pending.json"), JSON.stringify({ version: 1,
      members: files.map(({ file, before, after }) => ({ file, before: before.toString("base64"), beforeHash: hash(before), afterHash: hash(after) })) }));
    for (const f of files) writeFileSync(path.join(root, f.file), f.after);
    const manifest = path.join(root, "shows", "other", "show.json");
    writeFileSync(manifest, JSON.stringify({ venue: "another" }));
    expect(() => recoverDefinitionMigration(root)).to.throw(/show changed venue: other/);
    for (const f of files) expect(readFileSync(path.join(root, f.file))).to.deep.equal(f.after);
    expect(existsSync(path.join(root, ".definition-migration.pending.json"))).to.equal(true);
    writeFileSync(manifest, JSON.stringify({ venue: "venue" }));
    recoverDefinitionMigration(root);
    for (const f of files) expect(readFileSync(path.join(root, f.file))).to.deep.equal(f.before);
  });

  it("remaps a child in its exit fade without relaunching it", () => {
    t.runtime.stop("parent");
    const before = t.frame();
    expect(before[0]).to.be.greaterThan(0);
    publishDefinitionMigration(t.input);
    expect(t.frame()).to.deep.equal([before[2], before[1], before[0]]);
    expect(t.runtime.isActive("child")).to.equal(false);
  });

  it("refuses to prepare an exact fader receipt without a fixture binding", () => {
    const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
    expect(() => prepareMigrationJournal(root, [
      { file: relative(t.paths[0]), before: t.original[0], after: swap },
      { file: relative(t.paths[2]), before: t.original[2], after: null, exact: true, mode: 0o600 },
    ])).to.throw(/bindings.+faders\/raw\.json/);
    expect(existsSync(path.join(root, ".definition-migration.pending.json"))).to.equal(false);
  });

  it("suspends V3 rollback before touching any file if a deleted fader has been recreated", () => {
    t.runtime.faders.cancelPendingLive();
    const qxf = t.paths[0];
    const fader = t.paths[2];
    const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
    const mode = statSync(fader).mode & 0o777;
    prepareMigrationJournal(root, [
      { file: relative(qxf), before: t.original[0], after: swap },
      { file: relative(fader), before: t.original[2], after: null, exact: true, mode, bindings: [{ fixture: "lamp", before: "a".repeat(64), after: "b".repeat(64) }] },
    ]);
    writeFileSync(qxf, swap);
    rmSync(fader);
    const replacement = Buffer.from('{"id":"raw","label":"recreated"}');
    writeFileSync(fader, replacement);
    expect(() => recoverDefinitionMigration(root)).to.throw(/faders\/raw\.json/);
    expect(readFileSync(qxf)).to.deep.equal(swap);
    expect(readFileSync(fader)).to.deep.equal(replacement);
    rmSync(fader);
    recoverDefinitionMigration(root);
    expect(readFileSync(qxf)).to.deep.equal(t.original[0]);
    expect(readFileSync(fader)).to.deep.equal(t.original[2]);
  });

  const crashes: { kind: "definition" | "fixture-tracks"; phase: string; transition?: "create" | "delete" }[] = [
    { kind: "definition", phase: "partial write" }, { kind: "definition", phase: "before commit" },
    { kind: "definition", phase: "missing pending" }, { kind: "definition", phase: "damaged pending" }, { kind: "definition", phase: "after commit" },
    { kind: "fixture-tracks", phase: "before commit" }, { kind: "fixture-tracks", phase: "after commit" },
    { kind: "definition", transition: "create", phase: "before commit" }, { kind: "definition", transition: "create", phase: "after commit" },
    { kind: "definition", transition: "delete", phase: "before commit" }, { kind: "definition", transition: "delete", phase: "after commit" },
  ];
  for (const { kind, phase, transition } of crashes) it(`recovers a ${kind} SIGKILL (${transition ? transition + ", " : ""}${phase}) when the offline CLI reopens`, async () => {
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
      const kind = process.argv[3];
      await connect({ ...options, token: async () => "" });
      const transition = process.argv[4];
      const files = process.argv.slice(5).map(file => {
        const before = fs.readFileSync(file);
        const relative = path.relative(options.dataRoot, file).split(path.sep).join("/");
        if (transition && relative.includes("/faders/")) {
          if (transition === "create") fs.rmSync(file);
          else fs.chmodSync(file, 0o660);
          return { file: relative, before: transition === "create" ? null : before, after: transition === "delete" ? null : before,
            mode: 0o660, exact: true, bindings: [{ fixture: "lamp", before: "a".repeat(64), after: "b".repeat(64) }] };
        }
        return { file: relative, before, after: Buffer.concat([before, Buffer.from(" ")]) };
      });
      const pause = () => { fs.writeSync(1, "ready"); fs.readSync(0, Buffer.alloc(1)); };
      const original = fs.rmSync;
      fs.rmSync = (file, ...args) => {
        const pending = file === path.join(options.dataRoot, ".definition-migration.pending.json");
        if (phase === "after commit" && pending && kind === "definition") pause();
        const result = original(file, ...args);
        if (phase === "after commit" && pending && kind === "fixture-tracks") pause();
        return result;
      };
      syncBuiltinESMExports();
      publishMigrationFiles(options.dataRoot, files, kind, {
        write: (...args) => { writeWhole(...args); if (phase === "partial write") pause(); },
        checkPublished: () => {
          if (phase === "missing pending") { fs.rmSync(path.join(options.dataRoot, ".definition-migration.pending.json")); pause(); }
          if (phase === "damaged pending") {
            const pending = path.join(options.dataRoot, ".definition-migration.pending.json");
            const record = JSON.parse(fs.readFileSync(pending, "utf8"));
            // A well-formed V2 envelope with the same members and hashes, but a different identity.
            record.stamp = record.stamp.replace(/^.{4}/, "2016");
            fs.writeFileSync(pending, JSON.stringify(record));
            pause();
          }
          if (phase === "before commit") pause();
        }, requireRecovery: () => {},
      });
    `;
    const indices = kind === "definition" ? [0, transition ? 2 : 3] : [4];
    if (transition) t.runtime.faders.cancelPendingLive();
    const child = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", program, JSON.stringify(options), phase, kind, transition ?? "", ...indices.map(i => t.paths[i])], { stdio: ["pipe", "pipe", "pipe"] });
    const ended = once(child, "exit");
    const pending = path.join(root, ".definition-migration.pending.json");
    try {
      await Promise.race([once(child.stdout, "data"), ended.then(() => { throw new Error("Writer exited before commit checkpoint"); })]);
      const first = indices[0]!;
      expect(readFileSync(t.paths[first])).to.deep.equal(Buffer.concat([t.original[first], Buffer.from(" ")]));
    } finally { child.kill("SIGKILL"); await ended; }
    const anchor = readdirSync(root).find(name => name.endsWith(".prepared"));
    if (phase === "damaged pending") {
      const denied = await connect({ ...options, token: async () => "" }).then(
        async caller => { await caller.close(); return ""; }, (error: Error) => error.message);
      expect(denied).to.match(/conflicting definition migration journal/i);
      expect(anchor).to.be.a("string");
      expect(existsSync(pending)).to.equal(true);
      for (const i of indices) expect(readFileSync(t.paths[i])).to.deep.equal(Buffer.concat([t.original[i], Buffer.from(" ")]));
      return;
    }
    const journal = existsSync(pending) ? pending : anchor && path.join(root, anchor);
    const stamp = kind === "definition" && journal ? z.object({ stamp: z.string() }).parse(JSON.parse(readFileSync(journal, "utf8"))).stamp : undefined;
    const next = await connect({ ...options, token: async () => "" });
    try {
      const historical = stamp ? readMigrationHistory(root, stamp, "venues/venue/fixture-definitions/" + path.basename(t.paths[0])) : undefined;
      for (const i of indices) {
        const before = transition === "create" && i === 2 ? null : t.original[i];
        const after = transition && i === 2 ? transition === "create" ? t.original[i] : null : Buffer.concat([t.original[i], Buffer.from(" ")]);
        const expected = phase === "after commit" ? after : before;
        expect(existsSync(t.paths[i]) ? readFileSync(t.paths[i]) : null).to.deep.equal(expected);
        if (transition && i === 2 && expected && process.platform !== "win32") expect(statSync(t.paths[i]).mode & 0o777).to.equal(0o660);
        if (kind === "definition" && phase === "after commit") {
          const member = historical?.files.get(path.relative(root, t.paths[i]).split(path.sep).join("/"));
          expect(member?.before).to.deep.equal(before);
          expect(member?.after).to.deep.equal(after);
        } else expect(historical).to.equal(undefined);
      }
      expect(existsSync(pending)).to.equal(false);
      expect(readdirSync(root).some(name => name.endsWith(".prepared"))).to.equal(false);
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
