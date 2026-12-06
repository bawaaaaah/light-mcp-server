import { connect } from "../../src/cli/client.js";
import { installDigest, packInstall } from "../../src/plugins/light/data/install-archive.js";
import { expect } from "chai";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrap, type Running } from "../../src/index.js";
import { LightClient, LightError } from "../../src/sdk/index.js";

describe("SDK (TypeScript and Python) and OpenAPI", function () {
  this.timeout(30_000);
  let running: Running;
  let url: string;
  let dir: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "light-sdk-"));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, server: {}, plugins: { light: { universes: 1, discovery: false, output: { routes: [] }, osc: { enabled: false }, os2l: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } } } }));
    mkdirSync(join(dir, "data", "fixtures"), { recursive: true });
    copyFileSync(new URL("../fixtures/bar4.qxf", import.meta.url), join(dir, "data", "fixtures", "bar4.qxf"));
    running = await bootstrap({ configPath: join(dir, "config.json"), port: 0, host: "127.0.0.1", log: () => undefined, light: { dataRoot: join(dir, "data"), midiNative: null } });
    url = `http://127.0.0.1:${running.gateway!.address!.port}`;
    await running.auth.setPin("regisseur", "1234");
    await running.auth.setPin("benevole", "5678");
  });
  after(async () => running.stop());

  it("logs in, runs commands, reads the state and follows a live topic", async () => {
    const light = await LightClient.login(url, "1234");
    expect(light.role.id).to.equal("regisseur");
    await light.call("import.qxw", { xml: readFileSync(new URL("../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true });
    const looks = await light.call<{ id: string }[]>("look.list");
    expect(looks.map((l) => l.id)).to.include("checker");
    const seen = new Promise<unknown>((resolve) => {
      const stop = light.subscribe("light:state", (s) => {
        if ((s as { blackout?: boolean }).blackout) {
          stop();
          resolve(s);
        }
      });
    });
    // The hub processes subscriptions on the socket in order. A tempo tick proves it has also taken light:state.
    await new Promise<void>((ready) => {
      const stop = light.subscribe("light:tempo", () => { stop(); ready(); });
    });
    await light.call("blackout", { on: true });
    expect(await seen).to.deep.include({ blackout: true });
    expect((await light.state()).blackout).to.equal(true);
    await light.call("blackout", { on: false });
    light.close();
  });

  it("reports refusals with their HTTP status", async () => {
    const volunteer = await LightClient.login(url, "5678");
    const err = await volunteer.call("dmx.set", { universe: 1, channel: 1, value: 1 }).catch((e: unknown) => e);
    expect(err).to.be.instanceOf(LightError);
    expect((err as LightError).status).to.equal(403);
    await LightClient.login(url, "0000").then(
      () => expect.fail("wrong PIN accepted"),
      (e: LightError) => expect(e.status).to.equal(401),
    );
  });

  it("logs in with a user's password, the user named", async () => {
    await running.auth.setPassword("lecture", "mot-de-passe-de-test");
    const reader = await LightClient.loginWithPassword(url, "lecture", "mot-de-passe-de-test");
    expect(reader.role.id).to.equal("lecture");
    const script = fileURLToPath(new URL("../../sdk/python", import.meta.url));
    if (spawnSync("python3", ["--version"]).status !== 0) return;
    const code = `import sys; sys.path.insert(0, sys.argv[1]); from light_client import LightClient; print(LightClient.login_with_password(sys.argv[2], "lecture", "mot-de-passe-de-test").role["id"])`;
    const out = await new Promise<string>((resolve) => {
      const p = spawn("python3", ["-B", "-c", code, script, url]);
      let text = "";
      p.stdout.on("data", (d: Buffer) => (text += d.toString()));
      p.on("close", () => resolve(text.trim()));
    });
    expect(out).to.equal("lecture");
  });

  it("changes one's own PIN or password, the one held now given", async () => {
    const user = await running.auth.addUser({ name: "SDK own", role: "lecture", pin: "2468" });
    const light = await LightClient.login(url, "2468");
    const refused = await light.changeOwnSecret("pin", "3579").catch((e: unknown) => e);
    expect((refused as LightError).status).to.equal(400);
    const wrong = await light.changeOwnSecret("pin", "3579", "0000").catch((e: unknown) => e);
    expect((wrong as LightError).status).to.equal(403);
    await light.changeOwnSecret("password", "valeur-de-test-sdk", "2468");
    expect(running.auth.userById(user.id)).to.include({ hasPin: false, hasPassword: true });
    await light.changeOwnSecret("password", null, "valeur-de-test-sdk");
    expect(running.auth.userById(user.id)).to.include({ hasPin: false, hasPassword: false });
    if (spawnSync("python3", ["--version"]).status !== 0) return;
    await running.auth.setPin(user.id, "2468");
    const script = fileURLToPath(new URL("../../sdk/python", import.meta.url));
    const code = `import sys; sys.path.insert(0, sys.argv[1]); from light_client import LightClient, LightError
light = LightClient.login(sys.argv[2], "2468")
try:
    light.change_own_secret("pin", "3579", "0000")
except LightError as err:
    print(err.status)
light.change_own_secret("pin", "3579", "2468")
light.change_own_secret("pin", None, "3579")
print("done")`;
    const out = await new Promise<string>((resolve) => {
      const p = spawn("python3", ["-B", "-c", code, script, url]);
      let text = "";
      p.stdout.on("data", (d: Buffer) => (text += d.toString()));
      p.stderr.on("data", (d: Buffer) => (text += d.toString()));
      p.on("close", () => resolve(text.trim()));
    });
    expect(out).to.equal("403\ndone");
    expect(running.auth.userById(user.id)).to.include({ hasPin: false, hasPassword: false });
  });

  it("has the running server make a password set by the CLI", async () => {
    const main = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
    const env = { ...process.env, LIGHT_CONFIG_PATH: join(dir, "config.json"), LIGHT_DATA_ROOT: join(dir, "data"), LIGHT_URL: url };
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx", main, "password", "admin"], { env, stdio: ["pipe", "ignore", "ignore"] });
      p.stdin.end("autre-valeur-de-test\n");
      p.on("close", resolve);
    });
    expect(code).to.equal(0);
    expect(running.auth.userById("admin")).to.include({ hasPassword: true });
  });

  it("describes every command in OpenAPI", async () => {
    const light = await LightClient.login(url, "1234");
    const res = await fetch(`${url}/api/plugins/light/openapi.json`, { headers: { authorization: `Bearer ${(light as unknown as { token: string }).token}` } });
    type Responses = Record<string, { description?: string; content?: Record<string, unknown> }>;
    const doc = (await res.json()) as { openapi: string; paths: Record<string, { get?: { responses?: Responses }; put?: { requestBody?: unknown; responses?: Responses }; post?: { "x-right"?: string; requestBody?: unknown; responses?: Responses } }> };
    expect(doc.openapi).to.equal("3.0.3");
    const commands = await light.commands();
    for (const c of commands) expect(doc.paths[`/api/plugins/light/commands/${c.name}`]?.post?.["x-right"], c.name).to.equal(c.right);
    for (const operation of ["export", "preview", "apply"]) {
      const route = doc.paths["/api/plugins/light/install/" + operation]?.post;
      expect(route?.["x-right"]).to.equal("auth:admin");
      const body = route?.requestBody as { content: Record<string, unknown> };
      expect(body.content).to.have.property(operation === "export" ? "application/json" : "application/vnd.light.install-import");
      expect(doc.paths["/api/plugins/light/commands/install." + operation]?.post).to.have.property("description").that.does.not.include("OSC");
    }
    for (const kind of ["pin", "password"]) {
      const route = doc.paths[`/api/auth/me/${kind}`]?.put;
      const body = route?.requestBody as { content: Record<string, { schema: { properties: Record<string, unknown>; required: string[] } }> };
      expect(Object.keys(body.content["application/json"].schema.properties)).to.deep.equal([kind, "current"]);
      expect(body.content["application/json"].schema.required).to.deep.equal([kind]);
      expect(Object.keys(route?.responses ?? {})).to.include.members(["204", "400", "403", "409", "429"].filter((code) => kind === "pin" || code !== "409"));
    }
    // our own extensions are served as opaque binary files (WebKit renames a .lightshow typed as application/zip)
    const binary = { "application/octet-stream": { schema: { type: "string", format: "binary" } } };
    expect(doc.paths["/api/plugins/light/archive"]?.get?.responses?.["200"]?.content).to.deep.equal(binary);
    expect(doc.paths["/api/plugins/light/install/export"]?.post?.responses?.["200"]).to.deep.equal({ description: "Archive .lightinstall (ZIP)", content: binary });
    const routes = await light.call<{ command: string }[]>("osc.table");
    expect(routes.some((entry) => entry.command.startsWith("install."))).to.equal(false);
    expect(routes.some((entry) => entry.command === "tempo.tap")).to.equal(true);
  });

  it("keeps the CLI on the active HTTP listener when an imported port awaits restart", async () => {
    const master = new LightClient(url, running.masterToken);
    const key = "settings/server.json";
    const data = Buffer.from(JSON.stringify({ port: 9 }));
    const bytes = await packInstall([{ key, label: "Server", kind: "setting", paths: [key], dependencies: [], digest: installDigest([key], () => data) }], [key], () => data);
    await master.call("install.apply", { archive: Buffer.from(bytes).toString("base64"), selected: [key] });
    const caller = await connect({ dataRoot: join(dir, "data"), configPath: join(dir, "config.json"), installation: "import", token: () => Promise.resolve(running.masterToken) });
    try {
      expect(caller.mode).to.equal("server");
      expect(await caller.call("install.inventory")).to.have.property("items");
    } finally { await caller.close(); }
  });

  it("drives the server from the Python client (self-test bench)", async function () {
    if (spawnSync("python3", ["--version"]).status !== 0) this.skip();
    const script = fileURLToPath(new URL("../../sdk/python/light_client.py", import.meta.url));
    // asynchronous: the server runs in this very process and must keep answering
    const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const p = spawn("python3", [script, url, "1234"]);
      let out = "";
      let err = "";
      p.stdout.on("data", (d: Buffer) => (out += d.toString()));
      p.stderr.on("data", (d: Buffer) => (err += d.toString()));
      p.on("close", (code) => resolve({ code, out, err }));
    });
    expect(r.code, r.err).to.equal(0);
    expect(r.out).to.match(/Mappings : 3\/3/);
  });
});
