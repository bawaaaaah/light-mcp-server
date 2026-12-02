import { expect } from "chai";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { prepareMigrationJournal, readMigrationHistory, recoverDefinitionMigrationOnStartup } from "../../../src/plugins/light/data/definition-migration-journal.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import type { CorrectionReview, OtherVenueUse, QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { moveToTrash } from "../../../src/plugins/light/venue/library.js";
import { modeSignature } from "../../../src/plugins/light/venue/mode-dependencies.js";
import { modelKey, type ModelOverrides } from "../../../src/plugins/light/venue/overrides.js";
import { parseQxf } from "../../../src/plugins/light/venue/qxf-import.js";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-edit.js";

// Synthetic definitions only: no real manufacturer or model.
const wash = `<?xml version="1.0" encoding="UTF-8"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Manufacturer>Synthetic</Manufacturer>
 <Model>Review Wash</Model>
 <Type>Moving Head</Type>
 <Channel Name="Dimmer" Preset="IntensityDimmer"/>
 <Channel Name="Gobo">
  <Group Byte="0">Gobo</Group>
  <Capability Min="0" Max="127">Open</Capability>
  <Capability Min="128" Max="255">Dots</Capability>
 </Channel>
 <Channel Name="Wheel">
  <Group Byte="0">Colour</Group>
  <Capability Min="0" Max="63" Color="#ff0000">Red</Capability>
  <Capability Min="64" Max="255" Color="#0000ff">Blue</Capability>
 </Channel>
 <Mode Name="3 Channel">
  <Channel Number="0">Dimmer</Channel>
  <Channel Number="1">Gobo</Channel>
  <Channel Number="2">Wheel</Channel>
 </Mode>
</FixtureDefinition>
`;
const key = modelKey("Synthetic", "Review Wash");
const signature = modeSignature({ def: parseQxf(wash), mode: parseQxf(wash).modes[0]! });
const settings = (): ModelOverrides => ({
  id: key, manufacturer: "Synthetic", model: "Review Wash",
  overrides: {
    dependencies: { "mode:3 Channel": { signature, rules: [{ selector: 1, min: 0, max: 127, blocked: [0] }] } },
    fadeRanges: { "mode:3 Channel": { signature, rules: [{ offset: 1, min: 0, max: 127 }] } },
    wheel: { slots: { 64: { off: true } } },
  },
});

type Opened = { draft: QxfDraft; version: string; folder?: string; elsewhere?: number; versions: { stamp: string; migration?: boolean }[] };
type Plan = {
  id: string; file: string; folder: string; token: string; previous?: string; created?: string; blockers: string[]; copy: boolean; unchanged: boolean;
  otherVenues: OtherVenueUse[]; corrections: CorrectionReview[]; requiresCorrections: boolean;
  migration: { fixtures: { id: string }[]; requiresShared: boolean };
};

