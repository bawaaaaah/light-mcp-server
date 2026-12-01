import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { prepareMigrationJournal, readMigrationHistory, recoverDefinitionMigrationOnStartup } from "../../../src/plugins/light/data/definition-migration-journal.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import type { QxfEditSource, OtherVenueUse } from "../../../src/plugins/light/commands/library-edit-commands.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { listTrash } from "../../../src/plugins/light/venue/library.js";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-edit.js";

// A synthetic definition: no real manufacturer or model.
const spot = `<?xml version="1.0" encoding="UTF-8"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Manufacturer>Synthetic</Manufacturer>
 <Model>Probe Spot</Model>
 <Type>Moving Head</Type>
 <Channel Name="Dimmer" Preset="IntensityDimmer"/>
 <Channel Name="Gobo">
  <Group Byte="0">Gobo</Group>
  <Capability Min="0" Max="127">Open</Capability>
  <Capability Min="128" Max="255">Dots</Capability>
 </Channel>
 <Mode Name="2 Channel">
  <Channel Number="0">Dimmer</Channel>
  <Channel Number="1">Gobo</Channel>
 </Mode>
</FixtureDefinition>
`;

type Opened = { draft: QxfDraft; version: string; folder?: string; versions: { stamp: string; migration?: boolean }[] };
type Plan = {
  id: string; file: string; folder: string; token: string; previous?: string; blockers: string[]; requiresEveryone: boolean;
  otherVenues: OtherVenueUse[]; sharedShows: { id: string }[];
  migration: { fixtures: { id: string }[]; requiresShared: boolean };
};

