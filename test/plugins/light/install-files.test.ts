import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { unzipSync, zipSync } from "fflate";
import { installDigest, packInstall, readInstall, type InstallItem } from "../../../src/plugins/light/data/install-archive.js";
import { inventoryInstallFiles, readInstallFile } from "../../../src/plugins/light/data/install-inventory.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { CommandRegistry, systemContext, type CommandEvent } from "../../../src/plugins/light/commands/registry.js";
import { registerInstallCommands } from "../../../src/plugins/light/commands/install-commands.js";
import { applyInstallChanges } from "../../../src/plugins/light/data/install-restore.js";
import type { InstallPreview } from "../../../src/plugins/light/data/install-plan.js";
import { decodeInstallUpload, encodeInstallUpload } from "../../../src/plugins/light/data/install-wire.js";

describe("installation archive and file restore", () => {
  let dir: string;
  let source: string;
  let target: string;
  const put = (root: string, key: string, data: string | Buffer) => {
    mkdirSync(path.dirname(path.join(root, key)), { recursive: true });
    writeFileSync(path.join(root, key), data);
  };
  const putShow = (root: string, id: string, venue: string, name: string) => {
    put(root, "shows/" + id + "/show.json", JSON.stringify({ name, venue }));
    mkdirSync(path.join(root, "venues", venue), { recursive: true });
  };
  const registry = (root: string, reload: () => Promise<void> = () => Promise.resolve()) => {
    const reg = new CommandRegistry();
    registerInstallCommands(reg, { dataRoot: root, current: () => ({ show: "live", venue: "stage" }), machine: () => undefined, flush() {}, reload });
    return reg;
  };
  const run = (reg: CommandRegistry, name: string, args: unknown = {}) => reg.invoke("install." + name, args, systemContext("cli"));
  const packed = async () => {
    const reg = registry(source);
    const { items } = await run(reg, "inventory") as { items: InstallItem[] };
    const { archive } = await run(reg, "export", { selected: items.map((item) => item.key) }) as { archive: string };
    return archive;
  };
  const failure = async (promise: Promise<unknown>) => {
    try { await promise; } catch (error) { return String(error); }
    throw new Error("Expected a rejection");
  };
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "install-files-"));
    source = path.join(dir, "a");
    target = path.join(dir, "b");
    putShow(source, "demo", "stage", "Example");
    putShow(target, "live", "stage", "Live");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("selects exact leaves, resolves the venue definition and preserves binary locations", async () => {
    const own = "venues/stage/fixture-definitions/bar.qxf";
    const shared = "fixtures/bar.qxf";
    const definition = readFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url));
    put(source, own, definition);
    put(source, shared, definition);
    put(source, "venues/stage/fixtures/head.json", JSON.stringify({ manufacturer: "Test", model: "Bar 4" }));
    put(source, "machine/config.json", "{}");
    put(source, "exports/scratch.json", "{}");
    put(source, "private/example.adg", Buffer.from([250, 0, 20, 128]));
    const clipShell = "private/templates/shell.alc";
    put(source, clipShell, Buffer.from([42, 0]));
    put(source, "imports/source.qxw", "<Workspace/>");
    put(source, "backups/example.lightshow", Buffer.from([20, 1]));
    symlinkSync(path.join(source, "machine/config.json"), path.join(source, "shows/demo/linked.json"));
    const items = inventoryInstallFiles(source);
    expect(items.find((i) => i.key === "venues/stage")?.dependencies).to.deep.equal([own]);
    expect(items.find((i) => i.key === "shows/demo")?.dependencies).to.deep.equal(["venues/stage"]);
    expect(items.find((i) => i.key === own)).to.include({ manufacturer: "Test", label: "Bar 4" });
    const selected = ["shows/demo", "venues/stage", own, "private/example.adg", clipShell];
    const first = await packInstall(items, selected, (name) => readInstallFile(source, name), new Date(0));
    const second = await packInstall(items, selected, (name) => readInstallFile(source, name), new Date(0));
    expect(Buffer.from(first).equals(second)).to.equal(true);
    const decoded = await readInstall(first);
    expect(Array.from(decoded.files.keys()).sort()).to.deep.equal([own, "shows/demo/show.json", "venues/stage/fixtures/head.json", "private/example.adg", clipShell].sort());
    expect(Array.from(decoded.files.get("private/example.adg")!)).to.deep.equal([250, 0, 20, 128]);
  });

  it("lists the common history of shared definitions", () => {
    const version = "backups/shared-definitions/2026-01-01T00-00-00-000Z-abcdef/fixture-definitions/shared.qxf";
    put(source, version, "<FixtureDefinition/>");
    expect(inventoryInstallFiles(source).some((item) => item.key === version)).to.equal(true);
  });

  it("keeps damaged optional history archival and permits an independent selection despite oversized files", async () => {
    const history = "backups/shows/demo/version/looks/corrupt.json";
    const large = "backups/oversized.lightshow";
    put(source, history, "{");
    put(source, large, "");
    truncateSync(path.join(source, large), 257 * 1024 * 1024);
    const items = inventoryInstallFiles(source);
    expect(items.find((item) => item.key === large)?.unavailable).to.be.a("string");
    const reader = (name: string) => readInstallFile(source, name);
    const result = await readInstall(await packInstall(items, ["shows/demo", history], reader));
    expect(Buffer.from(result.files.get(history)!).toString()).to.equal("{");
    expect(await failure(packInstall(items, [large], reader))).to.contain(large);
  });

  it("keeps private knowledge corruption confined to its own inventory leaf", async () => {
    const knowledge = "private/knowledge.json";
    put(source, knowledge, "{");
    const reg = registry(source);
    const { items } = await run(reg, "inventory") as { items: InstallItem[] };
    expect(items.find((item) => item.key === knowledge)?.unavailable).to.be.a("string");
    const exported = await run(reg, "export", { selected: ["shows/demo", "venues/stage"] }) as { archive: string };
    const content = await readInstall(Buffer.from(exported.archive, "base64"));
    expect(content.manifest.items.map((item) => item.key)).to.have.members(["shows/demo", "venues/stage"]);
    expect(await failure(run(reg, "export", { selected: [knowledge] }))).to.contain(knowledge);
  });

  it("protects venue references despite damaged child files, and blocks an ambiguous removal for an unreadable show manifest", async () => {
    const { archive } = await run(registry(source), "export", { selected: [] }) as { archive: string };
    putShow(target, "retained", "shared", "Retained");
    put(target, "shows/retained/songs/broken.json", "{");
    const reg = registry(target);
    const opts = { archive, mode: "replace", replaceKinds: ["venue"], selected: ["venues/shared"] };
    const { items } = await run(reg, "inventory") as { items: InstallItem[] };
    const retained = items.find((item) => item.key === "shows/retained");
    expect(retained?.unavailable).to.be.a("string");
    expect(retained?.dependencies).to.include("venues/shared");
    expect((await run(reg, "preview", opts) as InstallPreview).errors.join(" ")).to.include("Retained");
    expect(await failure(run(reg, "apply", opts))).to.contain("venues/shared");
    mkdirSync(path.join(target, "venues/unknown"));
    put(target, "shows/retained/show.json", "{");
    const unknown = { ...opts, selected: ["venues/unknown"] };
    expect((await run(reg, "preview", unknown) as InstallPreview).errors.join(" ")).to.contain("venues/unknown");
    expect(await failure(run(reg, "apply", unknown))).to.contain("venues/unknown");
    // The in-memory venue remains protected even if the on-disk open show points elsewhere.
    putShow(target, "live", "shared", "Live");
    const open = await run(reg, "preview", { ...opts, selected: ["venues/stage"] }) as InstallPreview;
    expect(open.errors.join(" ")).to.match(/lieu ouvert|open venue/i);
    expect(existsSync(path.join(target, "backups"))).to.equal(false);
  });

  it("rejects removing a venue while installing a definition or creating a folder inside it", async () => {
    const venue = "venues/unused";
    const local = venue + "/fixture-definitions/new.qxf";
    put(source, local, readFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url)));
    mkdirSync(path.join(target, venue));
    const { archive } = await run(registry(source), "export", { selected: [local] }) as { archive: string };
    const opts = { archive, mode: "replace", replaceKinds: ["venue"], selected: [local, venue] };
    const reg = registry(target);
    expect((await run(reg, "preview", opts) as InstallPreview).errors.join(" ")).to.include(local);
    expect(await failure(run(reg, "apply", opts))).to.contain(venue);
    const child = venue + "/empty";
    const invalid = { writes: new Map(), deletes: new Set<string>(), createFolders: new Set([child]), removeFolders: new Set([venue]) };
    expect(await failure(applyInstallChanges(target, [], undefined, invalid, () => Promise.resolve()))).to.contain(child);
    expect(existsSync(path.join(target, local))).to.equal(false);
    expect(existsSync(path.join(target, "backups"))).to.equal(false);
  });

  it("keeps the complete moved folder recoverable when rollback encounters another writer", async () => {
    const original = "shows/extra";
    const outsideInventory = original + "/local.txt";
    putShow(target, "extra", "stage", "Extra");
    put(target, outsideInventory, "original");
    const { archive } = await run(registry(source), "export", { selected: [] }) as { archive: string };
    const opts = { archive, mode: "replace", replaceKinds: ["show"], selected: [original] };
    let reloads = 0;
    const reg = registry(target, () => {
      if (reloads++ === 0) {
        put(target, original + "/external.txt", "new");
        return Promise.reject(new Error("reload failed"));
      }
      return Promise.resolve();
    });
    expect(await failure(run(reg, "apply", opts))).to.match(/copie disponible|backup available/i);
    const [backup] = readdirSync(path.join(target, "backups"));
    expect(readFileSync(path.join(target, "backups", backup!, "removed", outsideInventory), "utf8")).to.equal("original");
    expect(readFileSync(path.join(target, original, "external.txt"), "utf8")).to.equal("new");
  });

  it("preserves the moved copy even when the file rollback succeeds but the runtime reload still fails", async () => {
    const removed = "shows/extra";
    const kept = removed + "/local.txt";
    const added = "private/new.adg";
    putShow(target, "extra", "stage", "Extra");
    put(target, kept, "full folder");
    put(source, added, "payload");
    const { archive } = await run(registry(source), "export", { selected: [added] }) as { archive: string };
    const opts = { archive, mode: "replace", replaceKinds: ["show"], selected: [removed, added] };
    const reg = registry(target, () => Promise.reject(new Error("runtime unavailable")));
    expect(await failure(run(reg, "apply", opts))).to.match(/copie disponible|backup available/i);
    const [backup] = readdirSync(path.join(target, "backups"));
    expect(readFileSync(path.join(target, kept), "utf8")).to.equal("full folder");
    expect(readFileSync(path.join(target, "backups", backup!, "removed", kept), "utf8")).to.equal("full folder");
    expect(existsSync(path.join(target, added))).to.equal(false);
  });

  it("exports and imports a deleted venue's folder (backups/deleted-venues) as history, like backups/deleted", async () => {
    const entry = "backups/deleted-venues/2026-01-01_00-00-00-old";
    const files = [entry + "/venue.json", entry + "/fixtures/h1.json"];
    for (const file of files) put(source, file, '{"id":"old"}');
    const reg = registry(source);
    const { items } = await run(reg, "inventory") as { items: InstallItem[] };
    expect(items.filter((i) => i.kind === "history" && files.includes(i.key)).map((i) => i.key).sort()).to.deep.equal([...files].sort());
    const { archive } = await run(reg, "export", { selected: files }) as { archive: string };
    const result = await run(registry(target), "apply", { archive, selected: files }) as { errors?: unknown[] };
    expect(result.errors ?? []).to.deep.equal([]);
    for (const file of files) expect(readFileSync(path.join(target, file), "utf8")).to.equal('{"id":"old"}');
  });

  it("validates the internal filename recorded in a trash entry", async () => {
    const bin = "backups/deleted-definitions/item";
    const pathToNote = bin + "/meta.json";
    const fixture = bin + "/bar.qxf";
    put(source, pathToNote, JSON.stringify({ file: "wrong-name.qxf", folder: "shared", manufacturer: "Test", model: "Bar", deletedAt: "2026-01-01" }));
    put(source, fixture, "example");
    const item = inventoryInstallFiles(source).find((leaf) => leaf.key === bin)!;
    expect(item.unavailable).to.be.a("string");
    const read = (name: string) => readInstallFile(source, name);
    const archive = await packInstall([{ ...item, unavailable: undefined, digest: installDigest(item.paths, read) }], [bin], read);
    expect(await failure(readInstall(archive))).to.contain(bin);
  });

  it("makes the same per-row copies as the preview, retargeting the imported show to its copied venue", async () => {
    putShow(target, "demo", "stage", "Original");
    put(source, "venues/stage/stage.json", '{"name":"A"}');
    put(target, "venues/stage/stage.json", '{"name":"B"}');
    const archive = await packed();
    const opts = { archive, copies: ["shows/demo", "venues/stage"] };
    const reg = registry(target);
    const preview = await run(reg, "preview", opts) as InstallPreview;
    expect(preview.errors).to.deep.equal([]);
    expect(preview.rows.find((r) => r.key === "shows/demo")?.target).to.equal("shows/demo-copy");
    expect(existsSync(path.join(target, "backups"))).to.equal(false);
    const result = await run(reg, "apply", opts) as InstallPreview & { backup: string };
    expect(result.rows).to.deep.equal(preview.rows);
    expect(JSON.parse(readFileSync(path.join(target, "shows/demo-copy/show.json"), "utf8"))).to.include({ name: "Example", venue: "stage-copy" });
    expect(readFileSync(path.join(target, "venues/stage/stage.json"), "utf8")).to.equal('{"name":"B"}');
    expect(existsSync(path.join(target, result.backup, "before/shows/live/show.json"))).to.equal(true);
  });

  it("reloads the active show on its restored venue while preserving its id", async () => {
    putShow(source, "live", "second", "Revised");
    const archive = await packed();
    let config: unknown = { show: "live", venue: "stage", discovery: false, output: { routes: [] } };
    const plugin = new LightPlugin({ dataRoot: target, midiNative: null, eventBus: new EventBus(), config: {
      get: () => config as Record<string, unknown>,
      set: (value) => { config = value; return Promise.resolve(); },
    } });
    const opts = { archive, selected: ["shows/live", "venues/second"] };
    await run(plugin.commands, "apply", opts);
    const settings = await plugin.commands.invoke("show.settings", {}, systemContext("cli"));
    expect(settings).to.include({ name: "Revised", venue: "second" });
    expect(config).to.include({ show: "live", venue: "second" });
    const repeated = await run(plugin.commands, "preview", opts) as InstallPreview;
    expect(repeated.rows.filter((row) => row.selected)).to.deep.equal([]);
  });

  it("refuses an unreadable destination venue and restores the live venue store after a failed retarget", async () => {
    putShow(source, "live", "second", "Revised");
    put(target, "venues/second/fixtures/broken.json", "{");
    const archive = await packed();
    const plugin = new LightPlugin({ dataRoot: target, midiNative: null, eventBus: new EventBus(), config: {
      get: () => ({ show: "live", venue: "stage", discovery: false, output: { routes: [] } }),
      set: () => Promise.resolve(),
    } });
    const opts = { archive, selected: ["shows/live"] };
    expect((await run(plugin.commands, "preview", opts) as InstallPreview).errors.join(" ")).to.include("second");
    expect(await failure(run(plugin.commands, "apply", opts))).to.contain("second");
    expect(existsSync(path.join(target, "backups"))).to.equal(false);
    const retarget = plugin.venue.retarget.bind(plugin.venue);
    plugin.venue.retarget = (newRoot, backups, definitions) => {
      retarget(newRoot, backups, definitions);
      if (newRoot === path.join(target, "venues/second")) throw new Error("injected retarget failure");
    };
    const fixVenue = { ...opts, selected: ["shows/live", "venues/second"] };
    expect((await run(plugin.commands, "preview", fixVenue) as InstallPreview).errors).to.deep.equal([]);
    expect(await failure(run(plugin.commands, "apply", fixVenue))).to.contain("injected retarget failure");
    expect(plugin.venue.store.root).to.equal(path.join(target, "venues/stage"));
    expect(await plugin.commands.invoke("show.settings", {}, systemContext("cli"))).to.include({ name: "Live", venue: "stage" });
    expect(readFileSync(path.join(target, "venues/second/fixtures/broken.json"), "utf8")).to.equal("{");
  });

  it("preserves unselected shows, blocks removing the open show and refuses a show without its venue", async () => {
    putShow(target, "extra", "stage", "Extra");
    putShow(target, "other", "stage", "Other");
    putShow(source, "fresh", "new", "Fresh");
    const archive = await packed();
    const reg = registry(target);
    const opts = { archive, mode: "replace", replaceKinds: ["show"], selected: ["shows/extra"] };
    const preview = await run(reg, "preview", { ...opts, selected: ["shows/live"] }) as InstallPreview;
    expect(preview.errors).to.have.length(1);
    expect(await failure(run(reg, "apply", { archive, selected: ["shows/fresh"] }))).to.match(/Lieu|venue/);
    await run(reg, "apply", opts);
    expect(readdirSync(path.join(target, "shows")).sort()).to.deep.equal(["live", "other"]);
  });

  it("rolls back a partial restore, keeps a pre-import copy, and never publishes archive arguments", async () => {
    putShow(target, "demo", "stage", "Original");
    let attempts = 0;
    const reg = registry(target, () => ++attempts === 1 ? Promise.reject(new Error("reload")) : Promise.resolve());
    const events: CommandEvent[] = [];
    reg.onCommand((event) => events.push(event));
    const archive = await packed();
    expect(await failure(run(reg, "apply", { archive, password: "example" }))).to.contain("reload");
    expect(events[0]?.args).to.deep.equal({});
    expect(readFileSync(path.join(target, "shows/demo/show.json"), "utf8")).to.contain("Original");
    expect(readdirSync(path.join(target, "backups"))).to.have.length(1);
    expect(await failure(reg.invoke("install.export", { selected: [] }, { origin: "ui", can: () => false }))).to.contain("auth:admin");
    expect(await failure(reg.invoke("install.apply", { archive }, systemContext("osc")))).to.contain("auth:admin");
  });

  it("rejects a changed payload, undeclared data, and a stale selection before treating the archive as usable", async () => {
    const bytes = Buffer.from(await packed(), "base64");
    const entries = unzipSync(bytes);
    entries["shows/demo/show.json"] = Buffer.from("{}");
    expect(await failure(readInstall(zipSync(entries)))).to.contain("shows/demo");
    const extra = unzipSync(bytes);
    extra["private/surplus.adg"] = Buffer.from([2]);
    expect(await failure(readInstall(zipSync(extra)))).to.match(/déclarés|undeclared/);
    expect(await failure(run(registry(source), "export", { selected: ["absent"] }))).to.match(/sélection|selection/);
  });

  it("previews encrypted selections while locked and verifies selected secrets across the binary transport", async () => {
    const name = "secrets/master.json";
    const data = Buffer.from('"example-secret"');
    const leaf: InstallItem = { key: name, kind: "secret", paths: [name], label: "Master", dependencies: [], digest: installDigest([name], () => data) };
    const zip = await packInstall([leaf], [name], () => data, new Date(0), "example");
    const wire = decodeInstallUpload(encodeInstallUpload(zip, { importSecrets: true, password: "example" }));
    expect(wire.options).to.deep.equal({ importSecrets: true, password: "example" });
    const locked = await readInstall(wire.bytes);
    expect(locked.manifest.encrypted).to.equal(true);
    expect(locked.manifest.items[0]?.digest).to.not.equal(leaf.digest);
    expect(Buffer.from(locked.files.get(name)!).includes(data)).to.equal(false);
    const restored = await readInstall(wire.bytes, "example");
    expect(restored.manifest.items[0]?.digest).to.equal(leaf.digest);
    expect(Buffer.from(restored.files.get(name)!).equals(data)).to.equal(true);
    expect(await failure(readInstall(wire.bytes, "incorrect"))).to.match(/mot de passe|password/i);
  });
});