describe("shared definitions: review, history and venue settings", () => {
  let root: string;
  let plugin: LightPlugin;
  const sharedFile = () => path.join(root, "fixtures", "wash.qxf");
  const ownDir = () => path.join(root, "venues", "default", "fixture-definitions");
  const ownFiles = () => existsSync(ownDir()) ? readdirSync(ownDir()) : [];
  const shared: QxfEditSource = { kind: "library", id: "shared/wash.qxf", action: "edit" };
  const run = <T>(name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext()) as Promise<T>;
  const failure = (work: Promise<unknown>) => work.then(() => expect.fail("command must fail"), (e: CommandError) => e);
  const open = (source: QxfEditSource = shared) => run<Opened>("library.edit.open", { source });
  const plan = (opened: Opened, options: Record<string, unknown> = {}, source: QxfEditSource = shared) =>
    run<Plan>("library.edit", { source, draft: opened.draft, version: opened.version, dryRun: true, ...options });
  async function save(opened: Opened, options: Record<string, unknown> = {}, source: QxfEditSource = shared) {
    const { token, blockers } = await plan(opened, options, source);
    expect(blockers).to.deep.equal([]);
    return run<Plan>("library.edit", { source, draft: opened.draft, version: opened.version, token, ...options });
  }
  const channel = (opened: Opened, name: string) => opened.draft.channels.find((c) => c.name === name)!;
  const venueFile = (venue: string, file: string) => path.join(root, "venues", venue, file);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-shared-review-"));
    mkdirSync(path.join(root, "fixtures"), { recursive: true });
    writeFileSync(sharedFile(), wash);
    let config: unknown = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null,
      config: { get: () => config, set: async (c) => { config = c; } }, now: () => Date.UTC(2026, 0, 1) });
    plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Synthetic", model: "Review Wash", mode: "3 Channel", universe: 1, address: 1 });
    plugin.runtime.faders.put({ id: "gobo", name: "Gobo", channels: [{ fixture: "wash", offset: 1 }] });
  });
  afterEach(() => {
    chmodSync(path.join(root, "fixtures"), 0o755);
    rmSync(root, { force: true, recursive: true });
  });

  async function otherVenue(name = "Elsewhere", mode = "3 Channel"): Promise<{ show: string; venue: string }> {
    const { id, venue } = await run<{ id: string; venue: string }>("show.create", { name, venue: "new", open: false });
    mkdirSync(venueFile(venue, "fixtures"), { recursive: true });
    writeFileSync(venueFile(venue, "fixtures/far.json"), JSON.stringify({ id: "far", name: "Far", manufacturer: "Synthetic", model: "Review Wash", mode, universe: 1, address: 1 }));
    return { show: id, venue };
  }
  function secondShow(): void {
    mkdirSync(path.join(root, "shows", "second"), { recursive: true });
    writeFileSync(path.join(root, "shows", "second", "show.json"), JSON.stringify({ name: "Second", venue: "default" }));
  }

  describe("venue settings tied to the definition", () => {
    it("re-signs dependencies and no-fade ranges after a rename, here and in another venue, in one journal", async () => {
      const elsewhere = await otherVenue();
      plugin.venue.models.put(settings());
      mkdirSync(venueFile(elsewhere.venue, "models"), { recursive: true });
      writeFileSync(venueFile(elsewhere.venue, `models/${key}.json`), JSON.stringify(settings()));
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const reviewed = await plan(opened, { everyone: true });
      expect(reviewed.requiresCorrections).to.equal(false);
      expect(reviewed.corrections.map(({ venue, carried }) => ({ venue, carried: carried.length }))).to.deep.equal([
        { venue: "default", carried: 2 }, { venue: elsewhere.venue, carried: 2 },
      ]);
      const saved = await save(opened, { everyone: true });
      const after = parseQxf(readFileSync(sharedFile(), "utf8"));
      const resigned = modeSignature({ def: after, mode: after.modes[0]! });
      expect(plugin.venue.models.get(key)?.overrides.dependencies?.["mode:3 Channel"]?.signature).to.equal(resigned);
      const far = JSON.parse(readFileSync(venueFile(elsewhere.venue, `models/${key}.json`), "utf8")) as ModelOverrides;
      expect(far.overrides.fadeRanges?.["mode:3 Channel"]?.signature).to.equal(resigned);
      expect([...readMigrationHistory(root, saved.previous!, "fixtures/wash.qxf")!.files.keys()].sort()).to.deep.equal(
        ["fixtures/wash.qxf", `venues/${elsewhere.venue}/models/${key}.json`, `venues/default/models/${key}.json`].sort());
    });

    it("re-signs the model record kept under the legacy Latin-1 spelling, found as the venue finds it", async () => {
      const latin = wash.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"').replace("<Manufacturer>Synthetic</Manufacturer>", "<Manufacturer>Société Fictive</Manufacturer>")
        .replace("<Model>Review Wash</Model>", "<Model>Lyre Éclat</Model>");
      writeFileSync(path.join(root, "fixtures", "latin.qxf"), Buffer.from(latin, "latin1"));
      plugin.venue.refreshDefinitions(true);
      const broken = (name: string) => Buffer.from(name, "latin1").toString("utf8");
      const names = { manufacturer: broken("Société Fictive"), model: broken("Lyre Éclat") };
      plugin.venue.fixtures.put({ id: "latin", name: "Latin", ...names, mode: "3 Channel", universe: 1, address: 30 });
      const def = parseQxf(latin);
      const legacy = modelKey(names.manufacturer, names.model);
      expect(legacy).not.to.equal(modelKey(def.manufacturer, def.model));
      plugin.venue.models.put({ id: legacy, ...names, overrides: { dependencies: { "mode:3 Channel": { signature: modeSignature({ def, mode: def.modes[0]! }), rules: [{ selector: 1, min: 0, max: 127, blocked: [0] }] } } } });
      const source: QxfEditSource = { kind: "library", id: "shared/latin.qxf", action: "edit" };
      const opened = await open(source);
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const reviewed = await plan(opened, { everyone: true }, source);
      expect(reviewed.corrections.map(({ carried }) => carried)).to.deep.equal([["dépendances du mode « 3 Channel »"]]);
      await run("library.edit", { source, draft: opened.draft, version: opened.version, token: reviewed.token, everyone: true });
      const after = parseQxf(Buffer.from(readFileSync(path.join(root, "fixtures", "latin.qxf"))).toString("latin1"));
      expect(plugin.venue.models.get(legacy)?.overrides.dependencies?.["mode:3 Channel"]?.signature).to.equal(modeSignature({ def: after, mode: after.modes[0]! }));
    });

    it("re-keys a wheel slot whose range moves and names what cannot be carried, behind its own agreement", async () => {
      plugin.venue.models.put(settings());
      const opened = await open();
      const wheel = channel(opened, "Wheel");
      wheel.capabilities[0]!.max = 31;
      wheel.capabilities[1]!.min = 32;
      const reviewed = await plan(opened);
      expect(reviewed.requiresCorrections).to.equal(true);
      expect(reviewed.corrections[0]?.carried).to.deep.equal(["case de roue 64 → 32"]);
      expect(reviewed.corrections[0]?.lost).to.have.length(2); // dependencies and no-fade ranges of a changed mode
      expect(reviewed.blockers.join("\n")).to.include("ne s’appliqueront plus");
      const accepted = await plan(opened, { everyone: true, confirmCorrections: true, confirmShared: true });
      expect(accepted.blockers).to.deep.equal([]);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: accepted.token, everyone: true, confirmCorrections: true, confirmShared: true });
      expect(plugin.venue.models.get(key)?.overrides.wheel?.slots).to.deep.equal({ 32: { off: true } });
    });
  });

  describe("wheel slots followed by their DMX range", () => {
    /** The wheel of the edited draft, then what the preview says about slot 64 and what is left after agreeing. */
    async function wheelEdit(ranges: { name: string; min: number; max: number; color: string }[]) {
      plugin.venue.models.put({ ...settings(), overrides: { wheel: { slots: { 64: { off: true } } } } });
      const opened = await open();
      const wheel = channel(opened, "Wheel");
      wheel.capabilities = ranges.map((range, index) => ({ id: wheel.capabilities[index]?.id ?? `new-cap-${index}`, ...range }));
      const options = { everyone: true, confirmCorrections: true, confirmShared: true };
      const reviewed = await plan(opened, options);
      expect(reviewed.blockers).to.deep.equal([]);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, ...options });
      return { corrections: reviewed.corrections, slots: plugin.venue.models.get(key)?.overrides.wheel?.slots };
    }

    it("drops a slot whose range is shared out after « Orange » is added before it", async () => {
      const { corrections, slots } = await wheelEdit([
        { name: "Red", min: 0, max: 31, color: "#ff0000" }, { name: "Orange", min: 32, max: 95, color: "#ff8000" }, { name: "Blue", min: 96, max: 255, color: "#0000ff" },
      ]);
      expect(corrections[0]?.lost).to.include("case de roue 64");
      expect(slots).to.deep.equal({});
    });

    it("drops a slot whose range is cut into a « Split » and another slot", async () => {
      const { corrections, slots } = await wheelEdit([
        { name: "Red", min: 0, max: 31, color: "#ff0000" }, { name: "Split", min: 32, max: 159, color: "#ff00ff" }, { name: "Blue", min: 160, max: 255, color: "#0000ff" },
      ]);
      expect(corrections[0]?.lost).to.include("case de roue 64");
      expect(slots).to.deep.equal({});
    });

    it("keeps the key of a range that still starts at the same value", async () => {
      const { corrections, slots } = await wheelEdit([{ name: "Red", min: 0, max: 63, color: "#ff0000" }, { name: "Blue", min: 64, max: 200, color: "#0000ff" }, { name: "Green", min: 201, max: 255, color: "#00ff00" }]);
      expect(corrections.flatMap(({ lost, carried }) => [...lost, ...carried]).filter((row) => row.includes("case"))).to.deep.equal([]);
      expect(slots).to.deep.equal({ 64: { off: true } });
    });
  });

  describe("corrections of renamed modes, aliases and unpatched models", () => {
    const orange = [{ name: "Red", min: 0, max: 31, color: "#ff0000" }, { name: "Orange", min: 32, max: 95, color: "#ff8000" }, { name: "Blue", min: 96, max: 255, color: "#0000ff" }];
    const slot = { wheel: { slots: { 64: { off: true } } } };
    const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { mode?: string; overrides?: { wheel?: { slots?: object } } };
    function withOrange(opened: Opened) {
      const wheel = channel(opened, "Wheel");
      wheel.capabilities = orange.map((range, index) => ({ id: wheel.capabilities[index]?.id ?? `new-cap-${index}`, ...range }));
    }
    async function venueWith(name: string, files: Record<string, unknown>): Promise<string> {
      const { venue } = await run<{ venue: string }>("show.create", { name, venue: "new", open: false });
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(path.dirname(venueFile(venue, file)), { recursive: true });
        writeFileSync(venueFile(venue, file), JSON.stringify(content));
      }
      return venue;
    }
    const confirmAll = { everyone: true, confirmCorrections: true, confirmShared: true, confirmLosses: true };

    it("writes a removed wheel key with the mode migration of the same fixture, and keeps a homonym of another venue apart", async () => {
      const modes = wash.replace("<Model>Review Wash</Model>", "<Model>Review Modes</Model>")
        .replace(" </Mode>\n", " </Mode>\n <Mode Name=\"Short\">\n  <Channel Number=\"0\">Dimmer</Channel>\n  <Channel Number=\"1\">Wheel</Channel>\n </Mode>\n");
      writeFileSync(path.join(root, "fixtures", "modes.qxf"), modes);
      plugin.venue.refreshDefinitions(true);
      plugin.venue.fixtures.put({ id: "twin", name: "Twin", manufacturer: "Synthetic", model: "Review Modes", mode: "3 Channel", universe: 1, address: 40, overrides: slot });
      const elsewhere = await venueWith("Twin elsewhere", {
        "fixtures/twin.json": { id: "twin", name: "Twin far", manufacturer: "Synthetic", model: "Review Modes", mode: "Short", universe: 1, address: 1, overrides: slot },
      });
      const source: QxfEditSource = { kind: "library", id: "shared/modes.qxf", action: "edit" };
      const opened = await open(source);
      opened.draft.modes.find(({ name }) => name === "3 Channel")!.name = "Three";
      withOrange(opened);
      const options = { ...confirmAll, modeMap: { "3 Channel": "Three" } };
      const reviewed = await plan(opened, options, source);
      expect(reviewed.blockers).to.deep.equal([]);
      await run("library.edit", { source, draft: opened.draft, version: opened.version, token: reviewed.token, ...options });
      expect(plugin.venue.fixtures.get("twin")).to.deep.include({ mode: "Three" });
      expect(plugin.venue.fixtures.get("twin")?.overrides?.wheel?.slots).to.deep.equal({});
      expect(json(venueFile(elsewhere, "fixtures/twin.json")).overrides?.wheel?.slots).to.deep.equal({});
    });

    it("leaves the record of an alias source alone where the alias leads to the edited model", async () => {
      const aliased = { manufacturer: "Synthetic", model: "Old Wash" };
      const oldKey = modelKey(aliased.manufacturer, aliased.model);
      const elsewhere = await venueWith("Aliased elsewhere", {
        [`aliases/${oldKey}.json`]: { id: oldKey, from: aliased, to: { manufacturer: "Synthetic", model: "Review Wash" }, modes: {} },
        "fixtures/far.json": { id: "far", name: "Far", ...aliased, mode: "3 Channel", universe: 1, address: 1 },
        [`models/${oldKey}.json`]: { id: oldKey, ...aliased, overrides: slot },
      });
      const opened = await open();
      withOrange(opened);
      const reviewed = await plan(opened, confirmAll);
      expect(reviewed.otherVenues.map(({ venue }) => venue)).to.deep.equal([elsewhere]);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, ...confirmAll });
      expect(json(venueFile(elsewhere, `models/${oldKey}.json`)).overrides?.wheel?.slots).to.deep.equal({ 64: { off: true } });
    });

    it("keeps a record changed since its version was saved when that version is restored", async () => {
      plugin.venue.models.put({ ...settings(), overrides: slot });
      const opened = await open();
      withOrange(opened);
      const saved = await run<Plan>("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: (await plan(opened, confirmAll)).token, ...confirmAll });
      plugin.venue.models.put({ ...settings(), overrides: { wheel: { slots: { 0: { off: true } } } } });
      const undo = { id: "shared/wash.qxf", previous: saved.previous, ...confirmAll };
      await run("library.edit.restore", { ...undo, token: (await run<Plan>("library.edit.restore", { ...undo, dryRun: true })).token });
      expect(plugin.venue.models.get(key)?.overrides.wheel?.slots).to.deep.equal({ 0: { off: true } });
    });

    it("previews the corrections a receipt restores and binds them to the token", async () => {
      // a rename re-signs the record without any report: the receipt holds the definition and that record only
      plugin.venue.models.put(settings());
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const saved = await run<Plan>("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: (await plan(opened, confirmAll)).token, ...confirmAll });
      const undo = { id: "shared/wash.qxf", previous: saved.previous, ...confirmAll };
      const preview = await run<Plan & { receipt?: { restored: string[] } }>("library.edit.restore", { ...undo, dryRun: true });
      const record = `venues/default/models/${key}.json`;
      expect(preview.receipt?.restored).to.deep.equal([record]);
      // the record changes on disk after the preview: the reviewed restoration no longer holds
      writeFileSync(path.join(root, record), JSON.stringify(json(path.join(root, record)), null, 4));
      const stale = await failure(run("library.edit.restore", { ...undo, token: preview.token }));
      expect(stale.detail).to.deep.equal({ stale: true });
    });

    it("keeps the corrections of a venue that took its own copy since the receipt", async () => {
      const elsewhere = await venueWith("Copied since", {
        "fixtures/far.json": { id: "far", name: "Far", manufacturer: "Synthetic", model: "Review Wash", mode: "3 Channel", universe: 1, address: 1, overrides: slot },
      });
      const opened = await open();
      withOrange(opened);
      const saved = await run<Plan>("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: (await plan(opened, confirmAll)).token, ...confirmAll });
      const far = venueFile(elsewhere, "fixtures/far.json");
      expect(json(far).overrides?.wheel?.slots).to.deep.equal({});
      // that venue now reads its own copy of the edited definition
      mkdirSync(venueFile(elsewhere, "fixture-definitions"), { recursive: true });
      writeFileSync(venueFile(elsewhere, "fixture-definitions/wash.qxf"), readFileSync(sharedFile()));
      const undo = { id: "shared/wash.qxf", previous: saved.previous, ...confirmAll };
      const preview = await run<Plan & { receipt?: { kept: string[] } }>("library.edit.restore", { ...undo, dryRun: true });
      expect(preview.receipt?.kept).to.deep.equal([`venues/${elsewhere}/fixtures/far.json`]);
      await run("library.edit.restore", { ...undo, token: preview.token });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
      expect(json(far).overrides?.wheel?.slots).to.deep.equal({});
    });

    it("brings a dropped wheel key back when its version is restored", async () => {
      plugin.venue.models.put({ ...settings(), overrides: slot });
      const opened = await open();
      withOrange(opened);
      const reviewed = await plan(opened, confirmAll);
      const saved = await run<Plan>("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, ...confirmAll });
      expect(plugin.venue.models.get(key)?.overrides.wheel?.slots).to.deep.equal({});
      const undo = { id: "shared/wash.qxf", previous: saved.previous, ...confirmAll };
      const restore = await run<Plan>("library.edit.restore", { ...undo, dryRun: true });
      expect(restore.blockers).to.deep.equal([]);
      await run("library.edit.restore", { ...undo, token: restore.token });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
      expect(plugin.venue.models.get(key)?.overrides.wheel?.slots).to.deep.equal({ 64: { off: true } });
      expect(json(venueFile("default", `models/${key}.json`)).overrides?.wheel?.slots).to.deep.equal({ 64: { off: true } });
    });

    it("leaves a venue without fixtures alone where an alias sends the model elsewhere", async () => {
      const elsewhere = await venueWith("Aliased away", {
        [`aliases/${key}.json`]: { id: key, from: { manufacturer: "Synthetic", model: "Review Wash" }, to: { manufacturer: "Synthetic", model: "Other Wash" }, modes: {} },
        [`models/${key}.json`]: { id: key, manufacturer: "Synthetic", model: "Review Wash", overrides: slot },
      });
      const opened = await open();
      withOrange(opened);
      const reviewed = await plan(opened, confirmAll);
      expect(reviewed.otherVenues.map(({ venue }) => venue)).not.to.include(elsewhere);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, ...confirmAll });
      expect(json(venueFile(elsewhere, `models/${key}.json`)).overrides?.wheel?.slots).to.deep.equal({ 64: { off: true } });
    });

    it("carries the model record of a venue where no fixture is patched with the file", async () => {
      const elsewhere = await venueWith("Unpatched elsewhere", { [`models/${key}.json`]: { id: key, manufacturer: "Synthetic", model: "Review Wash", overrides: slot } });
      const opened = await open();
      withOrange(opened);
      const reviewed = await plan(opened, confirmAll);
      expect(reviewed.corrections.find(({ venue }) => venue === elsewhere)?.lost).to.deep.equal(["case de roue 64"]);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, ...confirmAll });
      expect(json(venueFile(elsewhere, `models/${key}.json`)).overrides?.wheel?.slots).to.deep.equal({});
    });
  });

  describe("per-fixture colour choices of looks", () => {
    it("keeps « Éteint » and « Laisser aux autres » on their fixture ids through a mode rename and a function rename", async () => {
      plugin.venue.fixtures.put({ id: "other", name: "Other", manufacturer: "Synthetic", model: "Review Wash", mode: "3 Channel", universe: 1, address: 60 });
      const fixtureColour = { wash: "off" as const, other: "others" as const };
      plugin.runtime.looks.put({ id: "partial", name: "Partial", canvas: "both", technique: { kind: "aucune" },
        channels: { targets: [{ fixture: "wash", offset: 0 }], steps: [[200]] }, fixtureColour });
      const opened = await open();
      const mode = opened.draft.modes[0]!;
      mode.name = "Three";
      mode.channels.reverse();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const options = { everyone: true, confirmShared: true, confirmLosses: true, confirmCorrections: true, modeMap: { "3 Channel": "Three" } };
      const reviewed = await plan(opened, options);
      expect(reviewed.blockers).to.deep.equal([]);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, ...options });
      const look = plugin.runtime.looks.get("partial")!;
      expect(plugin.venue.fixtures.get("wash")?.mode).to.equal("Three");
      // the dimmer moved from the first slot to the last: the look was rewritten, its colour choices kept
      expect(look.channels?.targets).to.deep.equal([{ fixture: "wash", offset: 2 }]);
      expect(look.fixtureColour).to.deep.equal(fixtureColour);
      const stored = JSON.parse(readFileSync(path.join(root, "shows", "default", "looks", "partial.json"), "utf8")) as { fixtureColour?: object };
      expect(stored.fixtureColour).to.deep.equal(fixtureColour);
    });
  });

  describe("only labels skip the review", () => {
    it("sends a preset change through the preview, which names the fixtures, with confirmShared for a private file shared between shows", async () => {
      secondShow();
      const opened = await open();
      channel(opened, "Dimmer").preset = "IntensityRed";
      const reviewed = await plan(opened, { everyone: true });
      expect(reviewed.migration.fixtures.map((row) => row.id)).to.deep.equal(["wash"]);
      expect(reviewed.migration.requiresShared).to.equal(true);
      const { id } = await run<{ id: string }>("library.duplicate", { id: "shared/wash.qxf", sameName: true });
      const own: QxfEditSource = { kind: "library", id, action: "edit" };
      const copy = await open(own);
      channel(copy, "Gobo").capabilities[1]!.max = 250;
      const range = await plan(copy, {}, own);
      expect(range.migration.requiresShared).to.equal(true);
      expect(range.blockers.join("\n")).to.include("shows qui le partagent");
    });

    it("reviews a rename that changes what the engine reads: an open shutter, a slot without filter", async () => {
      const shutter = `<?xml version="1.0" encoding="UTF-8"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Manufacturer>Synthetic</Manufacturer>
 <Model>Review Shutter</Model>
 <Type>Moving Head</Type>
 <Channel Name="Shutter"><Group Byte="0">Shutter</Group><Capability Min="0" Max="31">Open</Capability><Capability Min="32" Max="255">Strobe</Capability></Channel>
 <Channel Name="Wheel"><Group Byte="0">Colour</Group><Capability Min="0" Max="63">Clear</Capability><Capability Min="64" Max="255" Color="#0000ff">Blue</Capability></Channel>
 <Mode Name="2 Channel"><Channel Number="0">Shutter</Channel><Channel Number="1">Wheel</Channel></Mode>
</FixtureDefinition>
`;
      writeFileSync(path.join(root, "fixtures", "shutter.qxf"), shutter);
      plugin.venue.refreshDefinitions(true);
      plugin.venue.fixtures.put({ id: "shutter", name: "Shutter", manufacturer: "Synthetic", model: "Review Shutter", mode: "2 Channel", universe: 1, address: 20 });
      const source: QxfEditSource = { kind: "library", id: "shared/shutter.qxf", action: "edit" };
      for (const [name, from, to] of [["Shutter", "Open", "Ouverture"], ["Wheel", "Clear", "Vide"]] as const) {
        const opened = await open(source);
        const range = channel(opened, name).capabilities.find((cap) => cap.name === from)!;
        range.name = to;
        const reviewed = await plan(opened, { everyone: true }, source);
        expect(reviewed.migration.fixtures.map((row) => row.id), `${from} → ${to}`).to.deep.equal(["shutter"]);
      }
      const plain = await open(source);
      channel(plain, "Shutter").capabilities.find((cap) => cap.name === "Strobe")!.name = "Strobe rapide";
      expect((await plan(plain, { everyone: true }, source)).migration.fixtures).to.deep.equal([]);
    });

    it("names the modes a type change touches in another venue without blocking it", async () => {
      await otherVenue();
      const opened = await open();
      opened.draft.type = "Scanner";
      const reviewed = await plan(opened, { everyone: true });
      expect(reviewed.otherVenues[0]?.touched).to.deep.equal(["3 Channel"]);
      expect(reviewed.blockers).to.deep.equal([]);
    });

    it("reads the values held at rest again after a rename", async () => {
      const calls: number[] = [];
      const original = plugin.runtime.prepareDefinitionPlayback.bind(plugin.runtime);
      plugin.runtime.prepareDefinitionPlayback = (remaps, inverse, ...rest) => {
        calls.push(remaps.size);
        return original(remaps, inverse, ...rest);
      };
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      await save(opened, { everyone: true });
      expect(calls).to.deep.equal([0]);
    });
  });

  describe("other venues", () => {
    it("blocks an identity change and a mode renamed or removed while another venue uses it", async () => {
      await otherVenue();
      const renamed = await open();
      renamed.draft.model = "Review Wash 2";
      expect((await plan(renamed, { everyone: true })).blockers.join("\n")).to.include("« Elsewhere » utilise ce modèle");
      const mode = await open();
      mode.draft.modes[0]!.name = "Three";
      expect((await plan(mode, { everyone: true, modeMap: { "3 Channel": "Three" }, confirmShared: true })).blockers.join("\n")).to.include("« 3 Channel »").and.include("copie pour ce lieu");
    });

    it("blocks when the patch of another venue cannot be read", async () => {
      const elsewhere = await otherVenue();
      writeFileSync(venueFile(elsewhere.venue, "fixtures/broken.json"), "{");
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      expect((await plan(opened, { everyone: true })).blockers.join("\n")).to.include(`Impossible de vérifier le patch du lieu « ${elsewhere.venue} »`);
    });
  });

  describe("« Copie pour ce lieu »", () => {
    it("writes nothing before the confirmation, then creates the copy with the draft", async () => {
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const reviewed = await plan(opened, { copy: true });
      expect(reviewed).to.include({ folder: "venue", id: "venue/wash.qxf", copy: true });
      expect(ownFiles()).to.deep.equal([]);
      await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, copy: true });
      expect(readFileSync(path.join(ownDir(), "wash.qxf"), "utf8")).to.include("Stars");
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
      expect(plugin.venue.definitionFileFor("Synthetic", "Review Wash")?.path).to.equal(path.join(ownDir(), "wash.qxf"));
    });

    it("creates the copy with its final bytes in one journal, rolled back when the publication fails", async () => {
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const reviewed = await plan(opened, { copy: true });
      const original = plugin.venue.prepareDefinitionRefresh.bind(plugin.venue);
      plugin.venue.prepareDefinitionRefresh = (force, required) => {
        if (required) throw new Error("injected");
        return original(force, required);
      };
      const failed = await failure(run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: reviewed.token, copy: true }));
      plugin.venue.prepareDefinitionRefresh = original;
      expect(failed.message).to.include("injected");
      expect(ownFiles()).to.deep.equal([]);
      const saved = await run<Plan>("library.edit", { source: shared, draft: opened.draft, version: opened.version, token: (await plan(opened, { copy: true })).token, copy: true });
      expect(saved.previous).to.equal(undefined);
      const receipt = readMigrationHistory(root, saved.created!, "venues/default/fixture-definitions/wash.qxf");
      expect(receipt?.files.get("venues/default/fixtures/wash.json")).to.equal(undefined);
      expect(receipt?.files.get("venues/default/fixture-definitions/wash.qxf")?.before).to.equal(null);
      expect(readFileSync(path.join(ownDir(), "wash.qxf"), "utf8")).to.include("Stars");
      // the creation is no version to restore: neither listed nor accepted
      expect((await open({ kind: "library", id: "venue/wash.qxf", action: "edit" })).versions).to.deep.equal([]);
      const refused = await failure(run("library.edit.restore", { id: "venue/wash.qxf", previous: saved.created, dryRun: true }));
      expect(refused.message).to.include("Version inconnue");
    });

    it("recovers an interrupted copy as no copy at all", async () => {
      const file = "venues/default/fixture-definitions/wash.qxf";
      mkdirSync(ownDir(), { recursive: true });
      const files = [{ file, before: null, after: Buffer.from(wash.replace("Dots", "Stars")), mode: 0o644 }];
      prepareMigrationJournal(root, files, "definition");
      writeFileSync(path.join(root, file), files[0]!.after);
      recoverDefinitionMigrationOnStartup(root);
      expect(ownFiles()).to.deep.equal([]);
      expect(() => prepareMigrationJournal(root, [{ file: "fixtures/wash.qxf", before: null, after: files[0]!.after, mode: 0o644 }], "definition", new Date(), "default")).to.throw("absent");
    });

    it("takes up an identical copy left behind", async () => {
      mkdirSync(ownDir(), { recursive: true });
      writeFileSync(path.join(ownDir(), "wash.qxf"), wash);
      const again = await open();
      channel(again, "Gobo").capabilities[1]!.name = "Stars";
      const retaken = await plan(again, { copy: true });
      expect(retaken.blockers).to.deep.equal([]);
    });
  });

  describe("common history", () => {
    it("keeps a shared file's versions in the common history, apart from a private copy, without the trash", async () => {
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const saved = await save(opened, { everyone: true });
      expect(existsSync(path.join(root, "backups", "shared-definitions", saved.previous!, "fixture-definitions", "wash.qxf"))).to.equal(true);
      expect(existsSync(path.join(root, "backups", "deleted-definitions"))).to.equal(false);
      const { id } = await run<{ id: string }>("library.duplicate", { id: "shared/wash.qxf", sameName: true });
      expect((await open({ kind: "library", id, action: "edit" })).versions).to.deep.equal([]);
      expect((await open()).versions.map(({ stamp }) => stamp)).to.deep.equal([saved.previous]);
    });

    it("restores a version another venue saved, and refuses another venue's channel receipt while it still uses that mode", async () => {
      const elsewhere = await otherVenue();
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const labelled = await save(opened, { everyone: true });
      await run("show.open", { id: elsewhere.show });
      const undo = { id: "shared/wash.qxf", previous: labelled.previous, everyone: true };
      const reviewed = await run<Plan>("library.edit.restore", { ...undo, dryRun: true });
      expect(reviewed.blockers).to.deep.equal([]);
      await run("library.edit.restore", { ...undo, token: reviewed.token });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);

      // A channel change made where the other venue does not use the mode yet: its receipt names the venue that made it.
      await run("show.open", { id: "default" });
      const far = readFileSync(venueFile(elsewhere.venue, "fixtures/far.json"));
      rmSync(venueFile(elsewhere.venue, "fixtures/far.json"));
      const moved = await open();
      moved.draft.modes[0]!.channels.reverse();
      const migrated = await save(moved, { everyone: true });
      expect(readMigrationHistory(root, migrated.previous!, "fixtures/wash.qxf")?.venue).to.equal("default");
      writeFileSync(venueFile(elsewhere.venue, "fixtures/far.json"), far);
      await run("show.open", { id: elsewhere.show });
      const crossed = await run<Plan>("library.edit.restore", { id: "shared/wash.qxf", previous: migrated.previous, everyone: true, confirmShared: true, dryRun: true });
      expect(crossed).not.to.have.property("receipt");
      expect(crossed.migration.fixtures.map(({ id }) => id)).to.deep.equal(["far"]);
      expect(crossed.blockers.join("\n")).to.include("le lieu de « Show » utilise « 3 Channel »");
    });

    it("refuses hostile history paths", async () => {
      expect(readMigrationHistory(root, "../../etc", "fixtures/wash.qxf")).to.equal(undefined);
      expect(() => readMigrationHistory(root, "2026-01-01T00-00-00-000Z-00000000-0000-4000-8000-000000000000-migration", "fixtures/../wash.qxf")).to.throw();
      const restore = await failure(run("library.edit.restore", { id: "shared/wash.qxf", previous: "../../../venues", everyone: true, dryRun: true }));
      expect(restore.message).to.include("Version inconnue");
    });

    it("never swaps a shared file in use from the trash, even with force", async () => {
      const original = readFileSync(sharedFile());
      const kept = moveToTrash(root, sharedFile(), { folder: "shared", manufacturer: "Synthetic", model: "Review Wash", reason: "replaced" }, Date.UTC(2026, 0, 1));
      writeFileSync(sharedFile(), original); // an old copy in the trash, the file still in service
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      await save(opened, { everyone: true });
      for (const as of ["auto", "replace"]) {
        const refused = await failure(run("library.restore", { id: kept, as, force: true }));
        expect(refused.message).to.include("historique");
      }
      expect(readdirSync(path.join(root, "fixtures"))).to.deep.equal(["wash.qxf"]);
    });

    it("refuses a common history reached through a symbolic link", async () => {
      const elsewhere = path.join(root, "..", path.basename(root) + "-elsewhere");
      mkdirSync(elsewhere, { recursive: true });
      mkdirSync(path.join(root, "backups"), { recursive: true });
      symlinkSync(elsewhere, path.join(root, "backups", "shared-definitions"));
      try {
        const opened = await open();
        channel(opened, "Gobo").capabilities[1]!.name = "Stars";
        const { token } = await plan(opened, { everyone: true });
        const refused = await failure(run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token, everyone: true }));
        expect(refused.message).to.include("Dossier refusé");
        expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
        expect(readdirSync(elsewhere)).to.deep.equal([]);
        expect((await open()).versions).to.deep.equal([]);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("refuses a venue history reached through a symbolic link, to write or to read", async () => {
      const { id } = await run<{ id: string }>("library.duplicate", { id: "shared/wash.qxf", sameName: true });
      const own: QxfEditSource = { kind: "library", id, action: "edit" };
      const first = await open(own);
      channel(first, "Gobo").capabilities[1]!.name = "Stars";
      const saved = await save(first, {}, own);
      const history = path.join(root, "backups", "venues", "default");
      const elsewhere = path.join(root, "..", path.basename(root) + "-venue-history");
      rmSync(elsewhere, { recursive: true, force: true });
      cpSync(history, elsewhere, { recursive: true });
      rmSync(history, { recursive: true, force: true });
      symlinkSync(elsewhere, history);
      try {
        expect((await open(own)).versions).to.deep.equal([]);
        const restore = await failure(run("library.edit.restore", { id, previous: saved.previous, dryRun: true }));
        expect(restore.message).to.include("Version inconnue");
        const next = await open(own);
        channel(next, "Gobo").capabilities[1]!.name = "Rings";
        const { token } = await plan(next, {}, own);
        const refused = await failure(run("library.edit", { source: own, draft: next.draft, version: next.version, token }));
        expect(refused.message).to.include("Dossier refusé");
        expect(readFileSync(path.join(ownDir(), "wash.qxf"), "utf8")).to.include("Stars");
      } finally {
        rmSync(history, { force: true });
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("leaves the file and its history untouched when the write fails", async () => {
      const opened = await open();
      channel(opened, "Gobo").capabilities[1]!.name = "Stars";
      const { token } = await plan(opened, { everyone: true });
      chmodSync(path.join(root, "fixtures"), 0o555);
      await failure(run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token, everyone: true }));
      chmodSync(path.join(root, "fixtures"), 0o755);
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
      expect((await open()).versions).to.deep.equal([]);
    });
  });
});
