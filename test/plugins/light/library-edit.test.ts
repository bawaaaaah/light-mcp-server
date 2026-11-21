import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect } from "../../../src/cli/client.js";
import { MAX_DEFINITION_BYTES } from "../../../src/plugins/light/data/archive-fixtures.js";
import { applyInstallChanges } from "../../../src/plugins/light/data/install-restore.js";
import { inventoryInstallFiles } from "../../../src/plugins/light/data/install-inventory.js";
import { packArchive, readArchive, applyRestore } from "../../../src/plugins/light/data/archive.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-edit.js";
import type { QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands.js";

const readFixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url));
const rgb = readFixture("par-rgb.qxf");
const imported = (bytes: Buffer): QxfEditSource => ({ kind: "import", base64: bytes.toString("base64") });
const privateFile = (id: string): QxfEditSource => ({ kind: "library", id, action: "edit" });
type Opened = { draft: QxfDraft; version: string; versions: { stamp: string }[] };
type Review = { id: string; file: string; token: string; unchanged: boolean; previous?: string; usedBy: { id: string }[]; blockers: string[]; references: { fixture: string; carried: { kind: string; from: number; to: number }[] }[]; sharedShows: { id: string }[] };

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

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-private-definition-"));
    own = path.join(root, "venues", "default", "fixture-definitions");
    let config: unknown = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null,
      config: { get: () => config, set: async (c) => { config = c; } }, now: () => Date.UTC(2026, 0, 1) });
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
    for (const name of ["library.edit.open", "library.edit", "library.edit.restore"]) {
      const e = await failure(plugin.commands.invoke(name, {}, { origin: "mcp", can: (r) => r === "dashboards:view" }));
      expect(e.code).to.equal("forbidden");
    }
    await save(source, draft);
    expect(JSON.stringify(events)).not.to.include("private draft payload");
  });

  it("copies a shared definition under a free model, refuses in-place writes and detects replaced source bytes", async () => {
    const shared = path.join(root, "fixtures");
    mkdirSync(shared, { recursive: true });
    const file = path.join(shared, "shared.qxf");
    writeFileSync(file, rgb);
    const copy = { kind: "library", action: "copy", id: "shared/shared.qxf" } as const;
    const draft = await open(copy);
    expect((await preview(copy, draft)).blockers).not.to.be.empty;
    expect((await failure(open({ ...copy, action: "edit" }))).code).to.equal("invalid");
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
