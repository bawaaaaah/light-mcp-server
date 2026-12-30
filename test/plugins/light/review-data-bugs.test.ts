import { expect } from "chai";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { strToU8, zipSync } from "fflate";
import { z } from "zod";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { runAutoBackup, writeBackup, type FileServices } from "../../../src/plugins/light/commands/file-commands.js";
import { inventoryInstallFiles } from "../../../src/plugins/light/data/install-inventory.js";
import { AUTO_KEEP } from "../../../src/plugins/light/data/retention.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";

describe("review bugs: shows, venues, proposals and backups on disk", () => {
  let plugin: LightPlugin;
  let dataRoot: string;
  let config: unknown;
  /** What the commands used here answer with, as far as these tests read it. */
  interface Answer { id: string; venue: string; backup: string; notLoaded: string[] }
  const run = <T = Answer>(name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext("ui")) as Promise<T>;
  const fails = async (name: string, args: unknown, message?: RegExp): Promise<void> => {
    const error = await run(name, args).then(() => undefined, (e: Error) => e);
    expect(error, `${name} should be refused`).to.not.equal(undefined);
    if (message) expect(error!.message).to.match(message);
  };
  const groups = async () => (await run<{ id: string; name: string }[]>("group.list")).map((g) => `${g.id}:${g.name}`).sort();
  /** Every file of a folder with its text, to tell that nothing was written. */
  const content = (dir: string): Record<string, string> =>
    Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((f) => [relative(dir, f), readFileSync(f, "utf8")]));
  const archive = (name: string, files: Record<string, string>) => {
    mkdirSync(join(dataRoot, "backups"), { recursive: true });
    const all = { "manifest.json": JSON.stringify({ format: "lightshow", version: 1 }), ...files };
    writeFileSync(join(dataRoot, "backups", name), zipSync(Object.fromEntries(Object.entries(all).map(([k, v]) => [k, strToU8(v)]))));
    return name;
  };

  beforeEach(() => {
    dataRoot = join(mkdtempSync(join(tmpdir(), "light-review-data-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    config = { discovery: false, output: { routes: [], standby: true }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => config, set: async (c) => void (config = c) }, dataRoot, midiNative: null });
  });
  afterEach(async () => { await plugin.stop(); });

  it("refuses to apply or take back a proposal on another show than its own", async () => {
    await run("group.put", { group: { id: "front", name: "Show A front" } });
    await run("show.create", { name: "B", venue: "current" });
    await run("group.put", { group: { id: "front", name: "Show B front" } });
    await run("show.open", { id: "default" });
    const applied = await run("show.propose", { changes: [{ command: "group.put", args: { group: { id: "front", name: "A renamed" } } }, { command: "group.put", args: { group: { id: "back", name: "new in A" } } }] });
    await run("show.apply", { id: applied.id });
    const pending = await run("show.propose", { changes: [{ command: "group.put", args: { group: { id: "front", name: "meant for A" } } }] });
    await run("show.open", { id: "b" });
    await run("group.put", { group: { id: "back", name: "B back" } });
    const before = await groups();
    await fails("show.revert", { id: applied.id }, /show/);
    await fails("show.apply", { id: pending.id }, /show/);
    expect(await groups()).to.deep.equal(before);
    await run("show.open", { id: "default" });
    await run("show.apply", { id: pending.id });
    await run("show.revert", { id: applied.id });
  });

  for (const [where, file] of [["show", "shows/b/looks/x.json"], ["venue", "venues/b/zones/x.json"]] as const) {
    it(`opens nothing of a show whose ${where} holds a truncated file`, async () => {
      await run("group.put", { group: { id: "a-only", name: "A only" } });
      await run("show.create", { name: "B", venue: "new", open: false });
      mkdirSync(join(dataRoot, file, ".."), { recursive: true });
      writeFileSync(join(dataRoot, file), "{ truncated");
      await run("blackout", { on: true });
      await fails("show.open", { id: "b" }, /x\.json/);
      expect(plugin.getInstallationConfig().show).to.equal("default");
      expect(plugin.runtime.store.root).to.equal(join(dataRoot, "shows", "default"));
      expect(plugin.engine.isBlackout(), "the refused open changed nothing live").to.equal(true);
      expect(await groups()).to.deep.equal(["a-only:A only"]);
      await run("group.put", { group: { id: "typed-after", name: "after" } });
      expect(existsSync(join(dataRoot, "shows/default/groups/typed-after.json"))).to.equal(true);
      expect(existsSync(join(dataRoot, "shows/b/groups/typed-after.json"))).to.equal(false);
    });
  }

  it("restores nothing of an archive whose content is not valid", async () => {
    await run("group.put", { group: { id: "precious", name: "p" } });
    const before = content(join(dataRoot, "shows/default"));
    const group = JSON.stringify({ id: "a", name: "a" });
    const bad: Record<string, Record<string, string>> = {
      "both.lightshow": { "show/show.json": "{}", "show/groups/a.json": group, "show/groups/a.json/z.json": "{}" },
      "settings.lightshow": { "show/show.json": JSON.stringify({ name: 5 }), "show/groups/a.json": group },
      "folder.lightshow": { "show/show.json": "{}", "show/groups/a.json/z.json": "{}" },
    };
    for (const [name, files] of Object.entries(bad)) {
      const file = archive(name, files);
      await fails("backup.restore", { file, dryRun: true });
      await fails("backup.restore", { file });
      expect(content(join(dataRoot, "shows/default")), name).to.deep.equal(before);
      expect(await groups(), name).to.deep.equal(["precious:p"]);
    }
  });

  it("restores its own backup of a show holding a file it does not load, and says so", async () => {
    await run("group.put", { group: { id: "precious", name: "p" } });
    writeFileSync(join(dataRoot, "shows/default/groups/file-a.json"), JSON.stringify({ id: "real", name: "r" }));
    const before = content(join(dataRoot, "shows/default/groups"));
    const { backup } = await run("show.reset");
    const restored = await run("backup.restore", { file: backup });
    expect(restored.notLoaded).to.have.length(1);
    expect(restored.notLoaded[0]).to.match(/show\/groups\/file-a\.json/);
    expect(content(join(dataRoot, "shows/default/groups"))).to.deep.equal(before);
    expect(await groups()).to.deep.equal(["precious:p"]);
    const lint = await run("show.lint");
    expect(JSON.stringify(lint)).to.match(/file-a\.json/);
  });

  it("puts the show back when writing the venue of a restore fails", async () => {
    await run("group.put", { group: { id: "precious", name: "p" } });
    const before = content(join(dataRoot, "shows/default"));
    // a file where a folder of the venue has to be: the venue's write fails after the show's
    writeFileSync(join(dataRoot, "venues/default/blocked"), "not a folder");
    const name = archive("late.lightshow", { "show/show.json": "{}", "show/groups/a.json": JSON.stringify({ id: "a", name: "a" }), "venue/blocked/x.json": "{}" });
    await fails("backup.restore", { file: name });
    expect(content(join(dataRoot, "shows/default"))).to.deep.equal(before);
    expect(await groups()).to.deep.equal(["precious:p"]);
  });

  it("gives a reset show its own empty venue when the venue is shared", async () => {
    await run("venue.fixture.put", { fixture: { id: "f1", name: "F1", manufacturer: "Generic", model: "Generic Dimmer", mode: "1 Channel", universe: 1, address: 1 } });
    await run("show.create", { name: "Sharer", venue: "current", open: false });
    mkdirSync(join(dataRoot, "venues/default/fixture-definitions"), { recursive: true });
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "venues/default/fixture-definitions/unused.qxf"));
    const shared = content(join(dataRoot, "venues/default"));
    const result = await run("show.reset", { venue: true });
    expect(result.venue).to.not.equal("default");
    expect(plugin.getInstallationConfig().venue).to.equal(result.venue);
    expect(content(join(dataRoot, "venues/default"))).to.deep.equal(shared);
    expect(await run("venue.fixture.list")).to.deep.equal([]);
    expect(existsSync(join(dataRoot, "venues", result.venue, "fixture-definitions/unused.qxf"))).to.equal(true);
  });

  it("keeps the venue's own definitions when a reset empties an unshared venue", async () => {
    mkdirSync(join(dataRoot, "venues/default/fixture-definitions"), { recursive: true });
    copyFileSync(new URL("../../fixtures/spot.qxf", import.meta.url), join(dataRoot, "venues/default/fixture-definitions/unused.qxf"));
    await run("venue.fixture.put", { fixture: { id: "f1", name: "F1", manufacturer: "Generic", model: "Generic Dimmer", mode: "1 Channel", universe: 1, address: 1 } });
    const result = await run("show.reset", { venue: true });
    expect(result.venue).to.equal("default");
    expect(await run("venue.fixture.list")).to.deep.equal([]);
    expect(existsSync(join(dataRoot, "venues/default/fixture-definitions/unused.qxf"))).to.equal(true);
  });

  it("never writes a backup over another made in the same second", () => {
    const files = (plugin as unknown as { files: FileServices }).files;
    const now = new Date(2026, 0, 1, 12, 0, 0);
    const names = [writeBackup(files, "x", now), writeBackup(files, "x", now), writeBackup(files, "x", now)];
    expect(new Set(names).size).to.equal(3);
    for (const name of names) expect(existsSync(join(dataRoot, "backups", name))).to.equal(true);
  });

  it("does not load an object whose id is not the name of its file", () => {
    const root = join(dataRoot, "store");
    mkdirSync(join(root, "things"), { recursive: true });
    writeFileSync(join(dataRoot, "keep.json"), "{}");
    writeFileSync(join(root, "things/file-a.json"), JSON.stringify({ id: "other" }));
    writeFileSync(join(root, "things/q.json"), JSON.stringify({ id: "../../keep" }));
    writeFileSync(join(root, "things/ok.json"), JSON.stringify({ id: "ok" }));
    const store = new FolderStore(root);
    const things = store.collection("things", z.object({ id: z.string() }));
    expect(things.list().map((t) => t.id)).to.deep.equal(["ok"]);
    expect(store.loadErrors).to.have.length(2);
    expect(things.delete("../../keep")).to.equal(false);
    expect(existsSync(join(dataRoot, "keep.json"))).to.equal(true);
  });

  it("does not hand a deleted show's history to a new show of the same id", async () => {
    await run("show.create", { name: "Old", venue: "current" });
    await run("group.put", { group: { id: "secret", name: "from the old show" } });
    await run("group.delete", { id: "secret" });
    await run("show.open", { id: "default" });
    await run("show.delete", { id: "old" });
    const created = await run("show.create", { name: "Old", venue: "current" });
    expect(created.id).to.equal("old");
    expect(await run("history.deleted", { collection: "groups" })).to.deep.equal([]);
    // kept, beside the deleted show
    const kept = join(dataRoot, "backups/deleted-history");
    expect(readdirSync(kept, { recursive: true }).some((f) => String(f).endsWith("secret.json"))).to.equal(true);
  });

  it("does not hand a deleted venue's history to a new venue of the same id", async () => {
    await run("show.create", { name: "Old", venue: "new" });
    await run("venue.fixture.put", { fixture: { id: "f1", name: "F1", manufacturer: "Generic", model: "Generic Dimmer", mode: "1 Channel", universe: 1, address: 1 } });
    await run("venue.fixture.delete", { id: "f1" });
    await run("show.open", { id: "default" });
    await run("show.delete", { id: "old" });
    await run("venue.delete", { id: "old" });
    expect(existsSync(join(dataRoot, "backups/venues/old"))).to.equal(false);
    const kept = join(dataRoot, "backups/deleted-venue-history");
    expect(readdirSync(kept, { recursive: true }).some((f) => String(f).endsWith("f1.json"))).to.equal(true);
    // history left by a deletion made before this: moved away when the id is taken again
    mkdirSync(join(dataRoot, "backups/venues/older/x"), { recursive: true });
    const created = await run("show.create", { name: "Older", venue: "new" });
    expect(created.venue).to.equal("older");
    expect(existsSync(join(dataRoot, "backups/venues/older/x"))).to.equal(false);
  });

  it("never rotates away the automatic backups of a deleted show", async () => {
    mkdirSync(join(dataRoot, "backups"), { recursive: true });
    const auto = (day: number) => `old-2026-01-${String(day).padStart(2, "0")}_10-00-00-auto.lightshow`;
    await run("show.create", { name: "Old", venue: "current", open: false });
    writeFileSync(join(dataRoot, "backups", auto(1)), "of the deleted show");
    await run("show.delete", { id: "old" });
    // one left by a show deleted before this
    writeFileSync(join(dataRoot, "backups", auto(2)), "older still");
    await run("show.create", { name: "Old", venue: "current" });
    const files = (plugin as unknown as { files: FileServices }).files;
    for (let day = 3; day < 3 + AUTO_KEEP + 2; day++) runAutoBackup(files, true, new Date(2026, 0, day, 10, 0, 0));
    const texts = readdirSync(join(dataRoot, "backups")).filter((f) => f.endsWith(".lightshow")).map((f) => readFileSync(join(dataRoot, "backups", f), "latin1"));
    expect(texts).to.include("of the deleted show");
    expect(texts).to.include("older still");
  });

  it("changes nothing when the open show is pointed at a broken venue", async () => {
    await run("show.create", { name: "B", venue: "new", open: false });
    mkdirSync(join(dataRoot, "venues/b/zones"), { recursive: true });
    writeFileSync(join(dataRoot, "venues/b/zones/x.json"), "{ truncated");
    const before = content(join(dataRoot, "shows/default"));
    await fails("show.venue.set", { venue: "b" }, /x\.json/);
    expect(content(join(dataRoot, "shows/default"))).to.deep.equal(before);
    expect(plugin.getInstallationConfig().venue).to.equal("default");
  });

  it("says a proposal belongs to another show instead of previewing it on the open one", async () => {
    const pending = await run("show.propose", { changes: [{ command: "group.put", args: { group: { id: "front", name: "meant for A" } } }] });
    await run("show.create", { name: "B", venue: "current" });
    await run("group.put", { group: { id: "front", name: "B front" } });
    type Listed = { id: string; elsewhere?: string; preview: { id?: string; changes?: unknown[] }[] }[];
    const [listed] = await run<Listed>("show.proposals");
    expect(listed).to.include({ id: pending.id, elsewhere: "show" });
    expect(listed!.preview).to.deep.equal([{ command: "group.put", valid: true, collection: "groups", id: "front", changes: [] }]);
    await run("show.open", { id: "default" });
    const [back] = await run<Listed>("show.proposals");
    expect(back!.elsewhere).to.equal(undefined);
  });

  it("carries the history of deleted shows and venues in an installation export", () => {
    for (const bin of ["deleted-history", "deleted-venue-history"]) {
      const file = `backups/${bin}/2026-01-01_10-00-00-old/2026-01-01T09-00-00-000Z-abcdef/groups/a.json`;
      mkdirSync(join(dataRoot, file, ".."), { recursive: true });
      writeFileSync(join(dataRoot, file), "{}");
      expect(inventoryInstallFiles(dataRoot).map((item) => item.key)).to.include(file);
    }
  });

  it("publishes no change for a restore or a positions import that only previews", async () => {
    await run("show.create", { name: "Other", venue: "new", open: false });
    const file = archive("good.lightshow", { "show/show.json": "{}" });
    const events: string[] = [];
    plugin.commands.onCommand((e) => events.push(e.name));
    await run("backup.restore", { file, dryRun: true });
    await run("venue.positions.import", { from: "other" });
    expect(events.filter((n) => n === "backup.restore" || n === "venue.positions.import")).to.deep.equal([]);
  });

  it("numbers a second snapshot of a 64-character name", async () => {
    const name = "a".repeat(64);
    const first = await run("snapshot.save", { name });
    const second = await run("snapshot.save", { name });
    expect(first.id).to.equal(name);
    expect(second.id).to.equal(`${"a".repeat(62)}-2`);
  });
});
