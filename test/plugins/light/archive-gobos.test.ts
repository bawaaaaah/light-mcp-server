import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { applyRestore, packArchive, previewRestore, readArchive, type RestoreTargets } from "../../../src/plugins/light/data/archive.js";
import { definitionDirsFor } from "../../../src/plugins/light/data/archive-fixtures.js";
import { MAX_GOBO_IMAGE_BYTES } from "../../../src/plugins/light/venue/gobo-image.js";
import { GoboImageStore } from "../../../src/plugins/light/venue/gobo-image-store.js";
import { managedGoboKey, managedGoboReference, resolveGoboReference } from "../../../src/plugins/light/venue/gobo-reference.js";

const svg = (r: number) => Buffer.from(`<svg viewBox="0 0 32 32"><circle r="${r}"/></svg>`);
const gone = "light-gobos/" + "0".repeat(64) + ".svg";
function model(name: string, first: string, second: string): string {
  return `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>${name}</Model><Type>Other</Type>
    <Channel Name="Wheel"><Capability Min="0" Max="127" Res="${first}">A</Capability><Capability Min="128" Max="255" Res1="${second}">B</Capability></Channel>
    <Mode Name="Mode"><Channel Number="0">Wheel</Channel></Mode></FixtureDefinition>`;
}

describe("managed QXF artwork in .lightshow archives", () => {
  let root: string;
  let source: RestoreTargets & { dataRoot: string };
  let destination: RestoreTargets & { dataRoot: string };
  let image: string;
  let unused: string;
  let xml: string;
  const location = (name: string) => {
    const dataRoot = path.join(root, name);
    return { dataRoot, showDir: path.join(dataRoot, "shows", "default"), venueDir: path.join(dataRoot, "venues", "default"),
      venueId: "default", fixturesDir: path.join(dataRoot, "fixtures"), definitionDirs: definitionDirsFor(dataRoot, "default") };
  };
  const pack = () => packArchive({ dataRoot: source.dataRoot, show: { id: "default", dir: source.showDir }, venue: { id: "default", dir: source.venueDir }, definitionDirs: source.definitionDirs });
  const backupDir = () => path.join(destination.dataRoot, "backups", "test");

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-archive-art-"));
    source = location("source"); destination = location("destination");
    const store = new GoboImageStore(source.dataRoot);
    image = managedGoboReference(store.put(svg(2)));
    unused = managedGoboReference(store.put(svg(4)));
    xml = model("Wheel", image, gone).replace("<Mode", `<!-- <Capability Res1="${unused}"/> --><Extension Res1="${unused}"/><Mode`);
    mkdirSync(source.fixturesDir, { recursive: true });
    writeFileSync(path.join(source.fixturesDir, "wheel.qxf"), xml);
    writeFileSync(path.join(source.fixturesDir, "other.qxf"), model("Other", unused, unused));
    mkdirSync(path.join(source.venueDir, "fixtures"), { recursive: true });
    writeFileSync(path.join(source.venueDir, "fixtures", "wheel.json"), JSON.stringify({ id: "wheel", name: "Wheel", manufacturer: "Test", model: "Wheel", mode: "Mode", universe: 1, address: 1 }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("carries only available artwork referenced by a packed QXF and restores its exact bytes once", () => {
    const archive = readArchive(pack());
    expect(archive.manifest.gobos).to.deep.equal([image]);
    expect(Object.keys(archive.gobos ?? {})).to.deep.equal([image]);
    expect(Buffer.from(archive.fixtures["wheel.qxf"]).toString()).to.equal(xml);
    expect(previewRestore(archive, destination).gobos).to.deep.equal({ import: [image], unchanged: [], missing: [gone] });
    expect(existsSync(path.join(destination.dataRoot, "gobos"))).to.equal(false);
    expect(applyRestore(archive, destination, "missing", backupDir()).gobos?.import).to.deep.equal([image]);
    const output = new GoboImageStore(destination.dataRoot).get(managedGoboKey(image)!);
    expect(output?.bytes).to.deep.equal(Buffer.from(archive.gobos![image]));
    expect(readFileSync(path.join(destination.fixturesDir, "wheel.qxf"), "utf8")).to.equal(xml);
    expect(previewRestore(archive, destination).gobos).to.deep.equal({ import: [], unchanged: [image], missing: [gone] });
  });

  it("respects the definition policy including changes confined to images on two wheel slots", () => {
    mkdirSync(destination.fixturesDir, { recursive: true });
    const target = path.join(destination.fixturesDir, "wheel.qxf");
    const swapped = model("Wheel", gone, image);
    writeFileSync(target, swapped);
    const archive = readArchive(pack());
    for (const policy of ["none", "missing"] as const) {
      const result = applyRestore(archive, destination, policy, backupDir());
      expect(result.gobos).to.equal(undefined);
      expect(result.fixtures.differs).to.deep.equal(["wheel.qxf"]);
      expect(readFileSync(target, "utf8")).to.equal(swapped);
      expect(existsSync(path.join(destination.dataRoot, "gobos"))).to.equal(false);
    }
    expect(applyRestore(archive, destination, "replace", backupDir()).gobos?.import).to.deep.equal([image]);
    expect(readFileSync(target, "utf8")).to.equal(xml);
  });

  it("preserves opaque vendor paths, de-duplicates the two resource spellings and reads older archives", () => {
    const reference = "../Factory/Star #1.svg";
    const file = path.join(source.fixturesDir, "wheel.qxf");
    writeFileSync(file, model("Wheel", reference, reference));
    const old = readArchive(pack());
    expect(old.manifest.gobos).to.equal(undefined);
    expect(previewRestore(old, destination).gobos).to.equal(undefined);
    expect(Buffer.from(old.fixtures["wheel.qxf"]).toString()).to.include(reference);
    writeFileSync(file, model("Wheel", image, image.replace("light-", "light&#45;")));
    const both = readArchive(pack());
    expect(Object.keys(both.gobos ?? {})).to.deep.equal([image]);
    const noVenue = readArchive(packArchive({ dataRoot: source.dataRoot, definitionDirs: source.definitionDirs }));
    expect(noVenue.manifest.gobos).to.equal(undefined);
  });

  it("packs the effective Res before Res1 in either attribute order and requires an exact marker", () => {
    const file = path.join(source.fixturesDir, "wheel.qxf");
    for (const attributes of [
      `Res="${image}" Res1="${unused}"`, `Res1="${unused}" Res="${image}"`,
      `Res=" Vendor/Star.svg " Res1="${unused}"`, `Res1="${unused}" Res=""`,
      `Res1=" ${unused}"`, `Res1="${unused} "`, `Res1="${unused.toUpperCase()}"`,
    ]) {
      const incoming = model("Wheel", image, image).replace(`Res="${image}"`, attributes);
      writeFileSync(file, incoming);
      const archive = readArchive(pack());
      expect(archive.manifest.gobos, attributes).to.deep.equal([image]);
      expect(Buffer.from(archive.fixtures["wheel.qxf"]).toString()).to.equal(incoming);
    }
  });

  for (const [preset, archived, local] of [
    ["ColorMacro", "#00FF00", "#00ff00"],
    ["StrobeFrequency", "1.0", "1"],
    ["StrobeFreqRange", "1.00", "1"],
  ]) {
    it(`restores missing artwork when equivalent ${preset} resources have different spellings`, () => {
      const make = (value: string) => model("Wheel", image, value)
        .replace(`Res="${image}"`, `Res="${image}" Res1="${unused}"`)
        .replace(`Res1="${value}"`, `Preset="${preset}" Res1="${value}" Res2="8"`);
      writeFileSync(path.join(source.fixturesDir, "wheel.qxf"), make(archived));
      mkdirSync(destination.fixturesDir, { recursive: true });
      const target = path.join(destination.fixturesDir, "wheel.qxf");
      writeFileSync(target, make(local));
      const archive = readArchive(pack());
      expect(archive.manifest.gobos).to.deep.equal([image]);
      const preview = previewRestore(archive, destination);
      expect(preview.fixtures.unchanged).to.equal(1);
      expect(preview.gobos?.import).to.deep.equal([image]);
      applyRestore(archive, destination, "missing", backupDir());
      expect(readFileSync(target, "utf8")).to.equal(make(local));
      expect(new GoboImageStore(destination.dataRoot).get(managedGoboKey(image)!)?.bytes).to.deep.equal(Buffer.from(archive.gobos![image]));
    });
  }

  for (const [preset, archived, equivalent, changed, extra] of [
    ["ColorMacro", "#FF0000", "#ff0000", "#00ff00", 'Res1="#0000ff"'],
    ["StrobeFrequency", "1.0", "1", "2", ""],
    ["StrobeFreqRange", "1.00", "1", "2", 'Res2="8"'],
  ]) {
    it(`compares the effective legacy Res as a typed ${preset} value`, () => {
      const make = (value: string) => model("Wheel", image, value)
        .replace(`Res1="${value}"`, `Preset="${preset}" Res="${value}" ${extra}`);
      writeFileSync(path.join(source.fixturesDir, "wheel.qxf"), make(archived));
      mkdirSync(destination.fixturesDir, { recursive: true });
      const target = path.join(destination.fixturesDir, "wheel.qxf");
      const archive = readArchive(pack());
      expect(archive.manifest.gobos).to.deep.equal([image]);

      writeFileSync(target, make(equivalent));
      expect(previewRestore(archive, destination).fixtures.unchanged).to.equal(1);
      expect(applyRestore(archive, destination, "missing", backupDir()).gobos?.import).to.deep.equal([image]);
      expect(readFileSync(target, "utf8")).to.equal(make(equivalent));

      writeFileSync(target, make(changed));
      expect(previewRestore(archive, destination, "replace").fixtures.wouldReplace).to.deep.equal(["wheel.qxf"]);
      applyRestore(archive, destination, "replace", backupDir());
      expect(readFileSync(target, "utf8")).to.equal(make(archived));
    });
  }

  it("replaces a different opaque manufacturer image and respects duplicate channel occurrences", () => {
    const file = path.join(source.fixturesDir, "wheel.qxf");
    mkdirSync(destination.fixturesDir, { recursive: true });
    const target = path.join(destination.fixturesDir, "wheel.qxf");
    const star = "Factory/Star.svg";
    const dots = "Factory/Dots.svg";
    const repeated = (first: string, second: string) => model("Wheel", first, second).replace(
      "</Capability><Capability", '</Capability></Channel><Channel Name="Wheel"><Capability',
    );
    for (const [incoming, local] of [
      [model("Wheel", star, dots), model("Wheel", dots, dots)],
      [model("Wheel", star, dots), model("Wheel", " " + star, dots)],
      [repeated(star, dots), repeated(dots, star)],
    ]) {
      writeFileSync(file, incoming);
      writeFileSync(target, local);
      const archive = readArchive(pack());
      expect(archive.manifest.gobos).to.equal(undefined);
      expect(previewRestore(archive, destination, "replace").fixtures.wouldReplace).to.deep.equal(["wheel.qxf"]);
      applyRestore(archive, destination, "replace", backupDir());
      expect(readFileSync(target, "utf8")).to.equal(incoming);
    }
  });

  it("rejects invalid manifests, unreferenced blobs, altered canonical bytes and oversized members before writes", () => {
    const entries = unzipSync(pack());
    const manifest = JSON.parse(strFromU8(entries["manifest.json"])) as { gobos: string[] };
    const manifestWith = (gobos: string[]) => strToU8(JSON.stringify({ ...manifest, gobos }));
    const tests = [
      { ...entries, "manifest.json": manifestWith([image, image]) },
      { ...entries, "manifest.json": manifestWith([]) },
      { ...entries, "manifest.json": manifestWith([gone]) },
      { ...entries, [image]: strToU8(strFromU8(entries[image]) + "<!-- changed -->") },
      { ...entries, [image]: Buffer.from("not artwork") },
      { ...entries, [image]: Buffer.alloc(MAX_GOBO_IMAGE_BYTES + 1) },
      { ...entries, "light-gobos/file.svg": entries[image] },
      { ...entries, "manifest.json": manifestWith([image, unused]), [unused]: new GoboImageStore(source.dataRoot).get(managedGoboKey(unused)!)!.bytes },
    ];
    for (const malformed of tests) expect(() => readArchive(zipSync(malformed))).to.throw();
    const content = readArchive(pack());
    content.gobos![image] = Buffer.from("changed after reading");
    let touched = false;
    expect(() => applyRestore(content, destination, "replace", backupDir(), [], { beforeWrite() { touched = true; }, reload() {} })).to.throw();
    expect(touched).to.equal(false);
    expect(existsSync(path.join(destination.dataRoot, "gobos"))).to.equal(false);
  });

  it("validates exact managed resource names and resolves them without a sidecar", () => {
    const key = managedGoboKey(image)!;
    expect(resolveGoboReference(image, new Map(), new Map([[key.id, key]]))).to.deep.equal({ status: "available", reference: image, asset: key });
    for (const bad of [image.toUpperCase(), image + "\n", "../" + image, image.replace("/", "\\"), "file:" + image]) expect(managedGoboKey(bad)).to.equal(undefined);
  });

  it("registers private upload and authenticated read, redacts their contents and includes the image in backup.create", async () => {
    const plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: source.dataRoot, midiNative: null });
    const call = (name: string, args: unknown, rights: string[]) => plugin.commands.invoke(name, args, { origin: "ui", can: (right) => rights.includes(right) });
    const failure = (promise: Promise<unknown>) => promise.then(() => expect.fail("refusal expected"), (error: Error) => error.message);
    const events: unknown[] = []; plugin.commands.onCommand((event) => events.push(event));
    const upload = svg(2).toString("base64");
    expect(await failure(call("library.gobo.put", { base64: upload }, ["dashboards:view"]))).to.include("show:write");
    for (const origin of ["osc", "midi", "system"] as const) {
      const ctx = systemContext(origin);
      expect(await failure(plugin.commands.invoke("library.gobo.put", { base64: upload }, ctx))).to.include("show:write");
      expect(await failure(plugin.commands.invoke("library.gobo.get", managedGoboKey(image), ctx))).to.include("dashboards:view");
    }
    const saved = await call("library.gobo.put", { base64: upload }, ["show:write"]) as { reference: string };
    expect(saved.reference).to.equal(image);
    expect(JSON.stringify(events)).not.to.include(upload);
    expect(await failure(call("library.gobo.get", managedGoboKey(image), []))).to.include("dashboards:view");
    expect(await call("library.gobo.get", managedGoboKey(gone), ["dashboards:view"])).to.deep.equal({ found: false });
    const got = await call("library.gobo.get", managedGoboKey(image), ["dashboards:view"]) as { found: boolean; base64: string };
    expect(got.found).to.equal(true);
    expect(Buffer.from(got.base64, "base64")).to.deep.equal(new GoboImageStore(source.dataRoot).get(managedGoboKey(image)!)!.bytes);
    await plugin.commands.invoke("backup.create", {}, systemContext());
    const dir = path.join(source.dataRoot, "backups");
    const backup = readdirSync(dir).find((name) => name.endsWith(".lightshow"))!;
    expect(readArchive(readFileSync(path.join(dir, backup))).manifest.gobos).to.deep.equal([image]);
  });
});
