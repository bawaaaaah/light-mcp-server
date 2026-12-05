import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { readMigrationHistory } from "../../../src/plugins/light/data/definition-migration-journal.js";
import { systemContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import type { CorrectionReview, OtherVenueUse } from "../../../src/plugins/light/commands/library-edit-commands.js";
import { addDefinition } from "../../../src/plugins/light/commands/library-commands.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { writeWhole } from "../../../src/plugins/light/venue/library.js";
import { modeSignature } from "../../../src/plugins/light/venue/mode-dependencies.js";
import { modelKey, type ModelOverrides } from "../../../src/plugins/light/venue/overrides.js";
import { parseQxf } from "../../../src/plugins/light/venue/qxf-import.js";

// Synthetic definitions only: no real manufacturer or model.
const wash = `<?xml version="1.0" encoding="UTF-8"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
 <Manufacturer>Synthetic</Manufacturer>
 <Model>Import Wash</Model>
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
/** The same model with a function renamed: a label change, carried over without a DMX report. */
const renamed = wash.replace(">Dots<", ">Stars<");
const key = modelKey("Synthetic", "Import Wash");
const signature = modeSignature({ def: parseQxf(wash), mode: parseQxf(wash).modes[0]! });
const settings = (): ModelOverrides => ({
  id: key, manufacturer: "Synthetic", model: "Import Wash",
  overrides: { dependencies: { "mode:2 Channel": { signature, rules: [{ selector: 1, min: 0, max: 127, blocked: [0] }] } } },
});

type Replaced = {
  file: string; folder: string; replaced?: true; inUse: boolean; token: string; blockers: string[]; previous?: string; created?: string;
  requiresEveryone: boolean; usedBy: { id: string; name: string }[]; otherVenues: OtherVenueUse[]; corrections: CorrectionReview[];
};

describe("« Remplacer » at import goes through the definition editor (decision of 2026-12-02)", () => {
  let root: string;
  let plugin: LightPlugin;
  const sharedFile = () => path.join(root, "fixtures", "wash.qxf");
  const ownDir = () => path.join(root, "venues", "default", "fixture-definitions");
  const run = <T>(name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext()) as Promise<T>;
  const failure = (work: Promise<unknown>) => work.then(() => expect.fail("command must fail"), (e: CommandError) => e);
  const replace = (xml: string, options: Record<string, unknown> = {}) => run<Replaced>("fixture.definition.add", { name: "wash.qxf", xml, replace: true, ...options });
  const venueFile = (venue: string, file: string) => path.join(root, "venues", venue, file);
  const versions = async () => (await run<{ versions: { stamp: string }[] }>("library.edit.open", { source: { kind: "library", id: "shared/wash.qxf", action: "edit" } })).versions.map((v) => v.stamp);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-import-replace-"));
    mkdirSync(path.join(root, "fixtures"), { recursive: true });
    writeFileSync(sharedFile(), wash);
    let config: unknown = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null,
      config: { get: () => config, set: async (c) => { config = c; } }, now: () => Date.UTC(2026, 0, 1) });
  });
  afterEach(() => rmSync(root, { force: true, recursive: true }));

  async function otherVenue(): Promise<string> {
    const { venue } = await run<{ venue: string }>("show.create", { name: "Elsewhere", venue: "new", open: false });
    mkdirSync(venueFile(venue, "fixtures"), { recursive: true });
    writeFileSync(venueFile(venue, "fixtures/far.json"), JSON.stringify({ id: "far", name: "Far", manufacturer: "Synthetic", model: "Import Wash", mode: "2 Channel", universe: 1, address: 1 }));
    mkdirSync(venueFile(venue, "models"), { recursive: true });
    writeFileSync(venueFile(venue, `models/${key}.json`), JSON.stringify(settings()));
    return venue;
  }

  it("replaces a definition nobody uses at once and keeps the replaced bytes as a version of its history", async () => {
    const done = await replace(renamed);
    expect(done).to.deep.include({ file: "wash.qxf", folder: "shared", replaced: true, inUse: false, blockers: [] });
    expect(readFileSync(sharedFile(), "utf8")).to.equal(renamed);
    expect(await run("library.trash", {})).to.deep.equal([]); // the common history, not the trash (decision of 2026-12-01)
    expect(await versions()).to.deep.equal([done.previous]);
    const back = await run<{ token: string }>("library.edit.restore", { id: "shared/wash.qxf", previous: done.previous, everyone: true, dryRun: true });
    await run("library.edit.restore", { id: "shared/wash.qxf", previous: done.previous, everyone: true, token: back.token });
    expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
  });

  it("previews a definition in use, names its venues and settings, and writes it for everyone only with the token", async () => {
    plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Synthetic", model: "Import Wash", mode: "2 Channel", universe: 1, address: 1 });
    plugin.venue.models.put(settings());
    const elsewhere = await otherVenue();
    // without a choice: the preview asks for one and writes nothing
    const unchosen = await replace(renamed, { dryRun: true });
    expect(unchosen).to.deep.include({ inUse: true, requiresEveryone: true });
    expect(unchosen.blockers.join("\n")).to.include("Modifier pour tous");
    expect(await failure(replace(renamed))).to.have.property("message").that.includes("Modifier pour tous");
    const plan = await replace(renamed, { everyone: true, dryRun: true });
    expect(plan.blockers).to.deep.equal([]);
    expect(plan.usedBy.map((f) => f.id)).to.deep.equal(["wash"]);
    expect(plan.otherVenues.map((v) => ({ venue: v.venue, fixtures: v.fixtures }))).to.deep.equal([{ venue: elsewhere, fixtures: ["Far"] }]);
    expect(plan.corrections.map(({ venue, carried }) => ({ venue, carried: carried.length }))).to.deep.equal([{ venue: "default", carried: 1 }, { venue: elsewhere, carried: 1 }]);
    expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    // the confirmation is bound to the reviewed plan
    const unbound = await failure(replace(renamed, { everyone: true }));
    expect(unbound.detail).to.deep.include({ previewRequired: true, inUse: true, token: plan.token }); // a one-shot call gets the plan back
    expect((await failure(replace(renamed.replace(">Stars<", ">Rings<"), { everyone: true, token: plan.token }))).detail).to.deep.include({ stale: true });
    expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    const done = await replace(renamed, { everyone: true, token: plan.token });
    expect(done).to.deep.include({ replaced: true });
    expect(done).not.to.have.property("sharedUnchanged");
    expect(readFileSync(sharedFile(), "utf8")).to.equal(renamed);
    // the venue settings follow the new labels here and in the other venue, in the same journal of the common history
    const after = parseQxf(renamed);
    const resigned = modeSignature({ def: after, mode: after.modes[0]! });
    expect(plugin.venue.models.get(key)?.overrides.dependencies?.["mode:2 Channel"]?.signature).to.equal(resigned);
    const far = JSON.parse(readFileSync(venueFile(elsewhere, `models/${key}.json`), "utf8")) as ModelOverrides;
    expect(far.overrides.dependencies?.["mode:2 Channel"]?.signature).to.equal(resigned);
    expect([...readMigrationHistory(root, done.previous!, "fixtures/wash.qxf")!.files.keys()].sort()).to.deep.equal(
      ["fixtures/wash.qxf", `venues/${elsewhere}/models/${key}.json`, `venues/default/models/${key}.json`].sort());
    expect(await run("library.trash", {})).to.deep.equal([]);
  });

  it("treats another spelling of a file in service as that file on a disk that ignores case", async function () {
    if (!existsSync(path.join(root, "fixtures", "WASH.qxf"))) this.skip(); // a case-sensitive disk: two files, nothing overwritten
    plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Synthetic", model: "Import Wash", mode: "2 Channel", universe: 1, address: 1 });
    const other = wash.replace("<Model>Import Wash</Model>", "<Model>Other Wash</Model>");
    // another model under that name: refused, as for the exact spelling
    const refused = await failure(run("fixture.definition.add", { name: "WASH.qxf", xml: other, replace: true }));
    expect(refused.detail).to.deep.include({ otherModel: { manufacturer: "Synthetic", model: "Import Wash" } });
    expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    // the same model: the editor's plan for the file in service, under its real name
    const plan = await run<Replaced>("fixture.definition.add", { name: "WASH.qxf", xml: renamed, replace: true, everyone: true, dryRun: true });
    expect(plan).to.deep.include({ file: "wash.qxf", inUse: true });
    expect(readdirSync(path.join(root, "fixtures"))).to.deep.equal(["wash.qxf"]);
  });

  it("tells a new file, an unchanged one and a replacement apart by their outcome, each with its whole answer", async () => {
    const fresh = wash.replace("<Model>Import Wash</Model>", "<Model>Fresh Wash</Model>");
    expect(await run("fixture.definition.add", { name: "fresh.qxf", xml: fresh, replace: true, dryRun: true })).to.deep.equal({
      outcome: "added", dryRun: true, file: "fresh.qxf", folder: "shared", manufacturer: "Synthetic", model: "Fresh Wash", modes: ["2 Channel"],
    });
    expect(await replace(wash, { dryRun: true })).to.deep.equal({
      outcome: "unchanged", unchanged: true, file: "wash.qxf", folder: "shared", manufacturer: "Synthetic", model: "Import Wash", modes: ["2 Channel"],
    });
    const plan = await replace(renamed, { dryRun: true });
    expect(plan).to.deep.include({ outcome: "replace", replaced: true, dryRun: true, inUse: false, blockers: [], usedBy: [], references: [], sharedShows: [], otherVenues: [] });
  });

  it("never overwrites a file the library cannot read, whose content could not be restored", async () => {
    const broken = path.join(root, "fixtures", "broken.qxf");
    writeFileSync(broken, "<oops");
    const fresh = wash.replace("<Model>Import Wash</Model>", "<Model>Fresh Wash</Model>");
    for (const dryRun of [true, false]) {
      const refused = await failure(run("fixture.definition.add", { name: "broken.qxf", xml: fresh, replace: true, dryRun }));
      expect(refused.detail).to.deep.include({ exists: true, file: "broken.qxf", unreadable: true });
    }
    expect(readFileSync(broken, "utf8")).to.equal("<oops");
    expect(await run("fixture.definition.add", { name: "fresh.qxf", xml: fresh })).to.deep.include({ file: "fresh.qxf" }); // under another name
  });

  describe("what makes a definition in use", () => {
    const commented = wash.replace("<Type>", "<!-- v2 --><Type>"); // the same definition, other bytes: every setting stays as it is

    it("venue settings alone, left as they are, with no fixture patched", async () => {
      plugin.venue.models.put(settings());
      const plan = await replace(commented, { everyone: true, dryRun: true });
      expect(plan).to.deep.include({ inUse: true, usedBy: [], corrections: [], venueSettings: ["default"] });
      expect((await failure(replace(commented, { everyone: true }))).detail).to.deep.include({ previewRequired: true });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    });

    it("« Copie pour ce lieu » alone, asked for a file nothing else uses", async () => {
      const plan = await replace(commented, { copy: true, dryRun: true });
      expect(plan).to.deep.include({ inUse: true, folder: "venue", usedBy: [], venueSettings: [] });
      expect((await failure(replace(commented, { copy: true }))).detail).to.deep.include({ previewRequired: true });
      expect(existsSync(ownDir())).to.equal(false);
    });
  });

  describe("what a confirmation needs", () => {
    const patchHere = () => plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Synthetic", model: "Import Wash", mode: "2 Channel", universe: 1, address: 1 });

    it("never lets force stand for the preview of a definition in use", async () => {
      patchHere();
      const forced = await failure(replace(renamed, { force: true }));
      expect(forced.detail).to.deep.include({ previewRequired: true, inUse: true });
      expect((await failure(replace(renamed, { everyone: true, force: true }))).detail).to.deep.include({ previewRequired: true });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    });

    it("keeps the token out of the command journal", async () => {
      const events: { name: string; args: unknown }[] = [];
      const stop = plugin.commands.onCommand((event) => events.push(event));
      const plan = await replace(renamed, { dryRun: true });
      await replace(renamed, { token: plan.token });
      stop();
      const added = events.filter((event) => event.name === "fixture.definition.add");
      expect(added).to.have.length.greaterThan(0);
      for (const event of added) expect(event.args).to.include({ name: "wash.qxf", replace: true }).and.not.to.have.property("token");
    });

    it("is stale when an image the file brings goes between the preview and the confirmation", async () => {
      const cli = <T>(name: string, args: unknown) => plugin.commands.invoke(name, args, systemContext("cli")) as Promise<T>; // private artwork: an answering origin
      const asset = await cli<{ reference: string; id: string }>("library.gobo.put", { base64: Buffer.from('<svg viewBox="0 0 32 32"><circle r="9"/></svg>').toString("base64") });
      const illustrated = wash.replace(">Dots<", `>Dots<?light-gobo-image ref="${asset.reference}"?><`);
      const plan = await cli<Replaced & { images: { reference: string; status: string }[] }>("fixture.definition.add", { name: "wash.qxf", xml: illustrated, replace: true, dryRun: true });
      expect(plan.images).to.deep.include({ reference: asset.reference, status: "available", asset: { id: asset.id, format: "svg" } });
      rmSync(path.join(root, "gobos", `${asset.id}.svg`));
      expect((await failure(cli("fixture.definition.add", { name: "wash.qxf", xml: illustrated, replace: true, token: plan.token }))).detail).to.deep.include({ stale: true });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    });
  });

  it("never writes over a file created at the target between its check and its write", () => {
    const fresh = wash.replace("<Model>Import Wash</Model>", "<Model>Fresh Wash</Model>");
    const target = path.join(root, "fixtures", "fresh.qxf");
    const meanwhile = Buffer.from("written by another program");
    const racing: typeof writeWhole = (file, bytes, exclusive) => {
      writeFileSync(file, meanwhile); // QLC+ or another process creates it now
      writeWhole(file, bytes, exclusive);
    };
    let refused: CommandError | undefined;
    try {
      addDefinition(plugin.venue, path.join(root, "fixtures"), "fresh.qxf", Buffer.from(fresh), { write: racing });
    } catch (error) {
      refused = error as CommandError;
    }
    expect(refused?.detail).to.deep.include({ exists: true, file: "fresh.qxf" });
    expect(readFileSync(target)).to.deep.equal(meanwhile);
  });

  describe("a change between the preview and its confirmation", () => {
    const patchHere = () => plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Synthetic", model: "Import Wash", mode: "2 Channel", universe: 1, address: 1 });

    it("never creates anything when the shared file went before « Copie pour ce lieu » is confirmed", async () => {
      patchHere();
      const plan = await replace(renamed, { copy: true, dryRun: true });
      rmSync(sharedFile());
      expect((await failure(replace(renamed, { copy: true, token: plan.token }))).detail).to.deep.include({ stale: true });
      expect(existsSync(sharedFile())).to.equal(false);
      expect(existsSync(ownDir())).to.equal(false);
    });

    it("is stale, never unchanged, when the shared file received the previewed bytes before « Copie pour ce lieu » is confirmed", async () => {
      patchHere();
      const plan = await replace(renamed, { copy: true, dryRun: true });
      writeFileSync(sharedFile(), renamed); // someone wrote these very bytes into the shared file meanwhile
      expect((await failure(replace(renamed, { copy: true, token: plan.token }))).detail).to.deep.include({ stale: true });
      expect(existsSync(ownDir())).to.equal(false);
      expect(await replace(renamed)).to.deep.include({ outcome: "unchanged" }); // without a token, the same bytes write nothing
    });

    it("checks a token against the plan of now when the last fixture is unpatched since", async () => {
      patchHere();
      const plan = await replace(renamed, { everyone: true, dryRun: true });
      expect(plan.inUse).to.equal(true);
      plugin.venue.fixtures.delete("wash");
      expect((await failure(replace(renamed, { everyone: true, token: plan.token }))).detail).to.deep.include({ stale: true });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
    });

    it("refuses other bytes than the previewed ones, even for a definition nobody uses", async () => {
      const plan = await replace(renamed, { dryRun: true });
      expect(plan.inUse).to.equal(false);
      expect((await failure(replace(renamed.replace(">Stars<", ">Rings<"), { token: plan.token }))).detail).to.deep.include({ stale: true });
      expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
      await replace(renamed, { token: plan.token }); // the previewed bytes go through with their token
      expect(readFileSync(sharedFile(), "utf8")).to.equal(renamed);
    });
  });

  it("« Copie pour ce lieu » creates this venue's copy at confirmation and leaves the shared file to the others", async () => {
    plugin.venue.fixtures.put({ id: "wash", name: "Wash", manufacturer: "Synthetic", model: "Import Wash", mode: "2 Channel", universe: 1, address: 1 });
    await otherVenue();
    const plan = await replace(renamed, { copy: true, dryRun: true });
    expect(plan).to.deep.include({ inUse: true, folder: "venue", blockers: [] });
    expect(existsSync(ownDir())).to.equal(false);
    const done = await replace(renamed, { copy: true, token: plan.token });
    expect(done).to.deep.include({ folder: "venue", file: "wash.qxf", sharedUnchanged: true });
    expect(done).not.to.have.property("replaced"); // a copy created, nothing written over
    expect(done.created).to.be.a("string");
    expect(readdirSync(ownDir())).to.deep.equal(["wash.qxf"]);
    expect(readFileSync(path.join(ownDir(), "wash.qxf"), "utf8")).to.equal(renamed);
    expect(readFileSync(sharedFile(), "utf8")).to.equal(wash);
  });
});
