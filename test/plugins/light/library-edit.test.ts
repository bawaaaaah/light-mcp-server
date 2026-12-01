import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { expect } from "chai";
import { z } from "zod";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect } from "../../../src/cli/client.js";
import { MAX_DEFINITION_BYTES } from "../../../src/plugins/light/data/archive-fixtures.js";
import type { ChangeEvent } from "../../../src/plugins/light/data/store.js";
import { applyInstallChanges } from "../../../src/plugins/light/data/install-restore.js";
import { inventoryInstallFiles } from "../../../src/plugins/light/data/install-inventory.js";
import { packArchive, readArchive, applyRestore } from "../../../src/plugins/light/data/archive.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import type { FixtureCarried } from "../../../src/plugins/light/venue/mode-change.js";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-edit.js";
import { publishTrackSwitches } from "../../../src/plugins/light/commands/tracks-publication.js";
import { migrationHistoryFile, readMigrationHistory, prepareMigrationJournal, recoverDefinitionMigrationOnStartup } from "../../../src/plugins/light/data/definition-migration-journal.js";
import { writeWhole } from "../../../src/plugins/light/venue/library.js";
import type { DefinitionCorrectionTargets, GuardedCorrectionResult } from "../../../src/plugins/light/commands/definition-corrections.js";
import type { QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands.js";

const readFixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url));
const rgb = readFixture("par-rgb.qxf");
const imported = (bytes: Buffer): QxfEditSource => ({ kind: "import", base64: bytes.toString("base64") });
const privateFile = (id: string): QxfEditSource => ({ kind: "library", id, action: "edit" });
type Opened = { draft: QxfDraft; version: string; versions: { stamp: string; migration?: boolean }[] };
type Review = { receipt?: { members: number; restored: string[]; remapped: string[] }; id: string; file: string; token: string; unchanged: boolean; previous?: string; usedBy: { id: string }[]; blockers: string[]; references: { fixture: string; carried: { kind: string; from: number; to: number }[] }[]; sharedShows: { id: string }[];
  migration: { fixtures: { id: string; from: string; to?: string; address: { from: number; lastAfter: number } }[]; mappingRequired: string[]; modes: string[];
    irreversiblePatches: {fixture: string; from: string; to: string; reason: string}[];
    aliasModes: { id: string; mode: string; target: string }[];
    beyondReferences: { show: string; fixture: string; id: string; universe: number; addressBefore: number; addressAfter: number }[];
    irreversibleMoves: FixtureCarried[]; hasLosses: boolean; requiresForce: boolean; requiresShared: boolean; unreadable: { id: string; reason: string }[];
    shows: { id: string; carried: FixtureCarried[]; emptied: { id: string; name: string }[] }[]; };
};