describe("shared definitions edited in place", () => {
  let root: string;
  let plugin: LightPlugin;
  const sharedFile = () => path.join(root, "fixtures", "probe.qxf");
  const ownDir = () => path.join(root, "venues", "default", "fixture-definitions");
  const shared: QxfEditSource = { kind: "library", id: "shared/probe.qxf", action: "edit" };
  const run = <T>(name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext()) as Promise<T>;
  const open = (source: QxfEditSource) => run<Opened>("library.edit.open", { source });
  const plan = (source: QxfEditSource, opened: Opened, options: Record<string, unknown> = {}) =>
    run<Plan>("library.edit", { source, draft: opened.draft, version: opened.version, dryRun: true, ...options });
  async function save(source: QxfEditSource, opened: Opened, options: Record<string, unknown> = {}) {
    const { token, blockers } = await plan(source, opened, options);
    expect(blockers).to.deep.equal([]);
    return run<Plan>("library.edit", { source, draft: opened.draft, version: opened.version, token, ...options });
  }
  const capabilities = () => [...plugin.venue.definitionFor("Synthetic", "Probe Spot")!.channels.get("Gobo")!.capabilities ?? []].map((c) => c.name);
  const reverseMode = (opened: Opened) => { opened.draft.modes[0]!.channels.reverse(); };

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "light-shared-definition-"));
    mkdirSync(path.join(root, "fixtures"), { recursive: true });
    writeFileSync(sharedFile(), spot);
    let config: unknown = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null,
      config: { get: () => config, set: async (c) => { config = c; } }, now: () => Date.UTC(2026, 0, 1) });
    plugin.venue.fixtures.put({ id: "spot", name: "Spot", manufacturer: "Synthetic", model: "Probe Spot", mode: "2 Channel", universe: 1, address: 1 });
    plugin.runtime.faders.put({ id: "gobo", name: "Gobo", channels: [{ fixture: "spot", offset: 1 }] });
  });
  afterEach(() => rmSync(root, { force: true, recursive: true }));

  /** A second show on the open venue. */
  function secondShow(): void {
    mkdirSync(path.join(root, "shows", "second"), { recursive: true });
    writeFileSync(path.join(root, "shows", "second", "show.json"), JSON.stringify({ name: "Second", venue: "default" }));
  }

  /** Another venue whose own show patches the shared model in the same mode. */
  async function otherVenue(): Promise<{ show: string; venue: string }> {
    const { id, venue } = await run<{ id: string; venue: string }>("show.create", { name: "Elsewhere", venue: "new", open: false });
    const fixtures = path.join(root, "venues", venue, "fixtures");
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(path.join(fixtures, "far.json"), JSON.stringify({ id: "far", name: "Far", manufacturer: "Synthetic", model: "Probe Spot", mode: "2 Channel", universe: 1, address: 1 }));
    return { show: id, venue };
  }

  it("opens a shared definition for reading without writing any file", async () => {
    const opened = await open(shared);
    expect(opened.folder).to.equal("shared");
    expect(opened.draft.model).to.equal("Probe Spot");
    expect(existsSync(ownDir()) ? readdirSync(ownDir()) : []).to.deep.equal([]);
    expect(readFileSync(sharedFile(), "utf8")).to.equal(spot);
  });

  it("edits a shared definition used by two venues in place, names them, and both see the change", async () => {
    const elsewhere = await otherVenue();
    const opened = await open(shared);
    opened.draft.channels[1]!.capabilities[1]!.name = "Stars";
    const unchosen = await plan(shared, opened);
    expect(unchosen.requiresEveryone).to.equal(true);
    expect(unchosen.blockers.join("\n")).to.include("Modifier pour tous");
    const reviewed = await plan(shared, opened, { everyone: true });
    expect(reviewed.otherVenues.map(({ venue, fixtures, shows }) => ({ venue, fixtures, shows: shows.map(({ id }) => id) })))
      .to.deep.equal([{ venue: elsewhere.venue, fixtures: ["Far"], shows: [elsewhere.show] }]);
    const { token } = unchosen;
    const refused = await run("library.edit", { source: shared, draft: opened.draft, version: opened.version, token, everyone: true })
      .then(() => undefined, (error: CommandError) => error);
    expect(refused?.detail).to.deep.equal({ stale: true });
    const saved = await save(shared, opened, { everyone: true });
    expect(saved).to.include({ id: "shared/probe.qxf", folder: "shared" });
    expect(readFileSync(sharedFile(), "utf8")).to.include("Stars").and.not.include("Dots");
    expect(existsSync(ownDir()) ? readdirSync(ownDir()) : []).to.deep.equal([]);
    expect(capabilities()).to.deep.equal(["Open", "Stars"]);
    expect(listTrash(root).map(({ folder, reason }) => ({ folder, reason }))).to.deep.equal([{ folder: "shared", reason: "replaced" }]);
    expect((await open(shared)).versions.map(({ stamp }) => stamp)).to.deep.equal([saved.previous]);
    await run("show.open", { id: elsewhere.show });
    expect(plugin.venue.fixtures.get("far")?.model).to.equal("Probe Spot");
    expect(capabilities()).to.deep.equal(["Open", "Stars"]);
  });

  it("renames a capability of a used mode without any DMX report", async () => {
    secondShow();
    const opened = await open(shared);
    opened.draft.channels[1]!.capabilities[1]!.name = "Stars";
    const reviewed = await plan(shared, opened, { everyone: true });
    expect(reviewed.migration).to.include({ requiresShared: false });
    expect(reviewed.migration.fixtures).to.deep.equal([]);
    expect(reviewed.blockers).to.deep.equal([]);
    const saved = await save(shared, opened, { everyone: true });
    expect((await open(shared)).versions).to.deep.equal([{ stamp: saved.previous, at: "2026-01-01T00:00:00.000Z" }]);
    expect(plugin.runtime.faders.get("gobo")?.channels).to.deep.equal([{ fixture: "spot", offset: 1 }]);
    expect(capabilities()).to.deep.equal(["Open", "Stars"]);

    // « Annuler l’enregistrement »: the plain history of the shared file, in place for everyone again
    const undo = { id: "shared/probe.qxf", previous: saved.previous };
    expect((await run<Plan>("library.edit.restore", { ...undo, dryRun: true })).blockers.join("\n")).to.include("Modifier pour tous");
    const reviewedUndo = await run<Plan>("library.edit.restore", { ...undo, everyone: true, dryRun: true });
    expect(reviewedUndo.blockers).to.deep.equal([]);
    await run("library.edit.restore", { ...undo, everyone: true, token: reviewedUndo.token });
    expect(readFileSync(sharedFile(), "utf8")).to.equal(spot);
    expect(capabilities()).to.deep.equal(["Open", "Dots"]);
  });

  it("refuses a head change in a mode another venue uses", async () => {
    await otherVenue();
    const opened = await open(shared);
    const mode = opened.draft.modes[0]!;
    mode.heads = [{ id: "new-head-1", channels: [mode.channels[0]!.id] }];
    const blocked = await plan(shared, opened, { everyone: true, confirmShared: true, confirmLosses: true, force: true });
    expect(blocked.blockers.join("\n")).to.include("« 2 Channel »").and.include("« Elsewhere »");
  });

  it("recovers an interrupted report of a shared definition at startup", async () => {
    const fader = path.join(root, "shows", "default", "faders", "gobo.json");
    const before = { qxf: readFileSync(sharedFile()), fader: readFileSync(fader) };
    const files = [
      { file: "fixtures/probe.qxf", before: before.qxf, after: Buffer.from(spot.replace("Dots", "Stars")) },
      { file: "shows/default/faders/gobo.json", before: before.fader, after: Buffer.from(before.fader.toString("utf8").replace("\"offset\": 1", "\"offset\": 0")) },
    ];
    expect(() => prepareMigrationJournal(root, files)).to.throw("member set");
    expect(() => prepareMigrationJournal(root, files, "definition", new Date(), "missing")).to.throw("show changed venue");
    prepareMigrationJournal(root, files, "definition", new Date(), "default");
    for (const { file, after } of files) writeFileSync(path.join(root, file), after);
    recoverDefinitionMigrationOnStartup(root);
    expect(files.map(({ file }) => readFileSync(path.join(root, file)))).to.deep.equal([before.qxf, before.fader]);
  });

  it("requires the DMX report when a used mode changes channels, and refuses it while another venue uses that mode", async () => {
    secondShow();
    const opened = await open(shared);
    reverseMode(opened);
    const reviewed = await plan(shared, opened, { everyone: true });
    expect(reviewed.migration.fixtures.map(({ id }) => id)).to.deep.equal(["spot"]);
    expect(reviewed.migration.requiresShared).to.equal(true);
    expect(reviewed.blockers.join("\n")).to.include("shows qui le partagent");
    const saved = await save(shared, opened, { everyone: true, confirmShared: true });
    expect(plugin.runtime.faders.get("gobo")?.channels).to.deep.equal([{ fixture: "spot", offset: 0 }]);
    const receipt = readMigrationHistory(root, saved.previous!, "fixtures/probe.qxf", "default");
    expect(receipt?.files.get("fixtures/probe.qxf")?.before?.toString("utf8")).to.equal(spot);
    expect((await open(shared)).versions.find(({ stamp }) => stamp === saved.previous)?.migration).to.equal(true);
    const restore = { id: "shared/probe.qxf", previous: saved.previous, everyone: true, confirmShared: true };
    const undo = await run<Plan>("library.edit.restore", { ...restore, dryRun: true });
    expect(undo.blockers).to.deep.equal([]);
    await run("library.edit.restore", { ...restore, token: undo.token });
    expect(readFileSync(sharedFile(), "utf8")).to.equal(spot);
    expect(plugin.runtime.faders.get("gobo")?.channels).to.deep.equal([{ fixture: "spot", offset: 1 }]);

    await otherVenue();
    const again = await open(shared);
    reverseMode(again);
    const blocked = await plan(shared, again, { everyone: true, confirmShared: true });
    expect(blocked.blockers.join("\n")).to.include("2 Channel").and.include("copie pour ce lieu").and.include("« Elsewhere »");
    expect(readFileSync(sharedFile(), "utf8")).to.equal(spot);
  });

  it("still copies a shared definition for this venue only", async () => {
    const elsewhere = await otherVenue();
    const { id } = await run<{ id: string }>("library.duplicate", { id: "shared/probe.qxf", sameName: true, requireEffective: true });
    expect(id).to.equal("venue/probe.qxf");
    const own: QxfEditSource = { kind: "library", id, action: "edit" };
    const opened = await open(own);
    expect(opened.folder).to.equal("venue");
    reverseMode(opened);
    const reviewed = await plan(own, opened);
    expect(reviewed).to.include({ requiresEveryone: false, folder: "venue" });
    expect(reviewed.otherVenues).to.deep.equal([]);
    await save(own, opened);
    expect(readFileSync(sharedFile(), "utf8")).to.equal(spot);
    expect(readFileSync(path.join(ownDir(), "probe.qxf"), "utf8")).not.to.equal(spot);
    expect(plugin.runtime.faders.get("gobo")?.channels).to.deep.equal([{ fixture: "spot", offset: 0 }]);
    await run("show.open", { id: elsewhere.show });
    expect(plugin.venue.definitionFor("Synthetic", "Probe Spot")!.modes[0]!.channels).to.deep.equal(["Dimmer", "Gobo"]);
  });
});
