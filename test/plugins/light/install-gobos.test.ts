import { expect } from "chai";
import express from "express";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { LightClient, type InstallationPreview } from "../../../src/sdk/index.js";
import { registerGoboCommands } from "../../../src/plugins/light/commands/gobo-commands.js";
import { registerInstallRoutes } from "../../../src/plugins/light/commands/install-routes.js";
import { encodeInstallUpload, INSTALL_UPLOAD_TYPE } from "../../../src/plugins/light/data/install-wire.js";
import { registerInstallCommands } from "../../../src/plugins/light/commands/install-commands.js";
import { CommandRegistry, systemContext } from "../../../src/plugins/light/commands/registry.js";
import { readInstall, type InstallItem } from "../../../src/plugins/light/data/install-archive.js";
import type { InstallPreview } from "../../../src/plugins/light/data/install-plan.js";
import { GoboImageStore } from "../../../src/plugins/light/venue/gobo-image-store.js";
import { MAX_GOBO_IMAGE_BYTES } from "../../../src/plugins/light/venue/gobo-limits.js";
import { managedGoboKey, managedGoboReference } from "../../../src/plugins/light/venue/gobo-reference.js";

const a = "fixtures/wheel.qxf";
const b = "venues/test/fixture-definitions/second.qxf";
const c = "fixtures/unused.qxf";
const missing = "light-gobos/" + "f".repeat(64) + ".svg";
const svg = (r: number) => Buffer.from(`<svg viewBox="0 0 20 20"><circle r="${r}"/></svg>`);
const doc = (model: string, caps: string) => `<FixtureDefinition><Manufacturer>Test</Manufacturer><Model>${model}</Model><Type>Other</Type><Channel Name="Wheel">${caps}</Channel><Mode Name="Base"><Channel Number="0">Wheel</Channel></Mode></FixtureDefinition>`;
const cap = (value: number, resource: string, content = "Slot") => `<Capability Min="${value}" Max="${value}" ${resource}>${content}</Capability>`;
const put = (root: string, name: string, bytes: string | Uint8Array) => {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), bytes);
};
function registry(root: string, reload: () => Promise<void> = () => Promise.resolve(), flush: () => void = () => {}): CommandRegistry {
  const reg = new CommandRegistry();
  registerInstallCommands(reg, { dataRoot: root, current: () => ({ show: "default", venue: "default" }), machine: () => undefined, flush, reload });
  return reg;
}
const failure = async (pending: Promise<unknown>) => pending.then(() => expect.fail("expected rejection"), (e: Error) => e.message);