describe("private definition editor commands", () => {
  let root: string;
  let plugin: LightPlugin;
  let own: string;
  const run = <T>(name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext()) as Promise<T>;
  const open = (source: QxfEditSource) => run<Opened>("library.edit.open", { source });
  const preview = (source: QxfEditSource, { draft, version }: Opened) => run<Review>("library.edit", { source, draft, version, dryRun: true });
  async function save(source: QxfEditSource, opened: Opened) {
    const { token } = await preview(source, opened);
    return run<Review>("library.edit", { source, draft: opened.draft, version: opened.version, token });
  }
  const failure = (work: Promise<unknown>) => work.then(() => expect.fail("command must fail"), (e: CommandError) => e);

  function newSession() {
    let config: unknown = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    return new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null,
      config: { get: () => config, set: async (c) => { config = c; } }, now: () => Date.UTC(2026, 0, 1) });
  }
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-private-definition-"));
    own = path.join(root, "venues", "default", "fixture-definitions");
    plugin = newSession();
  });
  afterEach(() => rmSync(root, { force: true, recursive: true }));

  it("imports and exports the same single-byte file and restores exact earlier bytes after a private edit", async () => {
    const bytes = readFixture("latin1-eclat.qxf");
    const source = imported(bytes);
    const draft = await open(source);
    const plan = await preview(source, draft);
    const target = path.join(own, plan.file);
    expect(existsSync(target)).to.equal(false);
    const created = await save(source, draft);
    expect(readFileSync(target)).to.deep.equal(bytes);
    const exported = await run<{ base64: string }>("fixture.definition.export", { manufacturer: draft.draft.manufacturer, model: draft.draft.model });
    expect(Buffer.from(exported.base64, "base64")).to.deep.equal(bytes);
    const edit = privateFile(created.id);
    const revision = await open(edit);
    expect(await save(edit, revision)).to.include({ unchanged: true });
    revision.draft.notes = "Essai Ω";
    const changed = await save(edit, revision);
    expect(changed.previous).to.be.a("string");
    expect((await open(edit)).versions.map((v) => v.stamp)).to.include(changed.previous);
    expect(readFileSync(target).equals(bytes)).to.equal(false);
    const restore = { id: created.id, previous: changed.previous };
    const review = await run<Review>("library.edit.restore", { ...restore, dryRun: true });
    expect((await failure(run("library.edit.restore", restore))).detail).to.deep.equal({ stale: true });
    const restored = await run<Review>("library.edit.restore", { ...restore, token: review.token });
    expect(restored.previous).to.be.a("string");
    expect(readFileSync(target)).to.deep.equal(bytes);
  });

  it("signs a review for a second independent offline CLI caller on the same installation", async () => {
    const options = { configPath: path.join(root, "machine", "config.json"), dataRoot: root, offline: true, token: async () => { throw new Error("offline"); } };
    const first = await connect(options);
    const source = imported(rgb);
    const { draft, version } = await first.call<Opened>("library.edit.open", { source });
    const { token } = await first.call<Review>("library.edit", { source, draft, version, dryRun: true });
    await first.close();
    const next = await connect(options);
    try {
      const saved = await next.call<Review>("library.edit", { source, draft, version, token });
      expect(readFileSync(path.join(own, saved.file))).to.deep.equal(rgb);
    } finally {
      await next.close();
    }
  });

  it("excludes a living writer across processes and reclaims its lock after a crash", async () => {
    const source = imported(rgb);
    const opened = await open(source);
    const plan = await preview(source, opened);
    const module = new URL("../../../src/plugins/light/venue/definition-lock.ts", import.meta.url);
    const worker = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", `
      import { withDefinitionLocks } from ${JSON.stringify(module.href)};
      import { readSync, writeSync } from "node:fs";
      withDefinitionLocks([process.argv[1]], false, () => {
        writeSync(1, "ready");
        readSync(0, Buffer.alloc(1));
      });
    `, own], { stdio: ["pipe", "pipe", "pipe"] });
    const stopped = once(worker, "exit");
    try {
      await Promise.race([once(worker.stdout, "data"), stopped.then(() => { throw new Error("writer exited before acquiring the lock"); })]);
      const err = await failure(run("library.edit", { source, ...opened, token: plan.token }));
      expect(err.message).to.include("écriture");
      expect(existsSync(path.join(own, plan.file))).to.equal(false);
    } finally {
      worker.kill("SIGKILL");
      await stopped;
    }
    const created = await run<Review>("library.edit", { source, ...opened, token: plan.token });
    expect(readFileSync(path.join(own, created.file))).to.deep.equal(rgb);
    expect((await preview(source, opened)).blockers).not.to.be.empty;
  });

  it("prevents parallel offline creates of the same model under different file names", async () => {
    const options = { configPath: path.join(root, "machine", "config.json"), dataRoot: root, offline: true };
    const first = await connect({ ...options, token: async () => "" });
    const source = imported(rgb);
    const optionsJson = JSON.stringify(options);
    const module = new URL("../../../src/cli/client.ts", import.meta.url);
    const program = `
      import { connect } from ${JSON.stringify(module.href)};
      import { readSync, writeSync } from "node:fs";
      writeSync(1, "ready");
      readSync(0, Buffer.alloc(1));
      try {
        const cli = await connect({ ...JSON.parse(process.argv[1]), token: async () => "" });
        try { await cli.call("library.edit", JSON.parse(process.argv[2])); }
        finally { await cli.close(); }
      }
      catch { process.exitCode = 2; }
    `;
    const inputs = await Promise.all(["Par RGB", "ParRGB"].map(async (model) => {
      const { draft, version } = await first.call<Opened>("library.edit.open", { source });
      draft.model = model;
      const { token } = await first.call<Review>("library.edit", { source, draft, version, dryRun: true });
      return { source, draft, version, token };
    }));
    await first.close();
    const workers = inputs.map((input) => {
      const proc = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", program, optionsJson, JSON.stringify(input)], { stdio: ["pipe", "pipe", "pipe"] });
      const ended = once(proc, "exit");
      const ready = Promise.race([once(proc.stdout, "data"), ended.then(() => { throw new Error("worker exited before opening the library"); })]);
      return { proc, ended, ready };
    });
    try {
      await Promise.all(workers.map((w) => w.ready));
      for (const { proc } of workers) proc.stdin.end("x");
      const results = await Promise.all(workers.map((w) => w.ended));
      expect(results.filter(([code]) => code === 0)).to.have.length.at.most(1);
      // If both collided while claiming their lock, a plain retry publishes the first proposal.
      if (results.every(([code]) => code === 2)) {
        const retry = await connect({ ...options, token: async () => "" });
        try { await retry.call("library.edit", inputs[0]); }
        finally { await retry.close(); }
      }
      expect(readdirSync(own).filter((name) => name.endsWith(".qxf"))).to.have.length(1);
    } finally {
      for (const { proc } of workers) proc.kill();
    }
  });

  it("refuses an offset swap after a separate offline writer patches the model or changes venue aliases", async () => {
    const importedRgb = imported(rgb);
    const created = await save(importedRgb, await open(importedRgb));
    const source = privateFile(created.id);
    const opened = await open(source);
    opened.draft.modes[0].channels.reverse();
    const plan = await preview(source, opened);
    expect(plan.blockers).to.deep.equal([]);
    const args = { source, ...opened, token: plan.token };
    const cli = await connect({ configPath: path.join(root, "config.json"), dataRoot: root, offline: true, token: async () => "" });
    try {
      await cli.call("venue.fixture.put", { fixture: { id: "rgb", name: "RGB", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 } });
      expect(plugin.venue.fixtures.get("rgb")).to.equal(undefined);
      expect((await failure(run("library.edit", args))).detail).to.deep.equal({ stale: true });
      expect(plugin.venue.fixtures.get("rgb")).to.equal(undefined);
      cli.plugin!.venue.fixtures.delete("rgb");
      cli.plugin!.venue.aliases.put({ id: "test-old", from: { manufacturer: "Test", model: "Old" }, to: { manufacturer: "Test", model: "Par RGB" }, modes: {} });
      expect((await failure(run("library.edit", args))).detail).to.deep.equal({ stale: true });
      expect(readFileSync(path.join(own, created.file))).to.deep.equal(rgb);
    } finally { await cli.close(); }
  });

  it("holds the installation writer through reload, rollback and recovery reload", async () => {
    const importedRgb = imported(rgb);
    const created = await save(importedRgb, await open(importedRgb));
    const source = privateFile(created.id);
    const full = path.join(own, created.file);
    const xml = rgb.toString().replace("</FixtureDefinition>", "<!-- install -->\n</FixtureDefinition>");
    const bytes = Buffer.from(xml);
    expect(bytes.equals(rgb)).to.equal(false);
    const changed = new Map([[path.relative(root, full).split(path.sep).join("/"), bytes]]);
    await run("venue.fixture.put", { fixture: { id: "rgb", manufacturer: "Test", model: "Par RGB", name: "RGB", mode: "3 Channel", universe: 1, address: 1 } });
    const parts = { venue: { id: "default", dir: plugin.venue.store.root }, definitionDirs: [...plugin.venue.libraryDirs] };
    const archive = readArchive(packArchive(parts));
    const backupDate = new Date(2026, 0, 2);
    const phases = new EventEmitter();
    const reloads = [once(phases, "reload-0"), once(phases, "reload-1")];
    let next = 0;
    let done = false;
    const peer = await run<{ id: string }>("show.create", { name: "Peer", open: false });
    const showFiles = () => readdirSync(path.join(root, "shows")).sort();
    const venueFiles = () => readdirSync(path.join(root, "venues")).sort();
    const before = { shows: showFiles(), venues: venueFiles(), peer: readFileSync(path.join(root, "shows", peer.id, "show.json")) };
    const restore = applyInstallChanges(root, inventoryInstallFiles(root), undefined, {
      writes: changed, deletes: new Set(), createFolders: new Set(), removeFolders: new Set(),
    }, async () => {
      const phase = next++;
      phases.emit("reload-" + phase);
      if (!done) await once(phases, "resume");
      if (phase === 0) throw new Error("reload failed");
    });
    const failed = failure(restore);
    try {
      for (const [index, entered] of reloads.entries()) {
        await entered;
        expect(readFileSync(full)).to.deep.equal(index ? rgb : bytes);
        const opened = await open(source);
        opened.draft.notes = "Concurrent edit";
        const plan = await preview(source, opened);
        expect((await failure(run("library.edit", { source, ...opened, token: plan.token }))).message).to.match(/écriture|writer/);
        expect(() => applyRestore(archive, plugin.restoreTargets(), "missing", path.join(root, "backups", "show-restore"))).to.throw(/écriture|writer/);
        for (const [command, args] of [
          ["show.create", { name: "Copy", venue: "copy", open: false }],
          ["show.venue.detach", { show: peer.id }],
          ["show.reset", { venue: true }],
          ["show.reset", { venue: false }],
          ["backup.create", { label: "manual" }],
        ] as const) expect((await failure(run(command, args))).message).to.match(/écriture|writer/);
        expect(() => packArchive(parts)).to.throw(/écriture|writer/);
        expect(plugin.autoBackup(backupDate)).to.equal(undefined);
        expect(readdirSync(path.join(root, "backups")).filter(name => name.endsWith(".lightshow"))).to.deep.equal([]);
        expect(showFiles()).to.deep.equal(before.shows);
        expect(venueFiles()).to.deep.equal(before.venues);
        expect(readFileSync(path.join(root, "shows", peer.id, "show.json"))).to.deep.equal(before.peer);
        expect(readdirSync(path.join(root, "backups")).some(name => name.includes("avant-reinitialisation"))).to.equal(false);
        expect(readFileSync(full)).to.deep.equal(index ? rgb : bytes);
        phases.emit("resume");
      }
      expect((await failed).message).to.equal("reload failed");
      expect(readFileSync(full)).to.deep.equal(rgb);
      const backupName = plugin.autoBackup(backupDate);
      expect(backupName).to.be.a("string");
      const saved = readArchive(readFileSync(path.join(root, "backups", backupName!)));
      expect(Object.values(saved.fixtures).map(data => Buffer.from(data))).to.deep.include(rgb);
      const edit = await open(source);
      edit.draft.notes = "Recovered";
      expect((await save(source, edit)).unchanged).to.equal(false);
    } finally {
      done = true;
      phases.emit("resume");
      await failed;
    }
  });

  it("keeps a third-party edit made after the history copy and before atomic publication", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const target = path.join(own, created.file);
    const edit = privateFile(created.id);
    const opened = await open(edit);
    opened.draft.notes = "planned";
    const plan = await preview(edit, opened);
    const store = plugin.venue.store;
    const backup = store.backup.bind(store);
    const concurrent = Buffer.concat([rgb, Buffer.from("<!-- external edit -->")]);
    store.backup = (...args) => {
      const stamp = backup(...args);
      writeFileSync(target, concurrent);
      return stamp;
    };
    const err = await failure(run("library.edit", { source: edit, ...opened, token: plan.token }));
    expect(err.detail).to.deep.equal({ stale: true });
    expect(readFileSync(target)).to.deep.equal(concurrent);
    expect((await open(edit)).versions).to.deep.equal([]);
  });

  it("rejects oversized input and encoded output at the archive limit", async () => {
    // For a 4 MiB limit, these first two over-limit lengths have the same padded size as a valid file.
    for (const excess of [1, 2, 3]) {
      const oversized = imported(Buffer.alloc(MAX_DEFINITION_BYTES + excess));
      expect((await failure(open(oversized))).message).to.include("4 Mio");
    }
    const source = imported(rgb);
    const draft = await open(source);
    draft.draft.notes = "x".repeat(MAX_DEFINITION_BYTES);
    const err = await failure(preview(source, draft));
    expect(err.message).to.include("4 Mio");
    expect(existsSync(path.join(own, "Test-Par-RGB.qxf"))).to.equal(false);
  });

  it("validates a new draft, binds the preview to its content, checks rights on each command and redacts events", async () => {
    const source = { kind: "empty" } as const;
    const draft = await open(source);
    expect(draft.draft.channels).to.deep.equal([]);
    expect((await failure(preview(source, draft))).code).to.equal("invalid");
    Object.assign(draft.draft, (await open(imported(rgb))).draft);
    const { token } = await preview(source, draft);
    draft.draft.notes = "private draft payload";
    expect((await failure(run("library.edit", { ...draft, source, token }))).detail).to.deep.equal({ stale: true });
    const events: unknown[] = [];
    plugin.commands.onCommand((e) => events.push(e));
    // A read-only account opens the editor to read (decision of 2026-12-01) and saves nothing.
    const viewer = { origin: "mcp" as const, can: (r: string) => r === "dashboards:view" };
    expect(((await plugin.commands.invoke("library.edit.open", { source: imported(rgb) }, viewer)) as Opened).draft.model).to.equal("Par RGB");
    for (const name of ["library.edit", "library.edit.restore"]) {
      const e = await failure(plugin.commands.invoke(name, {}, viewer));
      expect(e.code).to.equal("forbidden");
    }
    await save(source, draft);
    expect(JSON.stringify(events)).not.to.include("private draft payload");
  });

  it("saves no-fade ranges for the exact mode, rejects stale writes and ignores a changed channel layout", async () => {
    mkdirSync(own, { recursive: true });
    const file = path.join(own, "range.qxf");
    const bytes = rgb.toString().replace('<Mode Name="3 Channel">', '<Mode Name="3-CH"><Channel Number="0">Red</Channel></Mode><Mode Name="3 Channel">');
    writeFileSync(file, bytes);
    const fixture = "range";
    plugin.venue.fixtures.put({ id: fixture, name: fixture, manufacturer: "Test", model: "Par RGB", mode: "3 Channel", address: 1, universe: 1,
      overrides: { tracks: { enabled: true, fade: ["Red"] } } });
    const source = privateFile("venue/range.qxf");
    async function selection() {
      const { version } = await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source, version: (await open(source)).version });
      return { fixture, version };
    }
    type View = GuardedCorrectionResult<{ stale: boolean; rules: unknown[] }>;
    const get = (correctionTarget: {fixture: string; version: string}) => run<View>("venue.fixture.fadeRanges.get", { fixture, correctionTarget });
    const selected = await selection();
    const target = { ...selected, settingsVersion: (await get(selected)).settingsVersion };
    const put = (rules: unknown[]) => run<View>("venue.fixture.fadeRanges.put", { fixture, correctionTarget: target, rules });
    const rule = { offset: 0, min: 100, max: 100 };
    for (const invalid of [{...rule, min: 101}, {...rule, max: 256}, {...rule, offset: 3}]) await failure(put([invalid]));
    expect((await put([rule])).value.rules).to.deep.equal([rule]);
    expect((await failure(put([]))).detail).to.deep.equal({ staleCorrection: true });
    plugin = newSession();
    const resolved = plugin.venue.resolve(fixture);
    expect(!("error" in resolved) && resolved.tracks?.ranges?.get(0)).to.deep.equal([rule]);
    plugin.venue.fixtures.put({ ...plugin.venue.fixtures.get(fixture)!, mode: "3ch" });
    await failure(get(await selection()));
    plugin.venue.fixtures.put({ ...plugin.venue.fixtures.get(fixture)!, mode: "3 Channel" });
    writeFileSync(file, bytes.replaceAll('Number="0">Red', 'Number="0">Blue'));
    plugin.venue.refreshDefinitions(true);
    expect((await get(await selection())).value).to.include({ stale: true });
  });

  it("explains explicit manual-channel dependencies from the guarded output of the exact model and mode", async () => {
    mkdirSync(own, { recursive: true });
    const file = path.join(own, "program.qxf");
    const bytes = rgb.toString().replace('<Mode Name="3 Channel">', '<Channel Name="Program"/><Mode Name="Other"><Channel Number="0">Green</Channel></Mode><Mode Name="3 Channel">')
      .replace('<Channel Number="2">Blue</Channel>', '<Channel Number="2">Program</Channel>');
    writeFileSync(file, bytes);
    for (const [id, mode, address] of [["first", "3 Channel", 5], ["second", "3 Channel", 11], ["other", "Other", 20]] as const)
      plugin.venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Par RGB", mode, address, universe: 1 });
    plugin.venue.aliases.put({ id: modelKey("Test", "Former"), from: { manufacturer: "Test", model: "Former" },
      to: { manufacturer: "Test", model: "Par RGB" }, modes: { Old: "3 Channel" } });
    plugin.venue.fixtures.put({ id: "alias", name: "Alias", manufacturer: "Test", model: "Former", mode: "Old", address: 31, universe: 1 });
    const fixture = "first";
    const source = privateFile("venue/program.qxf");
    async function selection() {
      const { version } = await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source, version: (await open(source)).version });
      return { fixture, version };
    }
    type View = GuardedCorrectionResult<{ stale: boolean; rules: unknown[] }>;
    const get = (target: { fixture: string; version: string }) => run<View>("venue.fixture.dependencies.get", { fixture, correctionTarget: target });
    const selected = await selection();
    const correctionTarget = { ...selected, settingsVersion: (await get(selected)).settingsVersion };
    const rule = { selector: 2, min: 100, max: 150, blocked: [0, 1] };
    const put = (rules: unknown[]) => run<View>("venue.fixture.dependencies.put", { fixture, correctionTarget, rules });
    for (const invalid of [{ ...rule, blocked: [2] }, { ...rule, selector: 3 }, { ...rule, max: 99 }]) await failure(put([invalid]));
    const motion = await run("position.list", {});
    const safetyRules = await run("rule.list", {});
    const frame = plugin.engine.output.get(1).slice();
    const frames = plugin.engine.frames;
    const zero = { ...rule, min: 0, max: 0 };
    const saved = await put([rule, zero]);
    expect(saved.value.rules).to.deep.equal([rule, zero]);
    expect(plugin.engine.output.get(1)).to.deep.equal(frame);
    expect(plugin.engine.frames).to.equal(frames);
    expect(await run("position.list", {})).to.deep.equal(motion);
    expect(await run("rule.list", {})).to.deep.equal(safetyRules);
    expect((await failure(put([]))).detail).to.deep.equal({ staleCorrection: true });
    const explain = (channel: number) => run<{blockedBy?: unknown[]}>("dmx.explain", { universe: 1, channel });
    expect((await explain(5)).blockedBy).to.equal(undefined); // no frame rendered yet, including a range starting at zero
    plugin.engine.park(1, 7, 1);
    plugin.engine.park(1, 33, 100);
    for (const value of [99, 100, 150, 151]) {
      plugin.engine.park(1, 13, value);
      plugin.engine.render();
      expect((await explain(11)).blockedBy).to.deep.equal(value >= 100 && value <= 150
        ? [{ selector: 2, channel: 13, name: "Program", value, min: 100, max: 150 }] : undefined);
      expect((await explain(5)).blockedBy).to.equal(undefined);
      expect((await explain(20)).blockedBy).to.equal(undefined);
    }
    expect((await explain(31)).blockedBy).to.deep.equal([{ selector: 2, channel: 33, name: "Program", value: 100, min: 100, max: 150 }]);
    await run("venue.fixture.presence", { fixtures: ["alias"], present: false });
    expect((await explain(31)).blockedBy).to.equal(undefined);
    await run("rule.put", { where: "venue", rule: { id: "limit", name: "Limit", level: "venue", target: { channel: "Program" }, max: 135, locked: true } });
    plugin.engine.render();
    expect((await explain(11)).blockedBy).to.deep.equal([{ selector: 2, channel: 13, name: "Program", value: 135, min: 100, max: 150 }]);
    writeFileSync(file, bytes.replace('Number="0">Red', 'Number="0">Blue'));
    plugin.venue.refreshDefinitions(true);
    expect((await explain(11)).blockedBy).to.equal(undefined);
    const fresh = await selection();
    const stale = await get(fresh);
    expect(stale.value).to.include({ stale: true });
    expect(stale.value.rules).to.deep.equal([]);
    const cleared = await run<View>("venue.fixture.dependencies.put", { fixture, correctionTarget: { ...fresh, settingsVersion: stale.settingsVersion }, rules: [] });
    expect(cleared.value).to.include({ stale: false });
    expect((await failure(put([]))).detail).to.deep.equal({ staleCorrection: true });
  });

  it("suppresses a declaration and rejects edits in personalities affected by a native capability alias", async () => {
    mkdirSync(own, { recursive: true });
    const file = path.join(own, "native.qxf");
    const source = privateFile("venue/native.qxf");
    writeFileSync(file, rgb);
    const fixture = "test";
    plugin.venue.fixtures.put({ id: fixture, name: fixture, manufacturer: "Test", model: "Par RGB", mode: "3 Channel", address: 4, universe: 1 });
    const select = async () => ({ fixture, version: (await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source, version: (await open(source)).version })).version });
    const before = await select();
    const rules = [{ selector: 0, min: 0, max: 255, blocked: [1] }];
    const read = (correctionTarget: typeof before) => run<GuardedCorrectionResult<unknown>>("venue.fixture.dependencies.get", { fixture, correctionTarget });
    const put = (correctionTarget: typeof before & { settingsVersion: string }) => run<GuardedCorrectionResult<unknown>>("venue.fixture.dependencies.put", { fixture, correctionTarget, rules });
    const saved = await read(before);
    const stored = await put({ ...before, settingsVersion: saved.settingsVersion });
    plugin.engine.render();
    const explain = () => run<{ blockedBy?: unknown[] }>("dmx.explain", { universe: 1, channel: 5 });
    expect((await explain()).blockedBy).to.have.length(1);
    for (const target of ["Gobo", "Strobe"]) {
      const alias = '<Capability Min="0" Max="255"><Alias Mode="3 Channel" Channel="Green" With="' + target + '"/></Capability>';
      writeFileSync(file, rgb.toString().replace('Preset="IntensityRed"/>', 'Preset="IntensityRed">' + alias + "</Channel>"));
      const selection = await select();
      expect((await explain()).blockedBy).to.equal(undefined);
      expect((await failure(read(selection))).message).to.include("QLC+");
      const key = plugin.venue.modelKeyOf(plugin.venue.fixtures.get(fixture)!)!;
      const previous = plugin.venue.models.get(key);
      expect((await failure(put({ ...selection, settingsVersion: stored.settingsVersion }))).message).to.include("QLC+");
      expect(plugin.venue.models.get(key)).to.deep.equal(previous);
    }
  });

  it("edits dependencies in the effective Latin-1 model record without shadowing its other corrections after reload", async () => {
    mkdirSync(own, { recursive: true });
    const source = privateFile("venue/latin.qxf");
    const bytes = readFixture("latin1-eclat.qxf");
    writeFileSync(path.join(own, "latin.qxf"), bytes);
    const { draft, version } = await open(source);
    const fixture = "legacy";
    const broken = (name: string) => Buffer.from(name, "latin1").toString("utf8");
    const patch = plugin.venue.fixtures.put({ id: fixture, name: fixture, manufacturer: broken(draft.manufacturer), model: broken(draft.model), mode: draft.modes[0]!.name, universe: 1, address: 1 });
    const id = modelKey(draft.manufacturer, draft.model);
    const heads = { follow: false };
    plugin.venue.models.put({ id, manufacturer: draft.manufacturer, model: draft.model, overrides: { heads } });
    expect(plugin.venue.modelKeyOf(patch)).not.to.equal(id);
    expect(plugin.venue.overridesOf(patch).heads).to.deep.equal(heads);
    const selection = { fixture, version: (await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source, version })).version };
    const read = () => run<GuardedCorrectionResult<{ rules: unknown[] }>>("venue.fixture.dependencies.get", { fixture, correctionTarget: selection });
    const put = async (rules: unknown[]) => run("venue.fixture.dependencies.put", { fixture, correctionTarget: { ...selection, settingsVersion: (await read()).settingsVersion }, rules });
    const expectedRules = [{ selector: 0, min: 100, max: 255, blocked: [1] }];
    await put(expectedRules);
    plugin = newSession();
    expect(plugin.venue.models.list().map(m => m.id)).to.deep.equal([id]);
    expect(plugin.venue.overridesOf(patch).heads).to.deep.equal(heads);
    expect((await read()).value.rules).to.deep.equal(expectedRules);
    await put([]);
    expect(plugin.venue.models.get(id)?.overrides).to.deep.equal({ heads });
  });

  it("lists only fixtures resolving the exact saved file and mode, including an alias, and keeps overrides outside QXF history", async () => {
    const shared = path.join(root, "fixtures");
    mkdirSync(shared, { recursive: true });
    mkdirSync(own, { recursive: true });
    const bytes = readFixture("wheel-spot.qxf");
    writeFileSync(path.join(shared, "wheel.qxf"), bytes);
    writeFileSync(path.join(own, "wheel.qxf"), bytes);
    const source = privateFile("venue/wheel.qxf");
    const shadow = { kind: "library", id: "shared/wheel.qxf", action: "copy" } as const;
    const targets = async (from: QxfEditSource) => run<DefinitionCorrectionTargets>("library.edit.fixtures", { source: from, version: (await open(from)).version });
    plugin.venue.aliases.put({ id: modelKey("Test", "Former"), from: { manufacturer: "Test", model: "Former" }, to: { manufacturer: "Test", model: "Wheel Spot" }, modes: { Old: "Standard" } });
    for (const [id, model, mode, address] of [["direct", "Wheel Spot", "Standard", 1], ["alias", "Former", "Old", 11], ["unknown", "Wheel Spot", "Missing", 21]] as const) {
      plugin.venue.fixtures.put({ id, name: id, manufacturer: "Test", model, mode, universe: 1, address });
    }
    expect((await targets(shadow)).fixtures).to.be.empty;
    const withoutPatchAccess = { origin: "ui" as const, can: (right: string) => right === "show:write" };
    expect((await failure(plugin.commands.invoke("library.edit.fixtures", { source, version: (await open(source)).version }, withoutPatchAccess))).code).to.equal("forbidden");
    const snapshot = await targets(source);
    expect(snapshot.fixtures.map(({ id, mode }) => [id, mode])).to.deep.equal([["alias", "Standard"], ["direct", "Standard"]]);
    const selection = { fixture: "alias", version: snapshot.version };
    const get = () => run<GuardedCorrectionResult<{ changeMs: number }>>("venue.wheel.get", { id: "alias", correctionTarget: selection });
    const { settingsVersion } = await get();
    await run("venue.wheel.put", { id: "alias", scope: "model", wheel: { changeMs: 405 }, correctionTarget: { ...selection, settingsVersion } });
    expect((await run<{ changeMs: number }>("venue.wheel.get", { id: "direct" })).changeMs).to.equal(405);
    const ownWheel = { ...selection, settingsVersion: (await get()).settingsVersion };
    await run("venue.wheel.put", { id: "alias", scope: "fixture", wheel: { changeMs: 650 }, correctionTarget: ownWheel });
    expect((await get()).value.changeMs).to.equal(650);
    expect((await failure(run("venue.wheel.get", { id: "alias", correctionTarget: ownWheel }))).detail).to.deep.equal({ staleCorrection: true });
    expect((await run<{ changeMs: number }>("venue.wheel.get", { id: "direct" })).changeMs).to.equal(405);
    expect((await failure(run("venue.wheel.clear", { id: "alias", scope: "fixture", correctionTarget: ownWheel }))).detail).to.deep.equal({ staleCorrection: true });
    expect((await get()).value.changeMs).to.equal(650);
    expect(readFileSync(path.join(own, "wheel.qxf"))).to.deep.equal(bytes);
    expect((await open(source)).versions).to.be.empty;
    expect((await failure(plugin.commands.invoke("venue.wheel.clear", { id: "alias", scope: "fixture", correctionTarget: ownWheel }, { origin: "ui", can: (r) => r === "dashboards:view" }))).code).to.equal("forbidden");
    const currentTarget = { ...selection, settingsVersion: (await get()).settingsVersion };
    rmSync(path.join(own, "wheel.qxf"));
    expect((await targets(shadow)).fixtures).to.have.length(2);
    expect((await failure(run("venue.wheel.clear", { id: "alias", scope: "fixture", correctionTarget: currentTarget }))).detail).to.deep.equal({ staleCorrection: true });
  });

  it("sets and clears the selected fixture’s halo while its model keeps its own correction", async () => {
    const source = privateFile("venue/wash.qxf");
    mkdirSync(own, { recursive: true });
    writeFileSync(path.join(own, "wash.qxf"), readFixture("wash-zones.qxf"));
    plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 1 });
    const targets = await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source, version: (await open(source)).version });
    const selection = { fixture: "wash", version: targets.version };
    type View = GuardedCorrectionResult<{ follow: boolean; overrides: { model?: { follow?: boolean }; fixture?: { follow?: boolean } } }>;
    const get = await run<View>("venue.fixture.heads", { fixture: "wash", correctionTarget: selection });
    const change = (name: string, scope: "model" | "fixture", previous: View, fields?: { follow: boolean }) =>
      run<View>(name, { fixture: "wash", scope, ...fields, correctionTarget: { ...selection, settingsVersion: previous.settingsVersion } });
    const model = await change("venue.fixture.heads.set", "model", get, { follow: false });
    const fixtureCorrection = await change("venue.fixture.heads.set", "fixture", model, { follow: true });
    expect(fixtureCorrection.value.overrides).to.deep.equal({ model: { follow: false }, fixture: { follow: true } });
    const cleared = await change("venue.fixture.heads.clear", "fixture", fixtureCorrection);
    expect(cleared.value.follow).to.equal(false);
  });

  it("refuses guarded corrections when the patch, a bulk target or source bytes change before the write", async () => {
    const created = await save(imported(rgb), await open(imported(rgb)));
    const source = privateFile(created.id);
    const { version } = await open(source);
    const patch = (id: string, address: number) => plugin.venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address });
    patch("a", 1);
    patch("b", 11);
    const targets = () => run<DefinitionCorrectionTargets>("library.edit.fixtures", { source, version });
    const select = async () => {
      const selection = { fixture: "a", version: (await targets()).version };
      const { settingsVersion } = await run<GuardedCorrectionResult<unknown>>("venue.tracks.get", { fixture: "a", correctionTarget: selection });
      return { ...selection, settingsVersion };
    };
    const first = await select();
    const setTracks = (correctionTarget: typeof first, fixtures: string[]) => run("venue.tracks.put", { fixtures, enabled: true, correctionTarget });
    expect((await failure(setTracks(first, ["a", "not-selected"]))).detail).to.deep.equal({ staleCorrection: true });
    expect(plugin.venue.fixtures.get("a")?.overrides).to.equal(undefined);
    patch("b", 23);
    expect((await failure(setTracks(first, ["a", "b"]))).detail).to.deep.equal({ staleCorrection: true });
    const second = await select();
    await setTracks(second, ["a", "b"]);
    expect(plugin.venue.fixtures.get("b")?.overrides?.tracks?.enabled).to.equal(true);
    const third = await select();
    writeFileSync(path.join(own, created.file), Buffer.concat([rgb, Buffer.from("\n")]));
    expect((await failure(run("venue.tracks.clear", { fixture: "a", correctionTarget: third }))).detail).to.deep.equal({ staleCorrection: true });
    expect((await failure(targets())).detail).to.deep.equal({ stale: true });
  });

  async function pairedTracks() {
    const source = imported(rgb);
    const definition = privateFile((await save(source, await open(source))).id);
    const { version } = await open(definition);
    for (const [id, address] of [["a", 1], ["b", 11]] as const) {
      plugin.venue.fixtures.put({ id, name: id, manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address });
    }
    const targets = () => run<DefinitionCorrectionTargets>("library.edit.fixtures", { source: definition, version });
    const select = async () => {
      const selection = { fixture: "a", version: (await targets()).version };
      const { settingsVersion } = await run<GuardedCorrectionResult<unknown>>("venue.tracks.get", { fixture: "a", correctionTarget: selection });
      return { ...selection, settingsVersion };
    };
    return { select, targets, dir: path.join(plugin.venue.store.root, "fixtures") };
  }

  it("leaves identical guarded fixture corrections byte-exact and preserves external fields on a real change", async () => {
    const { select, dir } = await pairedTracks();
    const selection = await select();
    const { venue } = plugin;
    const file = path.join(dir, "a.json");
    const { tags: _tags, ...withoutDefaults } = venue.fixtures.get("a")!;
    const original = Buffer.from(JSON.stringify(withoutDefaults).slice(0, -1) + ',"hardwareSerial":9007199254740993,"__proto__":{"power":1e4}}');
    writeFileSync(file, original);
    const history = () => venue.fixtures.versions("a");
    const initial = history();
    const notices: ChangeEvent[] = [];
    venue.store.onChange(event => notices.push(event));
    const put = (enabled: boolean, correctionTarget: typeof selection) => run("venue.tracks.put", { fixtures: ["a"], enabled, correctionTarget });
    await put(false, selection);
    await run("venue.tracks.clear", { fixture: "a", correctionTarget: selection });
    expect(readFileSync(file)).to.deep.equal(original);
    expect(history()).to.deep.equal(initial);
    expect(notices).to.be.empty;

    await put(true, selection);
    const changed = readFileSync(file, "utf8");
    expect(changed).to.include("9007199254740993").and.to.include("1e4").and.to.include('"__proto__"');
    expect(JSON.parse(changed)).not.to.have.property("tags");
    expect(venue.fixtures.get("a")?.overrides?.tracks).to.deep.equal({ enabled: true });
    expect(venue.fixtures.get("a")?.tags).to.deep.equal([]);
    expect(history()).to.have.length(initial.length + 1);
    expect(venue.store.readHistoryBytes(history()[0]!.stamp, "fixtures/a.json")).to.deep.equal(original);
    await put(true, await select());
    expect(readFileSync(file, "utf8")).to.equal(changed);
    expect(history()).to.have.length(initial.length + 1);
    expect(notices).to.deep.equal([{ collection: "fixtures", id: "a", kind: "put" }]);
    const withTrackMetadata = changed.replace('"enabled": true', '"enabled": true, "vendor": 1e3');
    writeFileSync(file, withTrackMetadata);
    await put(false, await select());
    const disabled = readFileSync(file, "utf8");
    expect(disabled).to.include("1e3");
    expect(JSON.parse(disabled)).to.have.nested.property("overrides.tracks").that.deep.equals({ vendor: 1000 });
    await put(false, await select());
    expect(readFileSync(file, "utf8")).to.equal(disabled);
    expect(history()).to.have.length(initial.length + 2);
    expect(notices).to.have.length(2);
  });

  it("changes only the edited model correction and refuses to remove a wheel slot carrying external metadata", async () => {
    const source = imported(readFixture("wheel-spot.qxf"));
    const definition = privateFile((await save(source, await open(source))).id);
    const { version } = await open(definition);
    const key = modelKey("Test", "Wheel Spot");
    const { venue } = plugin;
    venue.fixtures.put({ id: "a", name: "A", manufacturer: "Test", model: "Wheel Spot", mode: "Standard", universe: 1, address: 1 });
    const wheel = (color: string) => ({ slots: { "10": { color } } });
    venue.models.put({ id: key, manufacturer: "Test", model: "Wheel Spot", overrides: { wheel: wheel("#ff0000") } });
    const targets = await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source: definition, version });
    const selection = { fixture: "a", version: targets.version };
    const select = async (heads = false) => {
      const { settingsVersion } = heads
        ? await run<GuardedCorrectionResult<unknown>>("venue.fixture.heads", { fixture: "a", correctionTarget: selection })
        : await run<GuardedCorrectionResult<unknown>>("venue.wheel.get", { id: "a", correctionTarget: selection });
      return { ...selection, settingsVersion };
    };
    const start = await select();
    const file = path.join(venue.store.root, "models", key + ".json");
    const original = Buffer.from(JSON.stringify({ ...venue.models.get(key), overrides: { wheel: { slots: { "10": { color: "#ff0000", optic: { serial: "test" } } } } }, hardwareSerial: "test" }));
    writeFileSync(file, original);
    const history = () => venue.models.versions(key);
    const initial = history();
    const notices: ChangeEvent[] = [];
    venue.store.onChange(event => notices.push(event));
    const put = (color: string, correctionTarget: typeof start) => run("venue.wheel.put", { id: "a", scope: "model", wheel: wheel(color), correctionTarget });
    await put("#ff0000", start);
    const clearHeads = async () => run("venue.fixture.heads.clear", { fixture: "a", scope: "model", correctionTarget: await select(true) });
    await clearHeads();
    expect(readFileSync(file)).to.deep.equal(original);
    expect(history()).to.deep.equal(initial);
    expect(notices).to.be.empty;

    const setHeads = async () => run("venue.fixture.heads.set", { fixture: "a", scope: "model", follow: false, correctionTarget: await select(true) });
    await setHeads();
    await setHeads();
    await clearHeads();
    await clearHeads();
    await put("#880000", await select());
    await put("#880000", await select());
    const saved = readFileSync(file);
    const value: unknown = JSON.parse(saved.toString("utf8"));
    expect(value).to.have.property("hardwareSerial", "test");
    expect(value).to.have.property("overrides").that.deep.equals({ wheel: { slots: { "10": { color: "#880000", optic: { serial: "test" } } } } });
    const beforeRemoval = await select();
    for (const [command, args] of [["venue.wheel.put", { wheel: { changeMs: 400 } }], ["venue.wheel.clear", {}]] as const) {
      const error = await failure(run(command, { ...args, id: "a", scope: "model", correctionTarget: beforeRemoval }));
      expect(error.message).to.match(/champs inconnus|unknown fields/);
    }
    expect(readFileSync(file)).to.deep.equal(saved);
    expect(venue.models.get(key)?.overrides).to.deep.equal({ wheel: wheel("#880000") });
    expect(history()).to.have.length(initial.length + 3);
    expect(history().some(({ stamp }) => venue.store.readHistoryBytes(stamp, "models/" + key + ".json")?.equals(original))).to.equal(true);
    expect(notices).to.deep.equal(Array(3).fill({ collection: "models", id: key, kind: "put" }));
  });

  it("deletes the last guarded model correction once and retains the complete previous file", async () => {
    const { select } = await pairedTracks();
    const { venue } = plugin;
    const key = modelKey("Test", "Par RGB");
    const relative = "models/" + key + ".json";
    const file = path.join(venue.store.root, relative);
    const notices: ChangeEvent[] = [];
    venue.store.onChange(event => notices.push(event));
    const clear = async () => run("venue.tracks.clear", { fixture: "a", scope: "model", correctionTarget: await select() });
    await clear();
    await run("venue.tracks.put", { fixtures: ["a"], scope: "model", fade: [], correctionTarget: await select() });
    const previous = readFileSync(file);
    await clear();
    await clear();
    expect(existsSync(file)).to.equal(false);
    expect(venue.models.get(key)).to.equal(undefined);
    const versions = venue.models.versions(key);
    expect(versions).to.have.length(1);
    expect(venue.store.readHistoryBytes(versions[0]!.stamp, relative)).to.deep.equal(previous);
    expect(notices).to.deep.equal([{ collection: "models", id: key, kind: "put" }, { collection: "models", id: key, kind: "delete" }]);
  });

  it("refuses a guarded write on stale fixture, alias, model or show files before touching the venue", async () => {
    const { select, targets, dir } = await pairedTracks();
    const selection = await select();
    const venueRoot = plugin.venue.store.root;
    const manifest = path.join(plugin.runtime.store.root, "show.json");
    const fixtureFile = path.join(dir, "a.json");
    const changes: [string, object][] = [
      [fixtureFile, { ...plugin.venue.fixtures.get("a"), address: 99 }],
      [path.join(venueRoot, "aliases", "old.json"), { id: "old", from: { manufacturer: "Test", model: "Old" }, to: { manufacturer: "Test", model: "Par RGB" }, modes: {} }],
      [path.join(venueRoot, "models", "test_parrgb.json"), { id: "test_parrgb", manufacturer: "Test", model: "Par RGB", overrides: { tracks: { fade: ["Red"] } } }],
      [manifest, { venue: "other" }],
    ];
    for (const [file, value] of changes) {
      const original = existsSync(file) ? readFileSync(file) : undefined;
      mkdirSync(path.dirname(file), { recursive: true });
      const bytes = Buffer.from(JSON.stringify(value));
      writeFileSync(file, bytes);
      try {
        expect((await failure(run("venue.tracks.put", { fixtures: ["a"], enabled: true, correctionTarget: selection }))).detail).to.include({ staleCorrection: true });
        expect((await failure(targets())).detail).to.include({ staleCorrection: true });
        expect(readFileSync(file)).to.deep.equal(bytes);
        expect(plugin.venue.fixtures.get("a")).to.include({ address: 1 });
        expect(plugin.venue.fixtures.get("a")?.overrides).to.equal(undefined);
      } finally {
        if (original) writeFileSync(file, original);
        else rmSync(file);
      }
    }
    await run("venue.tracks.put", { fixtures: ["a"], enabled: true, correctionTarget: selection });
  });

  it("protects each sibling’s fade list and restricts a guarded group to distinct fixtures of the selected model", async () => {
    const { select } = await pairedTracks();
    const correctionTarget = await select();
    await run("venue.tracks.put", { fixtures: ["b"], fade: ["Green"] });
    for (const args of [{ fixtures: ["a", "b"], fade: ["Red"] }, { fixtures: ["a", "b"], scope: "model", fade: ["Red"] }, { fixtures: ["a", "a"], enabled: true }]) {
      expect((await failure(run("venue.tracks.put", { ...args, correctionTarget }))).code).to.equal("invalid");
    }
    await run("venue.tracks.put", { fixtures: ["a", "b"], enabled: true, correctionTarget });
    expect(plugin.venue.fixtures.get("b")?.overrides?.tracks).to.deep.equal({ fade: ["Green"], enabled: true });
  });

  it("keeps two model scopes distinct when a legacy patch name resolves the same definition file", async () => {
    const bytes = readFixture("latin1-eclat.qxf");
    const definition = privateFile((await save(imported(bytes), await open(imported(bytes)))).id);
    const { draft, version } = await open(definition);
    const broken = (name: string) => Buffer.from(name, "latin1").toString("utf8");
    for (const [id, manufacturer, model, address] of [["proper", draft.manufacturer, draft.model, 1], ["legacy", broken(draft.manufacturer), broken(draft.model), 11]] as const) {
      plugin.venue.fixtures.put({ id, name: id, manufacturer, model, mode: draft.modes[0]!.name, universe: 1, address });
    }
    const targets = await run<DefinitionCorrectionTargets>("library.edit.fixtures", { source: definition, version });
    expect(targets.fixtures.map(f => f.id)).to.deep.equal(["legacy", "proper"]);
    const selection = { fixture: "proper", version: targets.version };
    const { settingsVersion, value } = await run<GuardedCorrectionResult<{ model: { ids: string[] } }>>("venue.tracks.get", { fixture: "proper", correctionTarget: selection });
    expect(value.model.ids).to.deep.equal(["proper"]);
    const error = await failure(run("venue.tracks.put", { fixtures: ["proper", "legacy"], enabled: true, correctionTarget: { ...selection, settingsVersion } }));
    expect(error.code).to.equal("invalid");
    expect(plugin.venue.fixtures.get("legacy")?.overrides).to.equal(undefined);
  });

  it("rolls back the second switch write without adopting, notifying or adding history, then retries the command", async () => {
    const { select, dir } = await pairedTracks();
    const { venue } = plugin;
    const ids = ["a", "b"];
    const paths = ids.map(id => path.join(dir, id + ".json"));
    const original = readFileSync(paths[0]!, "utf8").trimEnd().slice(0, -1);
    writeFileSync(paths[0]!, original + ',"hardwareId":9007199254740993,"__proto__":{"tag":0},"overrides":{"tracks":{"vendor":1e7}}}');
    venue.reload();
    const before = paths.map(file => readFileSync(file));
    const versions = () => ids.map(id => venue.fixtures.versions(id).length);
    const history = versions();
    const selected = await select();
    const states = () => ids.map(id => venue.fixtures.get(id)?.overrides?.tracks?.enabled === true);
    const notices: boolean[][] = [];
    venue.store.onChange(() => notices.push(states()));
    let writes = 0;
    expect(() => publishTrackSwitches(root, plugin.runtime, ids.map(id => venue.fixtures.get(id)!), true, (file, bytes, exclusive, verify, mode) => {
      expect(states()).to.deep.equal([false, false]);
      if (++writes === 2) throw new Error("second fixture failed");
      writeWhole(file, bytes, exclusive, verify, mode);
    })).to.throw("second fixture failed");
    expect(writes).to.equal(2);
    expect(paths.map(file => readFileSync(file))).to.deep.equal(before);
    expect(versions()).to.deep.equal(history);
    expect(notices).to.be.empty;
    expect(states()).to.deep.equal([false, false]);
    expect(existsSync(path.join(root, ".definition-migration.pending.json"))).to.equal(false);
    await run("venue.tracks.put", { fixtures: ids, enabled: true, correctionTarget: selected });
    expect(notices).to.deep.equal([[true, true]]);
    expect(versions()).to.deep.equal(history.map(n => n + 1));
    await run("venue.tracks.put", { fixtures: ids, enabled: false, correctionTarget: await select() });
    expect(notices).to.deep.equal([[true, true], [false, false]]);
    const persisted = readFileSync(paths[0]!, "utf8");
    expect(persisted).to.include("9007199254740993").and.to.include("1e7").and.to.include('"__proto__"');
    expect(JSON.parse(persisted)).to.have.nested.property("overrides.tracks").that.deep.equals({ vendor: 1e7 });
  });

  it("recovers a fixture-only journal at startup and refuses other collections, venues or an unmarked journal", async () => {
    const { dir } = await pairedTracks();
    const files = ["a", "b"].map(id => {
      const before = readFileSync(path.join(dir, id + ".json"));
      return { file: "venues/default/fixtures/" + id + ".json", before, after: Buffer.concat([before, Buffer.from("\n")]) };
    });
    expect(() => prepareMigrationJournal(root, files)).to.throw("member set");
    for (const file of ["shows/default/faders/b.json", "venues/second/fixtures/b.json", "venues/default/canvases/b.json", "venues/default/fixture-definitions/b.qxf"]) {
      expect(() => prepareMigrationJournal(root, [files[0]!, { ...files[1]!, file }], "fixture-tracks")).to.throw("member set");
    }
    prepareMigrationJournal(root, files, "fixture-tracks");
    writeFileSync(path.join(root, files[0]!.file), files[0]!.after);
    recoverDefinitionMigrationOnStartup(root);
    expect(files.map(({ file }) => readFileSync(path.join(root, file)))).to.deep.equal(files.map(f => f.before));
  });

  it("copies a shared definition under a free model, opens it in place without writing and detects replaced source bytes", async () => {
    const shared = path.join(root, "fixtures");
    mkdirSync(shared, { recursive: true });
    const file = path.join(shared, "shared.qxf");
    writeFileSync(file, rgb);
    const copy = { kind: "library", action: "copy", id: "shared/shared.qxf" } as const;
    const draft = await open(copy);
    expect((await preview(copy, draft)).blockers).not.to.be.empty;
    const inPlace = { ...copy, action: "edit" } as const;
    expect((await preview(inPlace, await open(inPlace))).blockers.join("\n")).to.include("Modifier pour tous");
    expect(existsSync(own)).to.equal(false);
    draft.draft.model = "New RGB";
    const plan = await preview(copy, draft);
    const edit = { source: copy, ...draft, token: plan.token };
    writeFileSync(file, Buffer.concat([rgb, Buffer.from("\n")]));
    expect((await failure(run("library.edit", edit))).detail).to.deep.equal({ stale: true });
    expect(existsSync(path.join(own, plan.file))).to.equal(false);
    writeFileSync(file, rgb);
    await run("library.edit", edit);
    expect(readFileSync(file)).to.deep.equal(rgb);
    expect((await failure(run("library.edit", edit))).code).to.equal("failed");
  });

  it("maps resolved mode names for both patched fixtures and reviews the two shows independently", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const draft = await open(edit);
    const mode = draft.draft.modes[0]!;
    mode.name = "Custom";
    mode.channels = [mode.channels[2]!, mode.channels[0]!]; // Blue and Red retained, Green lost.
    plugin.venue.aliases.put({ id: modelKey("Test", "Alias"), from: { manufacturer: "Test", model: "Alias" }, to: { manufacturer: "Test", model: "Par RGB" }, modes: { Old: "3 Channel" } });
    for (const [id, model, oldMode, address] of [["left", "Par RGB", "3ch", 20], ["right", "Alias", "Old", 30]] as const) {
      plugin.venue.fixtures.put({ id, name: id, manufacturer: "Test", model, mode: oldMode, universe: 1, address });
    }
    const targets = [{ fixture: "right", offset: 0 }, { fixture: "left", offset: 1 }, { fixture: "left", offset: 2 }];
    const look = plugin.runtime.looks.put({ id: "common", name: "Common", canvas: "both", technique: { kind: "aucune" }, channels: { targets, steps: [[12, 42, 62]] } });
    const shared = path.join(root, "shows", "second");
    mkdirSync(path.join(shared, "looks"), { recursive: true });
    mkdirSync(path.join(shared, "faders"), { recursive: true });
    writeFileSync(path.join(shared, "show.json"), JSON.stringify({ name: "Second", venue: "default" }));
    const sharedLook = path.join(shared, "looks", "common.json");
    writeFileSync(sharedLook, JSON.stringify({ ...look, channels: { targets: [targets[2]], steps: [[91]] } }));
    const sharedFader = path.join(shared, "faders", "green.json");
    writeFileSync(sharedFader, JSON.stringify({ id: "green", name: "Green", channels: [targets[1]] }));
    const plan = (choices: object = {}) => run<Review>("library.edit", { ...draft, source: edit, dryRun: true, ...choices });
    expect((await plan()).migration.mappingRequired).to.deep.equal(["3 Channel"]);
    expect((await plan({ modeMap: { Old: "Custom" } })).blockers.join(" ")).to.include("Old");
    expect((await plan({ modeMap: { "3 Channel": "custom" } })).blockers.join(" ")).to.include("custom");
    const options = { modeMap: { "3 Channel": "Custom" } };
    const first = await plan(options);
    expect(first.migration).to.include({ hasLosses: true, requiresForce: false, requiresShared: true });
    expect(first.blockers.join(" ")).not.to.match(/Confirmez|Confirm the/);
    expect(first.migration.mappingRequired).to.deep.equal([]);
    expect(first.migration.irreversiblePatches).to.deep.include({ fixture: "right", from: "3 Channel", to: "Custom", reason: "spelling" });
    expect(first.migration.fixtures.map((f) => [f.id, f.from, f.to, f.address.from, f.address.lastAfter]))
      .to.deep.equal([["left", "3 Channel", "Custom", 20, 21], ["right", "3 Channel", "Custom", 30, 31]]);
    expect(first.migration.shows.map((s) => s.carried.map((c) => [c.fixture, c.id, c.from, c.to])))
      .to.deep.equal([[["right", "common", 0, 1], ["left", "common", 1, undefined], ["left", "common", 2, 0]],
        [["left", "common", 2, 0], ["left", "green", 1, undefined]]]);
    expect(first.migration.shows[1]!.emptied).to.deep.equal([{ id: "green", name: "Green" }]);
    const forced = await plan({ ...options, force: true });
    const sharedOnly = await plan({ ...options, confirmShared: true });
    const agreed = await plan({ ...options, confirmShared: true, force: true });
    expect(agreed.blockers.join(" ")).to.include("historique");
    expect(forced.token).to.equal(first.token);
    expect(agreed.token).to.equal(sharedOnly.token);
    expect(agreed.token).not.to.equal(first.token);
    expect(agreed.token).to.equal((await plan({ force: true, confirmShared: true, ...options })).token);
    // Only the stored values of this other show's steps change; the same offsets and losses are reported.
    writeFileSync(sharedLook, JSON.stringify({ ...look, channels: { targets: [targets[2]], steps: [[92]] } }));
    expect((await plan({ ...options, confirmShared: true, force: true })).token).not.to.equal(agreed.token);
    const original = readFileSync(path.join(own, created.file));
    writeFileSync(sharedFader, "{");
    const unreadable = await plan({ ...options, confirmShared: true, force: true });
    expect(unreadable.migration.unreadable.map((s) => s.id)).to.deep.equal(["second"]);
    expect(unreadable.blockers.join(" ")).to.include("green.json");
    expect((await failure(run("library.edit", { source: edit, ...draft, ...options, force: true, confirmShared: true, token: unreadable.token }))).code).to.equal("failed");
    expect(readFileSync(path.join(own, created.file))).to.deep.equal(original);
    expect(plugin.venue.fixtures.get("right")?.mode).to.equal("Old");
    expect(plugin.runtime.looks.get("common")).to.deep.equal(look);
    writeFileSync(sharedFader, JSON.stringify({ id: "green", name: "Green", channels: [targets[1]] }));
    writeFileSync(sharedLook, JSON.stringify({ ...look, channels: { targets, steps: [[92, 11]] } }));
    expect((await plan({ ...options, force: true, confirmShared: true })).migration.unreadable[0]?.reason).to.include("common.json");
  });

  it("explicitly deletes an empty fader, refuses a recreated one and restores its exact private bytes from a new session", async () => {
    const importedSource = imported(rgb);
    const created = await save(importedSource, await open(importedSource));
    const source = privateFile(created.id);
    plugin.venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
    const fader = plugin.runtime.faders.put({ id: "green", name: "Green", channels: [{ fixture: "par", offset: 1 }] });
    const file = path.join(root, "shows/default/faders/green.json");
    const original = Buffer.from('{"legacy":9007199254740993,"id":"green","name":"Green","channels":[{"fixture":"par","offset":1}]}\n');
    writeFileSync(file, original);
    const draft = await open(source);
    draft.draft.modes[0]!.channels.splice(1, 1);
    const args = { ...draft, source };
    const unconfirmed = await run<Review>("library.edit", { ...args, dryRun: true });
    expect(unconfirmed.blockers.join(" ")).to.match(/pertes|loss/i);
    plugin.runtime.snapshots.put({ id: "cue", name: "Saved cue", faders: { green: 0.5 } });
    const used = await run<Review>("library.edit", { ...args, dryRun: true, confirmLosses: true });
    expect(used.blockers.join(" ")).to.include("Saved cue").and.include("faders/green.json");
    plugin.runtime.snapshots.delete("cue");
    plugin.runtime.faders.putLive({ ...fader, level: 0.3 });
    const live = await run<Review>("library.edit", { ...args, dryRun: true, confirmLosses: true });
    expect(live.blockers.join(" ")).to.include("faders/green.json");
    expect(readFileSync(file)).to.deep.equal(original);
    plugin.runtime.faders.cancelPendingLive();
    plugin = newSession();
    const confirmed = await run<Review>("library.edit", { ...args, dryRun: true, confirmLosses: true });
    expect(confirmed.blockers).to.deep.equal([]);
    expect((await failure(run("library.edit", { ...args, confirmLosses: true, token: unconfirmed.token }))).detail).to.deep.equal({ stale: true });
    writeFileSync(file, Buffer.concat([original, Buffer.from(" ")]));
    expect((await failure(run("library.edit", { ...args, confirmLosses: true, token: confirmed.token }))).detail).to.deep.equal({ stale: true });
    writeFileSync(file, original);
    const edited = await run<Review>("library.edit", { ...args, confirmLosses: true, token: confirmed.token });
    expect(existsSync(file)).to.equal(false);
    expect(plugin.runtime.faders.get("green")).to.equal(undefined);
    plugin = newSession();
    const undo = { id: created.id, previous: edited.previous, version: (await open(source)).version };
    plugin.runtime.faders.put({ ...fader, name: "Different" });
    const conflict = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(conflict.blockers.join(" ")).to.include("shows/default/faders/green.json");
    expect((await failure(run("library.edit.restore", { ...undo, token: conflict.token }))).code).to.equal("failed");
    expect(plugin.runtime.faders.get("green")?.name).to.equal("Different");
    plugin.runtime.faders.delete("green");
    const ready = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(ready.blockers).to.deep.equal([]);
    expect(ready.receipt?.restored).to.include("shows/default/faders/green.json");
    const restored = await run<Review>("library.edit.restore", { ...undo, token: ready.token });
    expect(readFileSync(file)).to.deep.equal(original);
    expect(plugin.runtime.faders.get("green")).to.deep.equal(fader);
    const redo = { id: created.id, previous: restored.previous, confirmLosses: true };
    const again = await run<Review>("library.edit.restore", { ...redo, dryRun: true });
    expect(again.blockers).to.deep.equal([]);
    await run("library.edit.restore", { ...redo, token: again.token });
    expect(existsSync(file)).to.equal(false);
  });

  for (const kind of ["empty fader", "retained fader", "raw look", "canvas"] as const) {
    it(`refuses exact ${kind} restoration onto another effective mode even when the offsets still project`, async () => {
      const heads = (count: number) => Array.from({ length: count }, (_, i) => `<Head><Channel>${i}</Channel></Head>`).join("");
      const other = '<Mode Name="Other"><Channel Number="0">Red</Channel><Channel Number="1">Blue</Channel>' + heads(2) + "</Mode>";
      const importedSource = imported(Buffer.from(rgb.toString().replace("</Mode>", heads(3) + "</Mode>" + other)));
      const created = await save(importedSource, await open(importedSource));
      const source = privateFile(created.id);
      const second = Buffer.from(rgb.toString().replace("Par RGB", "Side RGB").replace("</Mode>", "</Mode>" + other));
      const related = imported(second);
      const secondFile = kind === "raw look" ? (await save(related, await open(related))).file : undefined;
      const alias = plugin.venue.aliases.put({ id: modelKey("Test", "Former"), from: { manufacturer: "Test", model: "Former" },
        to: { manufacturer: "Test", model: secondFile ? "Side RGB" : "Par RGB" }, modes: { Standard: "3 Channel" } });
      const par = plugin.venue.fixtures.put({ id: "par", name: "Front", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
      const peer = plugin.venue.fixtures.put({ ...par, id: "peer", name: "Side", address: 8, model: "Former", mode: "Standard" });
      const targets = [{ fixture: par.id, offset: 1 }, { fixture: peer.id, offset: 0 }];
      let file: string;
      if (kind === "raw look") {
        plugin.runtime.looks.put({ id: "raw", name: "Raw", canvas: "grid", technique: { kind: "aucune" }, channels: { targets, steps: [[71, 12]] } });
        file = "shows/default/looks/raw.json";
      } else if (kind === "canvas") {
        plugin.venue.canvases.put({ id: "grid", name: "Grid", cells: 1, render: [{ from: 0, to: 0,
          targets: targets.map(row => ({ fixture: row.fixture, head: row.offset })) }] });
        file = "venues/default/canvases/grid.json";
      } else {
        plugin.runtime.faders.put({ id: "green", name: "Green", channels: kind === "empty fader" ? targets.slice(0, 1) : targets });
        file = "shows/default/faders/green.json";
      }
      const original = readFileSync(path.join(root, file));
      const draft = await open(source);
      for (const mode of draft.draft.modes) {
        mode.channels.splice(1, 1);
        mode.heads.splice(1, 1);
      }
      const args = { ...draft, source, confirmLosses: true };
      const ready = await run<Review>("library.edit", { ...args, dryRun: true });
      expect(ready.blockers).to.deep.equal([]);
      if (secondFile) {
        plugin.venue.fixtures.put({ ...peer, address: 20 });
        expect((await failure(run("library.edit", { ...args, token: ready.token }))).detail).to.deep.equal({ stale: true });
        plugin.venue.fixtures.put(peer);
      }
      const saved = await run<Review>("library.edit", { ...args, token: ready.token });
      const undo = { id: created.id, previous: saved.previous };
      const clean = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
      expect(clean.blockers).to.deep.equal([]);
      const direct = kind === "empty fader" || kind === "canvas";
      if (direct) plugin.venue.fixtures.put({ ...par, mode: "Other" });
      else plugin.venue.aliases.put({ ...alias, modes: { Standard: "Other" } }); // no fixture file changes
      plugin = newSession();
      const blocked = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
      expect(blocked.blockers.join(" ")).to.include(file).and.include(direct ? par.name : peer.name);
      const post = readFileSync(path.join(own, created.file));
      expect((await failure(run("library.edit.restore", { ...undo, token: clean.token }))).code).to.equal("failed");
      expect(readFileSync(path.join(own, created.file))).to.deep.equal(post);
      if (kind === "empty fader") expect(existsSync(path.join(root, file))).to.equal(false);
      if (direct) plugin.venue.fixtures.put(par);
      else plugin.venue.aliases.put(alias);
      if (secondFile) {
        // A surviving target on a different model still uses the same address, offset and mode name.
        const otherPath = path.join(own, secondFile);
        writeFileSync(otherPath, second.toString().replace('Preset="IntensityRed"', 'Preset="IntensityWhite"'));
        plugin = newSession();
        const changed = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
        expect(changed.blockers.join(" ")).to.include(file).and.include(peer.name);
        writeFileSync(otherPath, second);
        plugin = newSession();
      }
      const restored = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
      expect(restored.blockers).to.deep.equal([]);
      await run("library.edit.restore", { ...undo, token: restored.token });
      expect(readFileSync(path.join(root, file))).to.deep.equal(original);
    });
  }

  it("keeps the built-in dimmer in a lossy look and fader and refuses a same-name QXF on restore", async () => {
    const initial = imported(rgb);
    const created = await save(initial, await open(initial));
    const source = privateFile(created.id);
    const par = plugin.venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
    const dimmer = plugin.venue.fixtures.put({ ...par, id: "pack", name: "Pack", manufacturer: "Generic", model: "Generic", mode: "1 Channel", address: 8 });
    const targets = [{ fixture: par.id, offset: 1 }, { fixture: dimmer.id, offset: 0 }];
    const fader = plugin.runtime.faders.put({ id: "mixed", name: "Mixed", channels: targets });
    const look = plugin.runtime.looks.put({ id: "raw", name: "Raw", canvas: "grid", technique: { kind: "aucune" }, channels: { targets, steps: [[71, 12]] } });
    const draft = await open(source);
    draft.draft.modes[0]!.channels.splice(1, 1);
    const args = { source, ...draft, confirmLosses: true };
    plugin.venue.fixtures.put({ ...dimmer, model: "Missing" });
    const missing = await run<Review>("library.edit", { ...args, dryRun: true });
    expect(missing.blockers.join(" ")).to.include(dimmer.name).and.include("looks/raw.json");
    plugin.venue.fixtures.put(dimmer);
    const ready = await run<Review>("library.edit", { ...args, dryRun: true });
    expect(ready.blockers).to.deep.equal([]);
    const saved = await run<Review>("library.edit", { ...args, token: ready.token });
    expect(plugin.runtime.looks.get(look.id)?.channels).to.deep.equal({ targets: [targets[1]], steps: [[12]] });
    expect(plugin.runtime.faders.get(fader.id)?.channels).to.deep.equal([targets[1]]);
    plugin = newSession();
    const undo = { id: created.id, previous: saved.previous };
    const clean = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(clean.blockers).to.deep.equal([]);
    plugin.venue.fixtures.put({ ...dimmer, mode: "2 Channel" });
    const changedMode = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(changedMode.blockers.join(" ")).to.include(dimmer.name).and.include("looks/raw.json");
    plugin.venue.fixtures.put(dimmer);
    const shadow = path.join(own, "generic.qxf");
    writeFileSync(shadow, `<FixtureDefinition><Manufacturer>Generic</Manufacturer><Model>Generic</Model><Type>Dimmer</Type>
      <Channel Name="Dimmer 1" Preset="IntensityDimmer"><Capability Min="0" Max="255">Intensity</Capability></Channel>
      <Mode Name="1 Channel"><Channel Number="0">Dimmer 1</Channel></Mode></FixtureDefinition>`);
    const substituted = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(substituted.blockers.join(" ")).to.include(dimmer.name).and.include("looks/raw.json");
    expect((await failure(run("library.edit.restore", { ...undo, token: clean.token }))).code).to.equal("failed");
    expect(plugin.runtime.faders.get(fader.id)?.channels).to.deep.equal([targets[1]]);
    rmSync(shadow);
    const restored = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(restored.blockers).to.deep.equal([]);
    await run("library.edit.restore", { ...undo, token: restored.token });
    expect(plugin.runtime.looks.get(look.id)).to.deep.equal(look);
    expect(plugin.runtime.faders.get(fader.id)).to.deep.equal(fader);
  });

  it("reverses a confirmed loss and its fixture mode rename together from a new session", async () => {
    const initial = imported(rgb);
    const created = await save(initial, await open(initial));
    const source = privateFile(created.id);
    const par = plugin.venue.fixtures.put({ id: "par", name: "Front", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
    const physicalMode = async () => (await run<{ id: string; physicalMode: { status: string; signature: string } }[]>("venue.fixture.list", {})).find(f => f.id === par.id)!.physicalMode;
    const observe = async () => plugin.commands.invoke("venue.fixture.mode.confirm", { id: par.id, signature: (await physicalMode()).signature }, systemContext("cli"));
    await observe();
    const fader = plugin.runtime.faders.put({ id: "green", name: "Green", channels: [{ fixture: par.id, offset: 1 }] });
    const peer = path.join(root, "shows", "second");
    const manifest = path.join(peer, "show.json");
    const sharedFader = path.join(peer, "faders", fader.id + ".json");
    mkdirSync(path.dirname(sharedFader), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ venue: "default" }));
    writeFileSync(sharedFader, JSON.stringify(fader));
    const draft = await open(source);
    const mode = draft.draft.modes[0]!;
    mode.name = "Short";
    mode.channels.splice(1, 1);
    const args = { ...draft, source, confirmLosses: true, confirmShared: true, modeMap: { "3 Channel": "Short" } };
    const plan = await run<Review>("library.edit", { ...args, dryRun: true });
    expect(plan.blockers).to.deep.equal([]);
    const saved = await run<Review>("library.edit", { ...args, token: plan.token });
    expect(plugin.venue.fixtures.get(par.id)?.mode).to.equal("Short");
    expect((await physicalMode()).status).to.equal("unconfirmed");
    expect(plugin.venue.fixtures.get(par.id)).not.to.have.property("physicalModeSignature");
    plugin = newSession();
    await observe(); // The inverse patch change must also retire the observation made in Short mode.
    const undo = { id: created.id, previous: saved.previous, confirmShared: true, modeMap: { Short: "3 Channel" } };
    writeFileSync(manifest, JSON.stringify({ venue: "another" }));
    const detached = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(detached.blockers.join(" ")).to.include("shows/second/faders/green.json");
    expect(existsSync(sharedFader)).to.equal(false);
    writeFileSync(manifest, JSON.stringify({ venue: "default" }));
    const ready = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(ready.blockers).to.deep.equal([]);
    await run("library.edit.restore", { ...undo, token: ready.token });
    expect((await physicalMode()).status).to.equal("unconfirmed");
    expect(plugin.venue.fixtures.get(par.id)).to.deep.equal(par);
    expect(plugin.runtime.faders.get(fader.id)).to.deep.equal(fader);
    expect(readFileSync(sharedFader, "utf8")).to.equal(JSON.stringify(fader));
  });

  it("keeps metadata and raw step columns with surviving targets and restores all lost members byte for byte", async () => {
    const heads = [0, 1, 2].map(n => `<Head><Channel>${n}</Channel></Head>`).join("");
    const importedSource = imported(Buffer.from(rgb.toString().replace("</Mode>", heads + "</Mode>")));
    const created = await save(importedSource, await open(importedSource));
    const source = privateFile(created.id);
    plugin.venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
    const targets = [1, 2, 0].map(offset => ({ fixture: "par", offset }));
    plugin.runtime.looks.put({ id: "raw", name: "Raw", canvas: "grid", technique: { kind: "aucune" },
      channels: { targets, steps: [[11, 12, 13], [21, 22, 23]] } });
    plugin.runtime.faders.put({ id: "mix", name: "Mix", channels: targets });
    plugin.venue.canvases.put({ id: "grid", name: "Grid", cells: 2, render: [
      { from: 0, to: 0, targets: [{ fixture: "par", head: 1 }] },
      { from: 1, to: 1, targets: [{ fixture: "par", head: 1 }, { fixture: "par", head: 2 }] },
    ] });
    const files = ["shows/default/looks/raw.json", "shows/default/faders/mix.json", "venues/default/canvases/grid.json"];
    const original = files.map(name => {
      const file = path.join(root, name);
      const bytes = Buffer.from(readFileSync(file, "utf8").replace(/"(offset|head)": 2/g, '"$1": 2, "vendor": 9007199254740993'));
      writeFileSync(file, bytes);
      return bytes;
    });
    const draft = await open(source);
    draft.draft.modes[0]!.channels.splice(1, 1);
    draft.draft.modes[0]!.heads.splice(1, 1);
    const args = { ...draft, source, confirmLosses: true };
    const ready = await run<Review>("library.edit", { ...args, dryRun: true });
    expect(ready.blockers).to.deep.equal([]);
    const saved = await run<Review>("library.edit", { ...args, token: ready.token });
    expect(plugin.runtime.looks.get("raw")?.channels).to.deep.equal({ targets: [1, 0].map(offset => ({ fixture: "par", offset })), steps: [[12, 13], [22, 23]] });
    expect(plugin.runtime.faders.get("mix")?.channels).to.deep.equal([1, 0].map(offset => ({ fixture: "par", offset })));
    expect(plugin.venue.canvases.get("grid")?.render).to.deep.equal([{ from: 1, to: 1, targets: [{ fixture: "par", head: 1 }] }]);
    const after = files.map(name => readFileSync(path.join(root, name)));
    for (const bytes of after) expect(bytes.toString()).to.include("9007199254740993");
    plugin = newSession();
    const undo = { id: created.id, previous: saved.previous };
    const clean = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(clean.receipt?.restored).to.have.members(files);
    plugin.runtime.looks.put({ ...plugin.runtime.looks.get("raw"), notes: "Changed" });
    const conflict = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    expect(conflict.blockers.join(" ")).to.include(files[0]);
    expect((await failure(run("library.edit.restore", { ...undo, token: clean.token }))).code).to.equal("failed");
    expect(plugin.runtime.looks.get("raw")?.notes).to.equal("Changed");
    writeFileSync(path.join(root, files[0]!), after[0]!);
    plugin = newSession();
    const fresh = await run<Review>("library.edit.restore", { ...undo, dryRun: true });
    await run("library.edit.restore", { ...undo, token: fresh.token });
    files.forEach((file, i) => expect(readFileSync(path.join(root, file))).to.deep.equal(original[i]));
  });

  it("applies a confirmed reversible edit and its history restore to the active and shared shows", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const draft = await open(edit);
    draft.draft.modes[0].channels.reverse();
    plugin.venue.fixtures.put({ id: "lamp", name: "Lamp", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 510 });
    const fader = plugin.runtime.faders.put({ id: "red", name: "Red", channels: [{ fixture: "lamp", offset: 0 }], level: 0.35 });
    const shared = path.join(root, "shows", "second");
    mkdirSync(path.join(shared, "faders"), { recursive: true });
    writeFileSync(path.join(shared, "show.json"), JSON.stringify({ name: "Second", venue: "default" }));
    const other = path.join(shared, "faders", "red.json");
    const original = Buffer.from(JSON.stringify({ ...fader, level: 0.70, vendor: "exact" }).replace('"exact"', "9007199254740993") + "\r\n");
    writeFileSync(other, original);
    const options = { source: edit, ...draft, confirmShared: true };
    const unconfirmed = await preview(edit, draft);
    expect(unconfirmed.migration).to.include({ requiresShared: true, hasLosses: false, requiresForce: false });
    const reviewed = await run<Review>("library.edit", { ...options, dryRun: true });
    expect(reviewed.blockers).to.deep.equal([]);
    expect((await failure(run("library.edit", { ...options, token: unconfirmed.token }))).detail).to.deep.equal({ stale: true });
    const saved = await run<Review>("library.edit", { ...options, token: reviewed.token });
    expect(saved.previous).to.be.a("string");
    expect(plugin.runtime.faders.get("red")).to.deep.equal({ ...fader, channels: [{ fixture: "lamp", offset: 2 }] });
    expect(JSON.parse(readFileSync(other, "utf8"))).to.have.property("channels").that.deep.equals([{ fixture: "lamp", offset: 2 }]);
    plugin = newSession();
    expect((await open(edit)).versions.find(entry => entry.stamp === saved.previous)?.migration).to.equal(true);
    const member = "venues/default/fixture-definitions/" + created.file;
    const prior = readMigrationHistory(root, saved.previous!, member)!;
    expect([...prior.files.keys()].sort()).to.deep.equal([member, "shows/default/faders/red.json", "shows/second/faders/red.json"].sort());
    expect(prior.files.get("shows/second/faders/red.json")?.before).to.deep.equal(original);
    expect(prior.files.get("shows/second/faders/red.json")?.after).to.deep.equal(readFileSync(other));
    expect(readMigrationHistory(root, saved.previous!, member.replace("/default/", "/another/"))).to.equal(undefined);
    expect(readMigrationHistory(root, saved.previous!, member.replace(created.file, "other.qxf"))).to.equal(undefined);
    const restore = { id: created.id, previous: saved.previous, confirmShared: true };
    const undo = await run<Review>("library.edit.restore", { ...restore, dryRun: true });
    expect(undo.blockers).to.deep.equal([]);
    expect(undo.receipt?.restored.sort()).to.deep.equal(["shows/default/faders/red.json", "shows/second/faders/red.json"]);
    // A metadata-only concurrent edit does not change the normalized fader. It must still
    // invalidate the exact-restore preview, then survive the newly reviewed inverse remap.
    const active = path.join(plugin.runtime.store.root, "faders/red.json");
    writeFileSync(active, readFileSync(active, "utf8").replace("{", '{"newMetadata":true,'));
    expect((await failure(run("library.edit.restore", { ...restore, token: undo.token }))).detail).to.deep.equal({ stale: true });
    const updated = await run<Review>("library.edit.restore", { ...restore, dryRun: true });
    expect(updated.receipt?.remapped).to.deep.equal(["shows/default/faders/red.json"]);
    const undone = await run<Review>("library.edit.restore", { ...restore, token: updated.token });
    expect(undone.previous).not.to.equal(saved.previous);
    expect((await open(edit)).versions.filter(entry => entry.migration)).to.have.length(2);
    expect(JSON.parse(readFileSync(active, "utf8"))).to.have.property("newMetadata", true);
    expect(readFileSync(path.join(own, created.file))).to.deep.equal(rgb);
    expect(plugin.runtime.faders.get("red")).to.deep.equal(fader);
    expect(readFileSync(other)).to.deep.equal(original);
  });

  it("retains the exact journal without publishing history when an ambiguous rollback suspends the command", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const draft = await open(edit);
    draft.draft.modes[0].channels.reverse();
    plugin.venue.fixtures.put({ id: "lamp", name: "Lamp", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 });
    plugin.runtime.faders.put({ id: "red", name: "Red", channels: [{ fixture: "lamp", offset: 0 }] });
    const { token } = await preview(edit, draft);
    const conflict = path.join(plugin.runtime.store.root, "faders", "red.json");
    const prepare = plugin.venue.prepareDefinitionRefresh.bind(plugin.venue);
    plugin.venue.prepareDefinitionRefresh = (force, required) => {
      if (required) {
        writeFileSync(conflict, "externally changed");
        throw new Error("reload failed");
      }
      return prepare(force, required);
    };
    const failureOnCommit = await failure(run("library.edit", { ...draft, source: edit, token }));
    expect(failureOnCommit.message).to.include("needs recovery");
    expect(readFileSync(conflict, "utf8")).to.equal("externally changed");
    expect(plugin.venue.store.quarantined).to.equal(true);
    const history = plugin.venue.store.history(path.join("fixture-definitions", created.file));
    expect(history).to.be.empty;
    expect(plugin.venue.store.history(migrationHistoryFile(created.file))).to.be.empty;
    const pending = z.object({ version: z.number(), members: z.array(z.object({ before: z.base64() })) }).parse(
      JSON.parse(readFileSync(path.join(root, ".definition-migration.pending.json"), "utf8")));
    expect(pending.version).to.equal(2);
    expect(Buffer.from(pending.members[0].before, "base64")).to.deep.equal(rgb);
    expect(existsSync(path.join(root, ".definition-migration.pending.json"))).to.equal(true);
  });

  it("checks the open show's persisted references and keeps a pending live fader level intact during preview", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    plugin.venue.fixtures.put({ id: "one", name: "One", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 5 });
    const opened = await open(edit);
    const neutral = await preview(edit, opened);
    expect((await run<Review>("library.edit", { ...opened, source: edit, dryRun: true, force: true, confirmShared: true })).token).to.equal(neutral.token);
    const mode = opened.draft.modes[0]!;
    const clone = { ...mode, id: "new-mode", copyOf: mode.id, name: "Another" };
    opened.draft.modes.push(clone);
    const mapping = await run<Review>("library.edit", { ...opened, source: edit, dryRun: true, modeMap: { "3 Channel": "Another" } });
    expect(mapping.blockers.join(" ")).to.include("conservé");
    opened.draft.modes.pop();
    mode.channels.reverse();
    const fader = plugin.runtime.faders.put({ id: "live", name: "Live", channels: [{ fixture: "one", offset: 0 }] });
    const faderFile = path.join(plugin.runtime.store.root, "faders", "live.json");
    const original = readFileSync(faderFile);
    plugin.runtime.faders.putLive({ ...fader, level: 0.5 });
    const pending = await preview(edit, opened);
    expect(pending.migration.unreadable).to.deep.equal([]);
    expect(plugin.runtime.faders.get("live")?.level).to.equal(0.5);
    expect(readFileSync(faderFile)).to.deep.equal(original);
    plugin.runtime.faders.flushLive();
    writeFileSync(faderFile, JSON.stringify({ ...fader, level: 0.75 }));
    expect((await preview(edit, opened)).migration.unreadable[0]?.reason).to.include("faders");
    writeFileSync(faderFile, JSON.stringify({ ...fader, id: "another" }));
    expect((await preview(edit, opened)).migration.unreadable[0]?.reason).to.include("live.json");
  });

  it("keeps a head becoming a whole-fixture target behind the exact-undo guard", async () => {
    const source = imported(Buffer.from(rgb.toString().replace("</Mode>", "<Head><Channel>0</Channel><Channel>1</Channel><Channel>2</Channel></Head></Mode>")));
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    plugin.venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 3 });
    plugin.venue.canvases.put({ id: "single", name: "Single", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "par", head: 0 }] }] });
    const opened = await open(edit);
    opened.draft.modes[0]!.heads = [];
    const plan = await run<Review>("library.edit", { source: edit, ...opened, dryRun: true, force: true });
    expect(plan.migration.hasLosses).to.equal(true);
    expect(plan.migration.irreversibleMoves[0]).to.include({ fixture: "par", id: "single", from: 0, to: -1, fate: "moved" });
    expect(plan.blockers.join(" ")).to.include("historique");
  });

  it("keeps a migration onto a retained mode behind the history guard in edit and restore", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const expanded = await open(edit);
    const retained = expanded.draft.modes[0]!;
    expanded.draft.modes.push({ ...retained, id: "old-mode", copyOf: retained.id, name: "Former" });
    const version = await save(edit, expanded);
    plugin.venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "Former", universe: 1, address: 1 });
    const shrink = await open(edit);
    shrink.draft.modes = shrink.draft.modes.filter((m) => m.name !== "Former");
    const opts = { modeMap: { Former: "3 Channel" }, force: true };
    for (const [command, args] of [
      ["library.edit", { source: edit, ...shrink }],
      ["library.edit.restore", { id: created.id, previous: version.previous }],
    ] as const) {
      const review = await run<Review>(command, { ...args, ...opts, dryRun: true });
      expect(review.migration.hasLosses).to.equal(true);
      expect(review.migration.irreversiblePatches).to.deep.equal([{ fixture: "par", from: "Former", to: "3 Channel", reason: "retained" }]);
      expect(review.blockers.join(" ")).to.include("Former");
      expect((await failure(run(command, { ...args, ...opts, token: review.token }))).code).to.equal("failed");
    }
    // A fresh destination name can be mapped back, but the canonical patch would discard this patch's original spelling.
    plugin.venue.fixtures.put({ ...plugin.venue.fixtures.get("par"), mode: "3ch" });
    const renamed = await open(edit);
    renamed.draft.modes[0]!.name = "Custom";
    const opt = { modeMap: { "3 Channel": "Custom" } };
    const plan = await run<Review>("library.edit", { source: edit, ...renamed, ...opt, dryRun: true });
    expect(plan.migration.irreversiblePatches).to.deep.equal([{ fixture: "par", from: "3 Channel", to: "Custom", reason: "spelling" }]);
    expect(plan.migration.hasLosses).to.equal(true);
    plugin.venue.fixtures.put({ ...plugin.venue.fixtures.get("par"), mode: "3 Channel" });
    expect((await run<Review>("library.edit", { source: edit, ...renamed, ...opt, dryRun: true })).migration.hasLosses).to.equal(false);
    plugin.venue.fixtures.put({ ...plugin.venue.fixtures.get("par"), id: "other", mode: "Former", address: 10 });
    renamed.draft.modes = renamed.draft.modes.filter((m) => m.name === "Custom");
    const merge = await run<Review>("library.edit", { source: edit, ...renamed, modeMap: { Former: "Custom", "3 Channel": "Custom" }, dryRun: true });
    expect(merge.migration.irreversiblePatches.map((row) => [row.fixture, row.reason])).to.deep.equal([["other", "convergence"], ["par", "convergence"]]);
  });

  it("rechecks the active show's persisted venue even when only its legacy manifest changed", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const draft = await open(edit);
    draft.draft.notes = "Retouch";
    const manifest = path.join(plugin.runtime.store.root, "show.json");
    writeFileSync(manifest, JSON.stringify({ name: "Old show" }));
    const first = await preview(edit, draft);
    expect(first.blockers).to.deep.equal([]); // A legacy manifest without venue uses the default venue.
    writeFileSync(manifest, JSON.stringify({ name: "Old show", venue: "another" }));
    const changed = await preview(edit, draft);
    expect(changed.token).not.to.equal(first.token);
    expect(changed.blockers.join(" ")).to.include("another");
    expect((await failure(run("library.edit", { source: edit, ...draft, token: first.token }))).code).to.equal("failed");
    expect((await open(edit)).draft.notes).not.to.equal("Retouch");
  });

  it("names the show reference newly crossing 512 within an already overhanging footprint", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const draft = await open(edit);
    draft.draft.modes[0]!.channels.reverse();
    plugin.venue.fixtures.put({ id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 511 });
    const shared = path.join(root, "shows", "second");
    mkdirSync(path.join(shared, "faders"), { recursive: true });
    writeFileSync(path.join(shared, "show.json"), JSON.stringify({ venue: "default" }));
    const fader = (offset: number) => writeFileSync(path.join(shared, "faders", "colour.json"), JSON.stringify({ id: "colour", name: "Colour", channels: [{ fixture: "par", offset }] }));
    fader(0); // Red moves from U1.511 to U1.513.
    const plan = await preview(edit, draft);
    expect(plan.migration.beyondReferences).to.have.length(1);
    expect(plan.migration.beyondReferences[0]).to.include({ show: "second", fixture: "par", id: "colour", universe: 1, addressBefore: 511, addressAfter: 513 });
    expect(plan.blockers.join(" ")).to.include("U1.513").and.to.include("Red");
    fader(2); // Blue moves back into range; the existing footprint alone creates no warning.
    expect((await preview(edit, draft)).migration.beyondReferences).to.deep.equal([]);
    fader(1); // Green remains at 512.
    expect((await preview(edit, draft)).blockers.join(" ")).not.to.include("513");
  });

  it("protects mode names resolved by an unpatched model alias", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const draft = await open(edit);
    draft.draft.modes[0]!.name = "New RGB";
    plugin.venue.aliases.put({ id: modelKey("Test", "Former"), from: { manufacturer: "Test", model: "Former" }, to: { manufacturer: "Test", model: "Par RGB" }, modes: { Old: "3ch" } });
    const opts = { source: edit, ...draft, modeMap: { "3 Channel": "New RGB" }, force: true };
    const plan = await run<Review>("library.edit", { ...opts, dryRun: true });
    expect(plan.usedBy).to.deep.equal([]);
    expect(plan.migration.aliasModes[0]).to.include({ id: modelKey("Test", "Former"), mode: "Old", target: "3 Channel" });
    expect(plan.blockers.join(" ")).to.include("Former").and.to.include("Old");
    expect((await failure(run("library.edit", { ...opts, token: plan.token }))).code).to.equal("failed");
    expect(plugin.venue.definitionModeFor({ manufacturer: "Test", model: "Former", mode: "Old" }).mode?.name).to.equal("3 Channel");
  });

  it("previews the T6 references, shared shows and changed footprint, and refuses unsafe writes and restores", async () => {
    const source = imported(rgb);
    const created = await save(source, await open(source));
    const edit = privateFile(created.id);
    const unpatched = await open(edit);
    unpatched.draft.modes[0].channels.reverse();
    const first = await save(edit, unpatched);
    const draft = await open(edit);
    draft.draft.modes[0].channels.reverse();
    const beforePatch = await preview(edit, draft);
    await run("venue.fixture.put", { fixture: { id: "rgb", name: "RGB", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 510 } });
    await run("fader.put", { fader: { id: "single", name: "Single", channels: [{ fixture: "rgb", offset: 0 }] } });
    mkdirSync(path.join(root, "shows", "second"), { recursive: true });
    writeFileSync(path.join(root, "shows", "second", "show.json"), JSON.stringify({ name: "Second", venue: "default" }));
    const impact = await preview(edit, draft);
    expect(impact.usedBy).to.deep.include({ id: "rgb", name: "RGB" });
    expect(impact.sharedShows.map((s) => s.id)).to.include("second");
    expect(impact.references[0].carried[0]).to.include({ kind: "fader", from: 0, to: 2 });
    expect(impact.blockers).not.to.be.empty;
    expect((await failure(run("library.edit", { source: edit, ...draft, token: beforePatch.token, force: true }))).code).to.equal("failed");
    const restore = { id: created.id, previous: first.previous };
    const blocked = await run<Review>("library.edit.restore", { ...restore, dryRun: true });
    expect(blocked.blockers).not.to.be.empty;
    expect((await failure(run("library.edit.restore", { ...restore, token: blocked.token }))).code).to.equal("failed");
    const mode = draft.draft.modes[0];
    draft.draft.channels.push({ id: "new-channel", name: "Extra", capabilities: [] });
    mode.channels.push({ id: "new-slot", channel: "new-channel" });
    expect((await preview(edit, draft)).blockers.join(" ")).to.include("513");
    mode.name = "Renamed";
    expect((await preview(edit, draft)).blockers.join(" ")).to.include("3 Channel");
    const metadata = await open(edit);
    metadata.draft.notes = "Notes";
    expect((await preview(edit, metadata)).blockers).to.deep.equal([]);
    await save(edit, metadata);
  });
});
