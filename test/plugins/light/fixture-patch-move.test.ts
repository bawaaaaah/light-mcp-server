import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import type { PatchMoveResult } from "../../../src/plugins/light/commands/fixture-patch-move.js";
import { CommandError, systemContext } from "../../../src/plugins/light/commands/registry.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";

describe("moving a fixture on a shared venue", () => {
  let root: string;
  let plugin: LightPlugin;
  let pauseSave: (() => Promise<void>) | undefined;
  let other: string;
  const run = (command: string, args: unknown = {}) => plugin.commands.invoke(command, args, systemContext());
  const fixture = () => plugin.venue.fixtures.get("par")!;
  const venues = () => run("venue.list") as Promise<{ id: string; active: boolean; shows: string[] }[]>;
  const address = { id: "par", universe: 1, address: 100 };
  const plan = (args = address) => run("venue.fixture.move", { ...args, dryRun: true }) as Promise<PatchMoveResult>;
  const reject = async (action: Promise<unknown>, reason: RegExp) => {
    try {
      await action;
    } catch (error) {
      expect(error).to.be.instanceOf(CommandError);
      expect((error as Error).message).to.match(reason);
      return;
    }
    expect.fail("expected a refusal");
  };

  const holdNextSave = () => {
    let entered: (() => void) | undefined;
    let release: ((error?: Error) => void) | undefined;
    const saving = new Promise<void>((resolve) => { entered = resolve; });
    const wait = new Promise<void>((resolve, rejectSave) => {
      release = (error) => error === undefined ? resolve() : rejectSave(error);
    });
    pauseSave = () => {
      entered?.();
      return wait;
    };
    return { saving, release: (error?: Error) => release?.(error) };
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "light-patch-move-"));
    mkdirSync(join(root, "fixtures"));
    copyFileSync(new URL("../../fixtures/mode-par.qxf", import.meta.url), join(root, "fixtures", "mode-par.qxf"));
    let config: unknown = { discovery: false, output: { routes: [] } };
    pauseSave = undefined;
    plugin = new LightPlugin({
      eventBus: new EventBus(), dataRoot: root, midiNative: null, serial: null,
      config: {
        get: () => config,
        set: async (next) => {
          if (pauseSave) {
            const wait = pauseSave;
            pauseSave = undefined;
            await wait();
          }
          config = next;
        },
      },
    });
    const model = { manufacturer: "Test", model: "Mode Par", mode: "6 Channel" };
    await run("venue.fixture.put", { fixture: { ...model, id: "par", name: "Par", universe: 1, address: 1 } });
    await run("venue.fixture.put", { fixture: { ...model, id: "neighbor", name: "Voisin", universe: 1, address: 10 } });
    other = (await run("show.create", { name: "Show voisin", venue: "current", open: false }) as { id: string }).id;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("plans without writing, refuses a bare write and moves the shared patch on confirmation", async () => {
    const original = await venues();
    const preview = await plan({ ...address, address: 8 });
    expect(preview.sharedWith).to.deep.equal(["Show voisin"]);
    expect(preview.warnings.join()).to.contain("Voisin");
    expect(fixture().address).to.equal(1);
    expect(await venues()).to.deep.equal(original);
    await reject(run("venue.fixture.put", { fixture: { ...fixture(), address: 8 } }), /Show voisin/);
    await reject(run("venue.fixture.move", { ...address, address: 8, revision: preview.revision }), /portée/);
    const done = await run("venue.fixture.move", { ...address, address: 8, revision: preview.revision, shared: "all" });
    expect(done).to.deep.include({ moved: true, warnings: preview.warnings });
    expect(fixture().address).to.equal(8);
    await run("show.open", { id: other });
    expect(fixture().address).to.equal(8);
    expect((await venues()).length).to.equal(original.length);
  });

  it("moves in place when « copy » is asked on a venue no longer shared", async () => {
    const preview = await plan();
    await run("venue.fixture.move", { ...address, revision: preview.copyRevision, shared: "copy" });
    const venuesAfter = await venues();
    expect((await plan({ ...address, address: 200 })).sharedWith).to.deep.equal([]);
    expect(await run("venue.fixture.move", { ...address, address: 200, shared: "copy" })).to.include({ moved: true });
    expect(fixture().address).to.equal(200);
    expect(await venues()).to.deep.equal(venuesAfter);
  });

  it("rejects an invalid destination and a stale plan before copying", async () => {
    const original = await venues();
    const preview = await plan();
    await reject(run("venue.fixture.move", { ...address, address: 511, revision: preview.copyRevision, shared: "copy" }), /dépassent 512/);
    await run("venue.fixture.put", { fixture: { ...fixture(), address: 3 }, shared: "all" });
    await reject(run("venue.fixture.move", { ...address, revision: preview.copyRevision, shared: "copy" }), /nouveau plan/);
    expect(await venues()).to.deep.equal(original);
    expect(fixture().address).to.equal(3);
  });

  it("requires a new copy plan if the playing looks change and lets the shared move proceed", async () => {
    await run("venue.canvas.put", { canvas: { id: "none", name: "Vide", topology: "line", cells: 1, render: [] } });
    await run("look.put", { look: { id: "playing", name: "En jeu", canvas: "none", technique: { kind: "plat", color: "#ffffff" } } });
    const preview = await plan();
    expect(preview.stopped).to.deep.equal([]);
    await run("look.go", { id: "playing" });
    await reject(run("venue.fixture.move", { ...address, revision: preview.copyRevision, shared: "copy" }), /looks en jeu ont changé/);
    expect(fixture().address).to.equal(1);
    expect((await plan()).stopped).to.deep.equal(["En jeu"]);
    expect(await run("venue.fixture.move", { ...address, revision: preview.revision, shared: "all" })).to.include({ moved: true });
    expect(plugin.runtime.isActive("playing")).to.equal(true);
  });

  it("copies only for the open show and accepts a retry without another copy", async () => {
    const original = await venues();
    const events: (readonly string[] | undefined)[] = [];
    plugin.commands.onCommand((event) => {
      if (event.ok && event.name === "venue.fixture.move") events.push(event.changes);
    });
    const preview = await plan();
    expect(events).to.be.empty;
    const args = { ...address, revision: preview.copyRevision, shared: "copy" };
    expect(await run("venue.fixture.move", args)).to.deep.include({ detached: true, moved: true });
    expect(events).to.deep.equal([["patch", "motion", "show"]]);
    const after = await venues();
    expect(after).to.have.length(original.length + 1);
    expect(fixture().address).to.equal(100);
    await run("venue.fixture.move", args);
    expect(await venues()).to.deep.equal(after);
    await run("show.open", { id: other });
    expect(fixture().address).to.equal(1);
    expect((await venues()).find(({ active }) => active)?.id).to.equal(original.find(({ active }) => active)?.id);
  });

  it("rechecks the live roots before activating a copy after a delayed save", async () => {
    const original = await venues();
    await run("venue.canvas.put", { canvas: { id: "none", name: "Vide", topology: "line", cells: 1, render: [] } });
    await run("look.put", { look: { id: "new", name: "Nouveau", canvas: "none", technique: { kind: "plat", color: "#ffffff" } } });
    const preview = await plan();
    const gate = holdNextSave();
    const pending = reject(run("venue.fixture.move", { ...address, revision: preview.copyRevision, shared: "copy" }), /pendant la copie/);
    await gate.saving;
    try {
      await run("look.go", { id: "new" });
    } finally {
      gate.release();
      await pending;
    }
    expect(plugin.runtime.isActive("new")).to.equal(true);
    expect(fixture().address).to.equal(1);
    expect(await venues()).to.deep.equal(original);
  });

  it("keeps the running show while saving, prevents adoption and removes a failed copy", async () => {
    const original = await venues();
    await run("venue.canvas.put", { canvas: { id: "none", name: "Vide", topology: "line", cells: 1, render: [] } });
    await run("look.put", { look: { id: "playing", name: "En jeu", canvas: "none", technique: { kind: "plat", color: "#ffffff" } } });
    await run("look.go", { id: "playing" });
    const preview = await plan();
    const gate = holdNextSave();
    const pending = reject(run("venue.fixture.move", { ...address, revision: preview.copyRevision, shared: "copy" }), /configuration save failed/);
    await gate.saving;
    try {
      const staged = (await run("show.list") as { active: boolean; venue: string }[]).find(({ active }) => active)!.venue;
      expect(staged).not.to.equal(basename(plugin.venue.store.root));
      expect(plugin.runtime.isActive("playing")).to.equal(true);
      expect((await venues()).find(({ id }) => id === staged)).to.equal(undefined);
      await reject(run("show.venue.set", { show: other, venue: staged }), /copie .*cours/);
      await reject(run("show.open", { id: plugin.state().show.id }), /copie .*cours/);
      expect(plugin.runtime.isActive("playing")).to.equal(true);
    } finally {
      gate.release(new Error("configuration save failed"));
      await pending;
    }
    expect(await venues()).to.deep.equal(original);
    expect(fixture().address).to.equal(1);
    expect(plugin.runtime.isActive("playing")).to.equal(true);
    expect(await run("venue.fixture.move", { ...address, revision: preview.copyRevision, shared: "copy" })).to.deep.include({ detached: true });
    expect(fixture().address).to.equal(100);
    expect(plugin.runtime.isActive("playing")).to.equal(false);
  });
});
