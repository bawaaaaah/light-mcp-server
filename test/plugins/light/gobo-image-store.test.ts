import { expect } from "chai";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { decodeGoboImage, MAX_GOBO_IMAGE_BYTES } from "../../../src/plugins/light/venue/gobo-image.js";
import { GoboImageStore, type GoboImageInfo } from "../../../src/plugins/light/venue/gobo-image-store.js";

const svg = Buffer.from('<svg viewBox="0 0 24 24"><!-- metadata --><circle r="6"/></svg>');
const image = decodeGoboImage(svg);
const key = { id: image.id, format: image.format };
const run = promisify(execFile);

describe("private gobo image store", () => {
  let temp: string;
  let root: string;
  let folder: string;
  let target: string;
  let store: GoboImageStore;
  beforeEach(() => {
    temp = mkdtempSync(path.join(tmpdir(), "light-gobo-"));
    root = path.join(temp, "data");
    folder = path.join(root, "gobos");
    target = path.join(folder, `${key.id}.svg`);
    store = new GoboImageStore(root);
  });
  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  it("reads without creating the library, persists canonical bytes and never rewrites an identical asset", () => {
    expect(store.get(key)).to.equal(undefined);
    expect(existsSync(root)).to.equal(false);
    const info = store.put(svg);
    // @ts-expect-error Omitting the bytes must still bind a format to the corresponding MIME type.
    void ({ ...info, format: "svg", mime: "image/png" } satisfies GoboImageInfo);
    expect(info).to.deep.equal({ id: key.id, format: "svg", mime: "image/svg+xml", width: 24, height: 24 });
    const first = statSync(target, { bigint: true });
    expect(readFileSync(target)).to.deep.equal(image.bytes);
    expect(store.putBase64(image.bytes.toString("base64"))).to.deep.equal(info);
    expect(statSync(target, { bigint: true }).ino).to.equal(first.ino);
    expect(statSync(target, { bigint: true }).mtimeNs).to.equal(first.mtimeNs);
    expect(new GoboImageStore(root).get(key)?.bytes).to.deep.equal(image.bytes);
    expect(readdirSync(folder)).to.deep.equal([`${key.id}.svg`]);
    expect(store.get({ ...key, id: "0".repeat(64) })).to.equal(undefined);
  });

  it("returns an existing verified image without writing to a read-only library", () => {
    const info = store.put(svg);
    // Checking the directory timestamp also catches create/unlink of a temporary file on
    // platforms or privileged runners where write permission is not enforced by chmod.
    const stamp = new Date("2001-01-01T00:00:00Z");
    utimesSync(folder, stamp, stamp);
    chmodSync(folder, 0o555);
    try {
      expect(store.putBase64(svg.toString("base64"))).to.deep.equal(info);
      expect(statSync(folder).mtime.getTime()).to.equal(stamp.getTime());
    } finally {
      chmodSync(folder, 0o700);
    }
  });

  it("rejects bad input, paths, ambiguous names, and an unexpected file type", () => {
    expect(() => store.put(Buffer.from("invalid"))).to.throw();
    expect(() => store.putBase64("not base64")).to.throw();
    expect(() => store.putBase64(Buffer.alloc(MAX_GOBO_IMAGE_BYTES + 1).toString("base64"))).to.throw();
    for (const id of ["../outside", key.id.toUpperCase(), key.id + "\n", key.id.slice(1)]) {
      expect(() => store.get({ ...key, id })).to.throw();
    }
    // The command/archives boundary may be untyped JavaScript.
    // @ts-expect-error no other filename extension is a valid contract member
    expect(() => store.get({ ...key, format: "../svg" })).to.throw();
    expect(existsSync(root)).to.equal(false);
    store.put(svg);
    writeFileSync(path.join(folder, `${key.id}.png`), image.bytes);
    expect(() => store.get({ ...key, format: "png" })).to.throw();
  });

  it("rejects corrupted, noncanonical and oversized blobs without overwriting them", () => {
    store.put(svg);
    for (const broken of [svg, Buffer.from('<svg width="20" height="10"/>'), Buffer.from("invalid"), Buffer.alloc(0)]) {
      writeFileSync(target, broken);
      expect(() => store.get(key)).to.throw();
      expect(() => store.put(svg)).to.throw();
      expect(readFileSync(target)).to.deep.equal(broken);
    }
    truncateSync(target, MAX_GOBO_IMAGE_BYTES + 1);
    expect(() => store.get(key)).to.throw();
    expect(readdirSync(folder)).to.deep.equal([`${key.id}.svg`]);
  });

  it("rejects a redirected library directory or asset, including a dangling link", () => {
    const elsewhere = path.join(temp, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(root);
    symlinkSync(elsewhere, folder, "junction");
    expect(() => store.get(key)).to.throw();
    expect(() => store.put(svg)).to.throw();
    expect(readdirSync(elsewhere)).to.deep.equal([]);
    rmSync(folder);
    mkdirSync(folder);
    const regular = path.join(elsewhere, "unrelated");
    writeFileSync(regular, image.bytes);
    symlinkSync(regular, target);
    expect(() => store.get(key)).to.throw();
    expect(() => store.put(svg)).to.throw();
    rmSync(regular);
    expect(() => store.get(key)).to.throw();
    expect(() => store.put(svg)).to.throw();
    expect(existsSync(regular)).to.equal(false);
  });

  it("converges when independent processes publish identical content", async () => {
    const module = new URL("../../../src/plugins/light/venue/gobo-image-store.ts", import.meta.url);
    const script = `import { GoboImageStore } from ${JSON.stringify(module.href)};
      console.log(new GoboImageStore(process.argv[1]).putBase64(process.argv[2]).id);`;
    const args = ["--import=tsx", "--input-type=module", "-e", script, root, svg.toString("base64")];
    const results = await Promise.all([run(process.execPath, args), run(process.execPath, args)]);
    expect(results.map((r) => r.stdout.trim())).to.deep.equal([key.id, key.id]);
    expect(readdirSync(folder)).to.deep.equal([`${key.id}.svg`]);
    expect(store.get(key)?.bytes).to.deep.equal(image.bytes);
  });
});
