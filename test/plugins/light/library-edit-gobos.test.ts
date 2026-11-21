import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { systemContext, type CommandContext } from "../../../src/plugins/light/commands/registry.js";
import { applyRestore, readArchive } from "../../../src/plugins/light/data/archive.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import type { ModePreview } from "../../../src/plugins/light/venue/channel-list.js";
import type { GoboReference } from "../../../src/plugins/light/venue/gobo-reference.js";
import { GoboImageStore } from "../../../src/plugins/light/venue/gobo-image-store.js";
import { parseQxf } from "../../../src/plugins/light/venue/qxf-import.js";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-draft.js";

const original = Buffer.from(`<?xml version="1.0" encoding="ISO-8859-1"?>
<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>Wheel</Model><Type>Other</Type>
<Channel Name="Wheel"><Capability Min="0" Max="127" Preset="GoboMacro" Res1="  ../Factory/Étoile.svg  ">Star</Capability>
<Capability Min="128" Max="255" Preset="ColorMacro" Res1="#00FFaa">Green<!--keep--></Capability></Channel>
<Mode Name="Standard"><Channel Number="0">Wheel</Channel></Mode></FixtureDefinition>`.replaceAll("\n", "\r\n"), "latin1");
const source = { kind: "library", action: "edit", id: "venue/wheel.qxf" };
type Opened = { draft: QxfDraft; images: GoboReference[]; version: string };
type Uploaded = { reference: string; id: string; format: "svg" };
const asciiSvg = (r: number) => Buffer.from(`<svg viewBox="0 0 32 32"><circle r="${r}"/></svg>`).toString("base64");