describe("portable installation artwork", () => {
  let root: string;
  let source: string;
  let target: string;
  let first: string;
  let second: string;
  let unused: string;
  let shared: string;
  const packed = async (selected: string[] = [a, b]): Promise<Uint8Array> => {
    return registry(source).invoke("install.export", { selected }, { ...systemContext("cli"), binary: {} }) as Promise<Uint8Array>;
  };
  const restore = (reg: CommandRegistry, name: "preview" | "apply", bytes: Uint8Array, selected: string[]) =>
    reg.invoke("install." + name, { archive: "(binary upload)", selected }, { ...systemContext("ui"), binary: { upload: bytes } }) as Promise<InstallPreview>;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "light-install-art-"));
    source = path.join(root, "source"); target = path.join(root, "target");
    mkdirSync(target);
    const store = new GoboImageStore(source);
    first = managedGoboReference(store.put(svg(2))); second = managedGoboReference(store.put(svg(4))); unused = managedGoboReference(store.put(svg(6)));
    shared = doc("Wheel", cap(1, `Res="${first}" Res1="${unused}"`) + cap(2, `Res="${missing}"`) + cap(3, 'Res="../Factory/Star.svg"'));
    put(source, a, shared);
    put(source, b, doc("Second", cap(1, 'Preset="ColorMacro" Res1="#00ff00"', `Green<?light-gobo-image ref="${first}"?>`) + cap(2, `Res1="${second}"`)));
    put(source, c, doc("Unused", cap(1, `Res1="${unused}"`)));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("couples each definition selection to its available artwork with exact QXF ownership and deduplication", async () => {
    const bytes = await packed();
    const content = await readInstall(bytes);
    expect(content.manifest.items.find((i) => i.key === a)?.gobos).to.deep.equal([first]);
    expect(content.manifest.items.find((i) => i.key === b)?.gobos).to.deep.equal([first, second].sort());
    expect(Array.from(content.files.keys()).sort()).to.deep.equal([a, b, first, second].sort());
    expect(strFromU8(content.files.get(a)!)).to.equal(shared);
    let flushes = 0;
    const reg = registry(target, undefined, () => { flushes++; });
    put(target, a, shared);
    const targetStore = new GoboImageStore(target);
    const none = await restore(reg, "apply", bytes, []);
    expect(none.gobos).to.equal(undefined);
    expect(targetStore.get(managedGoboKey(first)!)).to.equal(undefined);
    const preview = await restore(reg, "preview", bytes, [a]);
    expect(preview.rows.find((r) => r.key === a)).to.include({ status: "different", selected: true });
    expect(preview.gobos).to.deep.equal({ import: [first], missing: [missing], unchanged: [] });
    await restore(reg, "apply", bytes, [a]);
    expect(targetStore.get(managedGoboKey(first)!)?.bytes).to.deep.equal(Buffer.from(content.files.get(first)!));
    expect(targetStore.get(managedGoboKey(second)!)).to.equal(undefined);
    expect(existsSync(path.join(target, b))).to.equal(false);
    expect((await restore(reg, "apply", bytes, [a])).rows.find((r) => r.key === a)?.status).to.equal("identical");
    expect(flushes).to.equal(1);
    await restore(reg, "apply", bytes, [b]);
    expect(readFileSync(path.join(target, b))).to.deep.equal(readFileSync(path.join(source, b)));
    expect(targetStore.get(managedGoboKey(second)!)?.id).to.equal(managedGoboKey(second)!.id);
  });

  it("reads old archives and preserves absent artwork verbatim", async () => {
    const files = unzipSync(await packed([a]));
    const manifest = JSON.parse(strFromU8(files["manifest.json"])) as { items: InstallItem[] };
    delete manifest.items[0].gobos;
    files["manifest.json"] = strToU8(JSON.stringify(manifest));
    delete files[first];
    const old = zipSync(files);
    const result = await restore(registry(target), "apply", old, [a]);
    expect(result.gobos?.missing).to.deep.equal([first, missing].sort());
    expect(readFileSync(path.join(target, a), "utf8")).to.equal(shared);
    expect(existsSync(path.join(target, "gobos"))).to.equal(false);
  });

  it("rejects forged ownership, missing ZIP members, wrong digests, noncanonical or oversized images before writing", async () => {
    const files = unzipSync(await packed());
    const manifest = JSON.parse(strFromU8(files["manifest.json"])) as { items: InstallItem[] };
    const claim = (kind: string, names: string[]) => strToU8(JSON.stringify({ ...manifest, items: manifest.items.map((item) => item.key === kind ? { ...item, gobos: names } : item) }));
    const incomplete = { ...files }; delete incomplete[first];
    for (const malformed of [
      { ...files, "manifest.json": claim(a, [first, second]) }, { ...files, "manifest.json": claim(b, [second]) }, { ...files, "manifest.json": claim(a, [first, first]) },
      { ...files, [unused]: new GoboImageStore(source).get(managedGoboKey(unused)!)!.bytes }, incomplete,
      { ...files, [first]: files[second] }, { ...files, [first]: Buffer.concat([files[first], Buffer.from("<!-- changed -->")]) },
      { ...files, [first]: Buffer.alloc(MAX_GOBO_IMAGE_BYTES + 1) }, { ...files, "light-gobos/extra.svg": files[first] },
      { ...files, "gobos/extra.svg": files[first] },
    ]) {
      expect(await failure(restore(registry(target), "apply", zipSync(malformed), [a]))).to.be.a("string");
      expect(existsSync(path.join(target, "backups"))).to.equal(false);
      expect(existsSync(path.join(target, "gobos"))).to.equal(false);
    }
  });

  it("rolls newly published blobs back with the definition while retaining previously stored artwork", async () => {
    const bytes = await packed();
    const store = new GoboImageStore(target);
    store.put(svg(2));
    put(target, a, shared);
    const uploads = new CommandRegistry();
    registerGoboCommands(uploads, store, path.join(target, "fixtures"));
    let calls = 0;
    const reg = registry(target, async () => {
      if (calls++ === 0) {
        expect(store.get(managedGoboKey(second)!)).not.to.equal(undefined);
        expect(await failure(uploads.invoke("library.gobo.put", { base64: svg(4).toString("base64") }, systemContext("cli")))).to.match(/écriture|writer/i);
        throw new Error("injected reload failure");
      }
    });
    expect(await failure(restore(reg, "apply", bytes, [b]))).to.include("injected reload failure");
    expect(store.get(managedGoboKey(first)!)).not.to.equal(undefined);
    expect(store.get(managedGoboKey(second)!)).to.equal(undefined);
    expect(existsSync(path.join(target, b))).to.equal(false);
    expect(calls).to.equal(2);
    const [backup] = readdirSync(path.join(target, "backups"));
    const priorBlob = managedGoboKey(first)!;
    expect(readFileSync(path.join(target, "backups", backup, "before", "gobos", `${priorBlob.id}.${priorBlob.format}`))).to.deep.equal(store.get(priorBlob)?.bytes);
  });

  it("removes the private artwork directory on rollback when the transaction created it", async () => {
    const bytes = await packed([b]);
    let reloads = 0;
    const reg = registry(target, async () => {
      if (reloads++ === 0) throw new Error("rollback first import");
    });
    expect(await failure(restore(reg, "apply", bytes, [b]))).to.include("rollback first import");
    expect(existsSync(path.join(target, "gobos"))).to.equal(false);
  });

  it("uses the same checked selections over the binary installation HTTP routes", async () => {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    const src = registry(source);
    const dst = registry(target);
    registerInstallRoutes(router, () => true, (_request, name, args, binary) =>
      (name === "install.export" ? src : dst).invoke(name, args, { ...systemContext("ui"), binary }));
    app.use("/api/plugins/light", router);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("TCP listener expected");
      const host = `http://127.0.0.1:${address.port}`;
      const url = host + "/api/plugins/light/install/";
      const exported = await fetch(url + "export", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ selected: [a, b] }) });
      expect(exported.status).to.equal(200);
      const bytes = new Uint8Array(await exported.arrayBuffer());
      const body = encodeInstallUpload(bytes, { selected: [a] });
      for (const action of ["preview", "apply"]) {
        const response = await fetch(url + action, { method: "POST", headers: { "content-type": INSTALL_UPLOAD_TYPE }, body });
        expect(response.status).to.equal(200);
        const result = (await response.json() as { result: InstallPreview }).result;
        expect(result.gobos?.import).to.deep.equal([first]);
      }
      expect(new GoboImageStore(target).get(managedGoboKey(second)!)).to.equal(undefined);
      const client = new LightClient(host, "test");
      const repeated: InstallationPreview = await client.importInstallation(bytes, { selected: [a] });
      expect(repeated.gobos?.missing).to.deep.equal([missing]);
      const empty = await client.importInstallation(bytes, { selected: [] });
      expect(empty.gobos).to.equal(undefined);
      expect(empty.warnings).to.be.empty;
    } finally {
      server.close();
      await once(server, "close");
    }
  });

  it("transfers artwork between offline installations and diagnoses missing images on a repeated CLI import", function () {
    this.timeout(20000);
    const file = path.join(root, "portable.lightinstall");
    const definition = readFileSync(path.join(source, b), "utf8").replace("</Channel><Mode", cap(3, `Res="${missing}"`) + "</Channel><Mode");
    put(source, b, definition);
    const cli = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));
    const run = (dataRoot: string, args: string[]) => {
      const cfg = path.join(dataRoot, "config.json");
      put(dataRoot, "config.json", JSON.stringify({ version: 1, server: {}, plugins: { light: { discovery: false } } }));
      const mask = process.platform === "win32" ? [] : ["--import", "data:text/javascript,process.umask(0o022)"];
      const result = spawnSync(process.execPath, [...mask, "--import", "tsx", cli, "install", ...args, "--offline"], { encoding: "utf8", env: { ...process.env, LIGHT_DATA_ROOT: dataRoot, LIGHT_CONFIG_PATH: cfg } });
      expect(result.status, result.stderr).to.equal(0);
      return result.stdout;
    };
    run(source, ["export", file, "--select", b]);
    run(target, ["import", file, "--apply", "--select", b]);
    expect(new GoboImageStore(target).get(managedGoboKey(first)!)?.id).to.equal(managedGoboKey(first)!.id);
    expect(new GoboImageStore(target).get(managedGoboKey(second)!)?.id).to.equal(managedGoboKey(second)!.id);
    expect(existsSync(path.join(target, a))).to.equal(false);
    if (process.platform !== "win32") expect(statSync(path.join(target, "gobos")).mode & 0o777).to.equal(0o700);
    const backups = readdirSync(path.join(target, "backups"));
    const mtime = statSync(path.join(target, b), { bigint: true }).mtimeNs;
    const repeated = JSON.parse(run(target, ["import", file, "--apply", "--select", b])) as InstallationPreview;
    expect(repeated.rows.find((r) => r.key === b)).to.include({ status: "identical", selected: false });
    expect(repeated.gobos).to.deep.equal({ unchanged: [first, second].sort(), import: [], missing: [missing] });
    expect(repeated.warnings.join(" ")).to.include(missing);
    expect(readdirSync(path.join(target, "backups"))).to.deep.equal(backups);
    expect(statSync(path.join(target, b), { bigint: true }).mtimeNs).to.equal(mtime);
  });
});