describe("private artwork in the versioned QXF editor", () => {
  let root: string;
  let target: string;
  let plugin: LightPlugin;
  function call<T>(name: string, args: unknown, ctx: CommandContext = systemContext("cli")): Promise<T> {
    return plugin.commands.invoke(name, args, ctx) as Promise<T>;
  }
  const open = () => call<Opened>("library.edit.open", { source });
  const link = (r: number) => call<Uploaded>("library.gobo.put", { base64: asciiSvg(r) });
  const editArgs = ({ draft, version }: Opened) => ({ source, draft, version });
  const preview = (opened: Opened) => call<{ token: string; blockers: string[] }>("library.edit", { ...editArgs(opened), dryRun: true });
  const apply = (opened: Opened, token: string) => call("library.edit", { ...editArgs(opened), token });
  const error = async (result: Promise<unknown>) => result.then(() => expect.fail("expected command refusal"), (e: Error) => e.message);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-linked-art-"));
    const venue = path.join(root, "venues", "default");
    const definitions = path.join(venue, "fixture-definitions");
    mkdirSync(definitions, { recursive: true });
    target = path.join(definitions, "wheel.qxf");
    writeFileSync(target, original);
    mkdirSync(path.join(venue, "fixtures"));
    writeFileSync(path.join(venue, "fixtures", "wheel.json"), JSON.stringify({ id: "wheel", name: "Wheel", manufacturer: "Test", model: "Wheel", mode: "Standard", universe: 1, address: 1 }));
    plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: root, midiNative: null });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("preserves missing vendor references, links validated uploads in native and app slots and archives the used blobs", async () => {
    const draft = await open();
    const caps = draft.draft.channels[0].capabilities;
    const vendor = "  ../Factory/Étoile.svg  ";
    expect(caps[0].image).to.equal(vendor);
    expect(draft.images).to.deep.equal([{ reference: vendor, status: "missing" }]);
    const imported = await call<Opened>("library.edit.open", { source: { kind: "import", base64: original.toString("base64") } });
    expect(imported.images).to.deep.equal(draft.images);
    const native = await link(2);
    const app = await link(4);
    expect(readFileSync(target)).to.deep.equal(original);
    caps[0].image = native.reference;
    caps[1].image = app.reference;
    const plan = await preview(draft);
    expect(plan.blockers).to.deep.equal([]);
    await apply(draft, plan.token);
    const saved = readFileSync(target).toString("latin1");
    expect(saved).to.equal(original.toString("latin1").replace(vendor, native.reference).replace("<!--keep-->", `<!--keep--><?light-gobo-image ref="${app.reference}"?>`));
    expect(parseQxf(saved)).to.deep.equal(parseQxf(original.toString("latin1")));
    const mode = await call<ModePreview>("venue.library.mode", { manufacturer: "Test", model: "Wheel", mode: "Standard" });
    expect(mode.channels[0]?.ranges.map((r) => r.artwork)).to.deep.equal([native, app].map(({ reference, id, format }) => ({ reference, asset: { id, format } })));
    expect((await open()).images).to.deep.equal([native, app].map(({ reference, id, format }) => ({ reference, status: "available", asset: { id, format } })));
    const archive = readArchive(plugin.exportArchive(true));
    expect(archive.manifest.gobos).to.deep.equal([native.reference, app.reference].sort());
    const dataRoot = path.join(root, "restored");
    const next = new LightPlugin({ eventBus: new EventBus(), dataRoot, midiNative: null });
    applyRestore(archive, next.restoreTargets(), "missing", path.join(dataRoot, "backups"));
    expect(new GoboImageStore(dataRoot).get(app)?.id).to.equal(app.id);
    expect(Buffer.from(archive.fixtures["wheel.qxf"]).toString("latin1")).to.equal(saved);
  });

  it("authorizes artwork removal and restoration, tying the history plan to newly restored blob states", async () => {
    const asset = await link(5);
    const blob = path.join(root, "gobos", `${asset.id}.svg`);
    const added = await open();
    added.draft.channels[0].capabilities[0].image = asset.reference;
    await apply(added, (await preview(added)).token);
    const historyBytes = readFileSync(target);
    const deletedSlot = await open();
    deletedSlot.draft.channels[0].capabilities.shift();
    expect(await error(call("library.edit", { ...editArgs(deletedSlot), dryRun: true }, systemContext("osc")))).to.include("MCP");
    const clear = await open();
    clear.draft.channels[0].capabilities[0].image = null;
    expect(await error(call("library.edit", { ...editArgs(clear), dryRun: true }, systemContext("osc")))).to.include("MCP");
    const { previous } = await call<{ previous: string }>("library.edit", { ...editArgs(clear), token: (await preview(clear)).token });
    const present = readFileSync(target);
    const restore = { id: source.id, previous };
    const review = () => call<{ images: GoboReference[]; token: string }>("library.edit.restore", { ...restore, dryRun: true });
    const commit = (token: string) => call("library.edit.restore", { ...restore, token });
    expect(await error(call("library.edit.restore", { ...restore, dryRun: true }, systemContext("osc")))).to.include("MCP");
    const available = await review();
    expect(available.images[0]).to.include({ reference: asset.reference, status: "available" });
    const store = plugin.venue.store;
    const historyKey = path.join("fixture-definitions", "wheel.qxf");
    const initial = store.history(historyKey);
    rmSync(blob);
    expect(await error(commit(available.token))).to.match(/source|plan/i);
    expect(readFileSync(target)).to.deep.equal(present);
    expect(store.history(historyKey)).to.deep.equal(initial);

    const missing = await review();
    expect(missing.images[0]).to.include({ reference: asset.reference, status: "missing" });
    await link(5);
    expect(await error(commit(missing.token))).to.match(/source|plan/i);
    const backup = store.backup.bind(store);
    store.backup = (...values) => {
      const stamp = backup(...values);
      rmSync(blob);
      return stamp;
    };
    try {
      expect(await error(commit((await review()).token))).to.match(/source|plan/i);
      expect(readFileSync(target)).to.deep.equal(present);
      expect(store.history(historyKey)).to.deep.equal(initial);
    } finally { store.backup = backup; }

    await commit((await review()).token);
    expect(readFileSync(target)).to.deep.equal(historyBytes);
    expect((await open()).images[0]).to.include({ reference: asset.reference, status: "missing" });
  });

  it("saves GenericPicture natively after a colour conversion and preserves PulseFrequency with a private image", async () => {
    const text = original.toString("latin1").replace("<Model>Wheel", "<Model>Unpatched")
      .replace('Preset="GoboMacro" Res1="  ../Factory/Étoile.svg  "', 'Preset="PulseFrequency" Res1="02.5"')
      .replace('Preset="ColorMacro" Res1="#00FFaa"', 'Preset="ColorMacro" Res="#00FFaa" Res1="#1100bb"');
    const imported = { kind: "import", base64: Buffer.from(text, "latin1").toString("base64") };
    const { draft, version } = await call<Opened>("library.edit.open", { source: imported });
    const [pulse, color] = draft.channels[0].capabilities;
    expect(pulse.image).to.equal(undefined);
    const { reference } = await link(4);
    pulse.image = reference;
    color.preset = "GenericPicture";
    delete color.color;
    color.image = reference;
    const edit = { source: imported, draft, version };
    const { token } = await call<{ token: string }>("library.edit", { ...edit, dryRun: true });
    const saved = await call<{ file: string; id: string }>("library.edit", { ...edit, token });
    const xml = readFileSync(path.join(path.dirname(target), saved.file)).toString("latin1");
    expect(xml).to.include('Preset="PulseFrequency" Res1="02.5">Star<?light-gobo-image');
    expect(xml).to.include(`Preset="GenericPicture" Res="${reference}" Res1="#1100bb"`);
    const reopened = await call<Opened>("library.edit.open", { source: { ...source, id: saved.id } });
    expect(reopened.draft.channels[0].capabilities.map((cap) => cap.image)).to.deep.equal([reference, reference]);
  });

  it("rechecks source and bytes on save, permits a missing original and refuses forged paths and transports", async () => {
    const draft = await open();
    const asset = await link(3);
    const cap = draft.draft.channels[0].capabilities[0];
    cap.image = "file:///not-artwork.svg";
    expect(await error(preview(draft))).to.match(/téléversée|uploaded/i);
    cap.image = asset.reference;
    expect(await error(call("library.edit", { ...editArgs(draft), dryRun: true }, systemContext("osc")))).to.match(/MCP/);
    const viewer: CommandContext = { origin: "ui", can: (right) => right === "dashboards:view" };
    expect(await error(call("library.edit", { ...editArgs(draft), dryRun: true }, viewer))).to.include("show:write");
    const plan = await preview(draft);
    const blob = path.join(root, "gobos", `${asset.id}.svg`);
    const canonical = readFileSync(blob);
    rmSync(blob);
    expect(await error(apply(draft, plan.token))).to.match(/absente|missing/i);
    writeFileSync(blob, Buffer.concat([canonical, Buffer.from("<!-- changed -->")]));
    expect(await error(apply(draft, plan.token))).to.match(/endommagée|damaged/i);
    expect(readFileSync(target)).to.deep.equal(original);

    const stale = original.toString("latin1").replace("  ../Factory/Étoile.svg  ", asset.reference);
    writeFileSync(target, stale, "latin1");
    const repaired = await open();
    expect(repaired.images[0]).to.deep.equal({ reference: asset.reference, status: "missing", asset: { id: asset.id, format: asset.format } });
    expect(await error(call("library.edit.open", { source }, systemContext("osc")))).to.match(/MCP/);
    rmSync(blob);
    repaired.draft.notes = "Keep missing artwork";
    await apply(repaired, (await preview(repaired)).token);
    expect(readFileSync(target).toString("latin1")).to.include(asset.reference);
    expect(existsSync(blob)).to.equal(false);
  });
});
