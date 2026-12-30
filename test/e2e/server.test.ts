import { expect } from "chai";
import { createSocket, type Socket } from "node:dgram";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format, promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import WebSocket from "ws";
import { bootstrap, type Running } from "../../src/index.js";
import { LightClient, LightError } from "../../src/sdk/index.js";
import { decodeDmx } from "../../src/plugins/light/output/artnet.js";
import { decodeOsc, encodeOsc } from "../../src/plugins/light/osc/codec.js";
import type { MidiHub } from "../../src/plugins/light/midi/hub.js";
import { RtpMidiSession } from "../../src/plugins/light/midi/rtp/session.js";
import { readInstall } from "../../src/plugins/light/data/install-archive.js";

const LOOPBACK = "127.0.0.1";
const PORT_ATTEMPTS = 10;
const MAX_RTP_CONTROL_PORT = 65534; // Leave the next UDP port for data.
const MAX_SERVER_RTP_CONTROL_PORT = MAX_RTP_CONTROL_PORT - 8; // The hub tries five pairs, stepping by two.

function isPortCollision(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  const { code } = error;
  return code === "EADDRINUSE" || (process.platform === "win32" && code === "EACCES");
}

function bindUdp(socket: Socket, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      socket.off("error", reject);
      resolve(socket.address().port);
    });
  });
}

/** RTP-MIDI needs two consecutive UDP ports. Keep the control port bound while checking its neighbour. */
async function freeRtpPort(host: string, maxControlPort = MAX_RTP_CONTROL_PORT): Promise<number> {
  let lastCollision: unknown;
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
    const control = createSocket("udp4");
    const data = createSocket("udp4");
    try {
      const port = await bindUdp(control, 0, host);
      if (port > maxControlPort) {
        continue;
      }
      await bindUdp(data, port + 1, host);
      return port;
    } catch (error) {
      if (!isPortCollision(error)) {
        throw error;
      }
      lastCollision = error;
    } finally {
      await Promise.all([control, data].map((socket) => new Promise<void>((resolve) => socket.close(resolve))));
    }
  }
  throw new Error(`no free RTP-MIDI port pair on ${host}`, { cause: lastCollision });
}

/** The probed pair can be claimed before the DAW binds, so retry the actual bind on a collision. */
async function startDaw(): Promise<RtpMidiSession> {
  let lastCollision: unknown;
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
    const daw = new RtpMidiSession({ name: "DAW", port: await freeRtpPort(LOOPBACK), host: LOOPBACK });
    try {
      await daw.start();
      return daw;
    } catch (error) {
      if (!isPortCollision(error)) {
        throw error;
      }
      lastCollision = error;
    }
  }
  throw new Error("could not bind a free RTP-MIDI port pair for the DAW", { cause: lastCollision });
}

/** The fake Art-Net node owns a loopback port for the lifetime of the suite. */
async function fakeNode(): Promise<{ sock: Socket; port: number; next: (pred: (d: Uint8Array) => boolean, ms?: number) => Promise<Uint8Array> }> {
  const sock = createSocket("udp4");
  const port = await bindUdp(sock, 0, LOOPBACK).catch((error: unknown) => {
    sock.close();
    throw error;
  });
  const waiters: { pred: (d: Uint8Array) => boolean; resolve: (d: Uint8Array) => void }[] = [];
  sock.on("message", (msg) => {
    const dmx = decodeDmx(msg);
    if (!dmx) return;
    for (const w of [...waiters]) if (w.pred(dmx.data)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(dmx.data);
    }
  });
  return {
    sock,
    port,
    next: (pred, ms = 1000) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("no matching ArtDmx")), ms);
        waiters.push({ pred, resolve: (d) => (clearTimeout(t), resolve(d)) });
      }),
  };
}

const execFileAsync = promisify(execFile);
const cliMain = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

describe("server end to end", function () {
  this.timeout(15000);
  let running: Running;
  let base: string;
  let node: Awaited<ReturnType<typeof fakeNode>>;
  let dir: string;
  let configPath: string;

  before(async () => {
    node = await fakeNode();
    dir = mkdtempSync(join(tmpdir(), "light-e2e-"));
    configPath = join(dir, "config.json");
    mkdirSync(join(dir, "data", "fixtures"), { recursive: true });
    copyFileSync(new URL("../fixtures/bar4.qxf", import.meta.url), join(dir, "data", "fixtures", "bar4.qxf"));
    mkdirSync(join(dir, "data", "imports"), { recursive: true });
    copyFileSync(new URL("../fixtures/synthetic.qxw", import.meta.url), join(dir, "data", "imports", "workspace.qxw"));
    mkdirSync(join(dir, "data", "private"), { recursive: true });
    writeFileSync(join(dir, "data", "private", "shell.adg"), gzipSync(readFileSync(new URL("../fixtures/shell-rack.xml", import.meta.url))));
    // Match the server's bind address and leave room for the hub's fallback pairs.
    const rtpPort = await freeRtpPort("0.0.0.0", MAX_SERVER_RTP_CONTROL_PORT);
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      server: {},
      plugins: {
        light: {
          universes: 2,
          discovery: false,
          output: { bindAddress: LOOPBACK, artnetPort: node.port, routes: [{ universe: 1, artnet: { portAddress: 0, targets: [LOOPBACK] } }] },
          osc: { port: 0 },
          os2l: { port: 0, advertise: false },
          midi: { active: "rtp", profiles: { rtp: { inputs: [], rtp: { enabled: true, port: rtpPort, name: "e2e", advertise: false } } } },
        },
      },
    }));
    running = await bootstrap({ configPath, port: 0, host: LOOPBACK, log: () => undefined, light: { dataRoot: join(dir, "data"), midiNative: null } });
    base = `http://${LOOPBACK}:${running.gateway!.address!.port}`;
    await running.auth.setPin("regisseur", "1234");
    await running.auth.setPin("benevole", "5678");
  });

  after(async () => {
    try {
      await running?.stop();
    } finally {
      node?.sock.close();
    }
  });

  const login = async (pin: string) => {
    const res = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin }) });
    expect(res.status).to.equal(200);
    return ((await res.json()) as { token: string }).token;
  };
  const command = (token: string, name: string, body: unknown) =>
    fetch(`${base}/api/plugins/light/commands/${name}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("reports health", async () => {
    const h = (await (await fetch(`${base}/health`)).json()) as { status: string };
    expect(h.status).to.equal("HEALTHY");
  });

  it("guards installation archives and previews an SDK export over the binary routes", async () => {
    const admin = new LightClient(base, running.masterToken);
    const operator = new LightClient(base, await login("1234"));
    try {
      await operator.installationInventory();
      expect.fail("installation inventory must require auth:admin");
    } catch (error) {
      expect(error).to.be.instanceOf(LightError).and.have.property("status", 403);
    }
    const inventory = await admin.installationInventory();
    expect(inventory.map(({ key }) => key)).to.include.members(["settings/universes.json", "secrets/master.json"]);
    const archive = await admin.exportInstallation(["settings/universes.json"]);
    // the Bearer route types it as an opaque file too, under its quoted name
    const raw = await fetch(`${base}/api/plugins/light/install/export`, { method: "POST", headers: { authorization: `Bearer ${running.masterToken}`, "content-type": "application/json" }, body: JSON.stringify({ selected: ["settings/universes.json"] }) });
    expect(raw.status).to.equal(200);
    expect(raw.headers.get("content-type")).to.equal("application/octet-stream");
    expect(raw.headers.get("content-disposition")).to.equal('attachment; filename="installation.lightinstall"');
    await raw.arrayBuffer();
    const preview = await admin.importInstallation(archive);
    expect(preview.errors).to.deep.equal([]);
    expect(preview.rows).to.deep.equal([{
      key: "settings/universes.json", status: "identical", selected: false, target: "settings/universes.json",
    }]);
  });

  it("serves a prepared export by a plain link to the client that reads it, bound to the session that asked (T57)", async () => {
    type Prepared = { url: string; file: string; validForMs: number };
    const prepare = async (bearer: string, args: unknown) => {
      const answer = await command(bearer, "export.download", args);
      return { status: answer.status, body: (await answer.json()) as { result: Prepared; error?: string } };
    };
    const token = await login("1234");
    const { status, body } = await prepare(token, { kind: "show", args: { venue: false } });
    expect(status).to.equal(200);
    expect(body.result.url).to.match(/^\/api\/plugins\/light\/public\/download\/[A-Za-z0-9_-]{32}$/);
    expect(body.result).to.include({ validForMs: 30_000 });
    expect(body.result.file).to.match(/\.lightshow$/);
    // no Authorization header: the link alone downloads it, to this client again within the window, never to another one
    const res = await fetch(base + body.result.url);
    expect(res.status).to.equal(200);
    // an opaque type: WebKit would otherwise save it as .lightshow.zip
    expect(res.headers.get("content-type")).to.equal("application/octet-stream");
    expect(res.headers.get("cache-control")).to.equal("no-store");
    expect(res.headers.get("content-disposition")).to.contain(`filename=${body.result.file}`);
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 2).toString()).to.equal("PK");
    expect((await fetch(base + body.result.url)).status).to.equal(200);
    expect((await fetch(base + body.result.url, { headers: { "user-agent": "another browser" } })).status).to.equal(410);
    // the public mount opens only that route: the plugin's API still wants a bearer token
    expect((await fetch(`${base}/api/plugins/light/public/state`)).status).to.not.equal(200);
    expect((await fetch(`${base}/api/plugins/light/state`)).status).to.equal(401);
    // each kind keeps its export's right: a volunteer may not take the show
    const volunteer = await prepare(await login("5678"), { kind: "show" });
    expect(volunteer.status).to.equal(403);
    // signed out before the click: the session that asked is gone, so is the download
    const leaving = await login("1234");
    const pending = await prepare(leaving, { kind: "show" });
    expect((await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${leaving}` } })).status).to.be.lessThan(300);
    expect((await fetch(base + pending.body.result.url)).status).to.equal(403);
  });

  it("prepares an installation export with its password in the body only, never in the link (T57)", async () => {
    const password = "mot-de-passe-du-test";
    const res = await command(running.masterToken, "export.download", { kind: "installation", args: { selected: ["settings/universes.json", "secrets/master.json"], password } });
    expect(res.status).to.equal(200);
    const text = await res.text();
    expect(text).to.not.contain(password);
    const { result } = JSON.parse(text) as { result: { url: string; file: string } };
    expect(result.file).to.equal("installation.lightinstall");
    const file = await fetch(base + result.url);
    expect(file.status).to.equal(200);
    expect(file.headers.get("content-disposition")).to.equal("attachment; filename=installation.lightinstall");
    expect(file.headers.get("content-type")).to.equal("application/octet-stream");
    // a bad argument for the kind is the caller's mistake: 400, not a failed export
    expect((await command(running.masterToken, "export.download", { kind: "show", args: { venue: "no" } })).status).to.equal(400);
    const archive = new Uint8Array(await file.arrayBuffer());
    expect(Buffer.from(archive).subarray(0, 2).toString()).to.equal("PK");
    // the secret travels encrypted: unreadable without the password, the master token again with it
    const secretPaths = (await readInstall(archive)).manifest.items.find((item) => item.key === "secrets/master.json")!.paths;
    expect(secretPaths.length).to.be.greaterThan(0);
    const locked = await readInstall(archive);
    for (const name of secretPaths) expect(Buffer.from(locked.files.get(name)!).toString("latin1")).to.not.contain(running.masterToken);
    const unlocked = await readInstall(archive, password);
    expect(secretPaths.some((name) => Buffer.from(unlocked.files.get(name)!).toString("utf8").includes(running.masterToken))).to.equal(true);
    // the operator has no auth:admin: install.export's own right refuses the preparation
    expect((await command(await login("1234"), "export.download", { kind: "installation", args: { selected: [] } })).status).to.equal(403);
  });

  it("writes no download token to the console or the server's output, served or refused (T57)", async () => {
    const written: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const savedConsole = methods.map((m) => [m, console[m].bind(console)] as const);
    const savedOut = process.stdout.write.bind(process.stdout);
    const savedErr = process.stderr.write.bind(process.stderr);
    const tap = (chunk: unknown) => { written.push(String(chunk)); return true; };
    const tokens: string[] = [];
    const leaving = await login("1234");
    const prepare = async (bearer: string) => {
      const { result } = (await (await command(bearer, "export.download", { kind: "show", args: { venue: false } })).json()) as { result: { url: string } };
      tokens.push(result.url.split("/").at(-1)!);
      return base + result.url;
    };
    const served = await prepare(await login("1234"));
    const refused = await prepare(leaving);
    for (const m of methods) console[m] = (...args: unknown[]) => void tap(format(...args)); // as the console prints them: an error with all its fields
    process.stdout.write = tap as typeof process.stdout.write;
    process.stderr.write = tap as typeof process.stderr.write;
    try {
      expect((await fetch(served)).status).to.equal(200);
      expect((await fetch(served, { headers: { "user-agent": "another browser" } })).status).to.equal(410);
      await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${leaving}` } });
      expect((await fetch(refused)).status).to.equal(403);
      expect((await fetch(`${base}/api/plugins/light/public/download/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`)).status).to.equal(410);
    } finally {
      for (const [m, fn] of savedConsole) console[m] = fn;
      process.stdout.write = savedOut;
      process.stderr.write = savedErr;
    }
    for (const line of written) for (const token of [...tokens, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]) expect(line).to.not.contain(token);
  });

  it("answers a truncated body after a password with 400, and logs nothing of it (T57)", async () => {
    const secret = "mot-de-passe-tronque-du-test";
    const written: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const savedConsole = methods.map((m) => [m, console[m].bind(console)] as const);
    const savedOut = process.stdout.write.bind(process.stdout);
    const savedErr = process.stderr.write.bind(process.stderr);
    const tap = (chunk: unknown) => { written.push(String(chunk)); return true; };
    for (const m of methods) console[m] = (...args: unknown[]) => void tap(format(...args)); // as the console prints them: an error with all its fields
    process.stdout.write = tap as typeof process.stdout.write;
    process.stderr.write = tap as typeof process.stderr.write;
    let res: Response;
    try {
      res = await fetch(`${base}/api/plugins/light/commands/export.download`, {
        method: "POST", headers: { authorization: `Bearer ${running.masterToken}`, "content-type": "application/json" },
        body: `{"kind":"installation","args":{"selected":[],"password":"${secret}`,
      });
    } finally {
      for (const [m, fn] of savedConsole) console[m] = fn;
      process.stdout.write = savedOut;
      process.stderr.write = savedErr;
    }
    expect(res.status).to.equal(400);
    expect(await res.text()).to.not.contain(secret);
    for (const line of written) expect(line).to.not.contain(secret);
  });

  it("keeps two pending downloads per account, whatever its sessions, never taking another account's (T57)", async () => {
    const prepare = async (bearer: string) => {
      const { result } = (await (await command(bearer, "export.download", { kind: "show", args: { venue: false } })).json()) as { result: { url: string } };
      return base + result.url;
    };
    const admins = await prepare(running.masterToken);
    // four sessions of the same account: they share its two places
    const links: string[] = [];
    for (let i = 0; i < 4; i++) links.push(await prepare(await login("1234")));
    const statuses = [];
    for (const link of links) statuses.push((await fetch(link)).status);
    expect(statuses).to.deep.equal([410, 410, 200, 200]);
    expect((await fetch(admins)).status).to.equal(200);
  });

  it("logs who did what and from where: the CLI says so, the rest is the interface", async () => {
    const token = await login("1234");
    const call = (headers: Record<string, string>) => fetch(`${base}/api/plugins/light/commands/show.settings.set`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: "{}" });
    await call({ "x-light-origin": "cli" });
    await call({ "x-light-origin": "anything" });
    const res = await command(token, "activity.list", { limit: 2 });
    const [last, before] = ((await res.json()) as { result: { origin: string; who?: string; name: string }[] }).result;
    expect(before).to.deep.include({ name: "show.settings.set", origin: "cli", who: "Régisseur" });
    expect(last).to.deep.include({ origin: "ui" });
  });

  it("lets no other site frame any page, the refusals included", async () => {
    for (const res of [await fetch(`${base}/health`), await fetch(`${base}/api/auth/me`)]) {
      expect(res.headers.get("x-frame-options")).to.equal("DENY");
      expect(res.headers.get("content-security-policy")).to.equal("frame-ancestors 'none'");
      expect(res.headers.get("x-content-type-options")).to.equal("nosniff");
    }
  });

  it("answers in English an interface set to English, in French everyone else", async () => {
    const token = await login("1234");
    const ask = async (headers: Record<string, string>) => {
      const res = await fetch(`${base}/api/plugins/light/commands/look.go`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify({ id: "nope" }) });
      return ((await res.json()) as { error: string }).error;
    };
    expect(await ask({ "x-light-lang": "en" })).to.contain("unknown look: nope");
    expect(await ask({})).to.contain("look inconnu : nope");
    expect(await ask({ "x-light-lang": "de" })).to.contain("look inconnu"); // a language the server does not speak: French
    const pin = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-light-lang": "en" }, body: JSON.stringify({ pin: "0000" }) });
    expect(((await pin.json()) as { error: string }).error).to.equal("wrong PIN");
  });

  it("refuses a wrong PIN", async () => {
    const res = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: "0000" }) });
    expect(res.status).to.equal(401);
  });

  it("lists the users who have a PIN, and only tries the one picked", async () => {
    const { users } = (await (await fetch(`${base}/api/auth/login-users`)).json()) as { users: { id: string; name: string; rights?: unknown }[] };
    expect(users.map((u) => u.id)).to.have.members(["regisseur", "benevole"]);
    expect(users[0]).to.not.have.property("rights");
    const as = (pin: string, user: string) => fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin, user }) });
    expect((await as("1234", "benevole")).status).to.equal(401);
    const res = await as("1234", "regisseur");
    expect(res.status).to.equal(200);
    expect(((await res.json()) as { role: { id: string } }).role.id).to.equal("regisseur");
  });

  it("tells the master token from a PIN session", async () => {
    const me = async (token: string) => ((await (await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } })).json()) as { id: string; kind: string });
    expect(await me(running.masterToken)).to.include({ id: "admin", kind: "static" });
    expect(await me(await login("1234"))).to.include({ id: "regisseur", kind: "session" });
    const info = (await (await fetch(`${base}/api/server`, { headers: { authorization: `Bearer ${running.masterToken}` } })).json()) as { publicUrl: string | null };
    expect(info.publicUrl).to.equal(null);
  });

  it("renews the master token while running: the old one stops at once, PIN sessions stay", async () => {
    const me = (token: string) => fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } });
    const renew = (token: string) => fetch(`${base}/api/auth/master-token`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const session = await login("1234");
    expect((await renew(session)).status).to.equal(403); // a régisseur may not
    const old = running.masterToken;
    const res = await renew(old);
    expect(res.status).to.equal(204);
    expect(await res.text()).to.equal(""); // never sent back
    expect(running.masterToken).to.not.equal(old);
    expect((await me(old)).status).to.equal(401);
    expect((await me(running.masterToken)).status).to.equal(200);
    expect((await me(session)).status).to.equal(200);
  });

  it("parks a channel from HTTP and the Art-Net node receives it quickly", async () => {
    const token = await login("1234");
    const t0 = performance.now();
    const received = node.next((d) => d[0] === 200);
    const res = await command(token, "dmx.set", { universe: 1, channel: 1, value: 200 });
    expect(res.status).to.equal(200);
    await received;
    expect(performance.now() - t0).to.be.below(50);
  });

  it("goes on standby (nothing sent) and back (everything resent at once)", async () => {
    const token = await login("1234");
    expect((await command(token, "output.standby", { on: true })).status).to.equal(200);
    const silent = node.next((d) => d[2] === 77, 400).then(
      () => "received",
      () => "silent",
    );
    await command(token, "dmx.set", { universe: 1, channel: 3, value: 77 });
    expect(await silent).to.equal("silent");
    const status = (await (await command(token, "output.status", {})).json()) as { result: { standby: boolean } };
    expect(status.result.standby).to.equal(true);
    const back = node.next((d) => d[2] === 77, 500);
    await command(token, "output.standby", { on: false });
    await back;
    await command(token, "dmx.release", { universe: 1, channels: [3] });
  });

  it("enforces role rights", async () => {
    const token = await login("5678");
    const res = await command(token, "dmx.set", { universe: 1, channel: 2, value: 10 });
    expect(res.status).to.equal(403);
    expect((await command(token, "dmx.get", { universe: 1 })).status).to.equal(200); // reading is allowed (dashboards:view)
    expect((await command(token, "panic", {})).status).to.equal(200); // panic is always allowed to a volunteer
    await command(token, "blackout", { on: false });
  });

  it("validates arguments", async () => {
    const token = await login("1234");
    const res = await command(token, "dmx.set", { universe: 1, channel: 999, value: 1 });
    expect(res.status).to.equal(400);
  });

  it("lists and allows over MCP only what the user's role may do", async () => {
    const admin = { authorization: `Bearer ${running.masterToken}`, "content-type": "application/json" };
    const role = (await (await fetch(`${base}/api/auth/roles`, { method: "POST", headers: admin, body: JSON.stringify({ name: "IA lecture", rights: ["mcp:use", "dashboards:view"] }) })).json()) as { id: string };
    expect(role.id).to.equal("ia-lecture");
    const user = await fetch(`${base}/api/auth/users`, { method: "POST", headers: admin, body: JSON.stringify({ name: "Assistant", role: "ia-lecture", pin: "3579" }) });
    expect(user.status).to.equal(201);
    const tools = async (token: string) => {
      const client = new Client({ name: "e2e-rights", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      return { client, names: (await client.listTools()).tools.map((t) => t.name) };
    };
    const reader = await tools(await login("3579"));
    expect(reader.names).to.include("light_look_list").and.not.include.members(["light_look_go", "light_show_reset", "light_dmx_set"]);
    const refused = await reader.client.callTool({ name: "light_look_go", arguments: { id: "x" } });
    expect(refused.isError).to.equal(true);
    // resources read with the caller's rights: the rules yes, the activity log (show:write) no
    expect((await reader.client.readResource({ uri: "light://rules" })).contents).to.have.length(1);
    let logRefused = false;
    await reader.client.readResource({ uri: "light://log" }).catch(() => (logRefused = true));
    expect(logRefused).to.equal(true);
    await reader.client.close();
    const regisseur = await tools(await login("1234"));
    expect(regisseur.names).to.include("light_look_go").and.not.include("light_show_reset"); // show:admin is the administrator's
    await regisseur.client.close();
    expect((await tools(running.masterToken)).names).to.include("light_show_reset");
    // a role in use cannot be deleted; the built-in ones never
    const inUse = await fetch(`${base}/api/auth/roles/ia-lecture`, { method: "DELETE", headers: admin });
    expect(inUse.status).to.equal(409);
    expect((await fetch(`${base}/api/auth/roles/benevole`, { method: "DELETE", headers: admin })).status).to.equal(400);
  });

  it("exposes the commands as MCP tools", async () => {
    const client = new Client({ name: "e2e", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${running.masterToken}` } } });
    await client.connect(transport);
    const listed = (await client.listTools()).tools;
    const tools = listed.map((t) => t.name);
    expect(tools).to.include.members(["light_dmx_set", "light_blackout", "light_panic", "light_nodes_list"]);
    // a tool directory refuses a tool that leaves one of the four hints out: all of them, as booleans, over the wire
    expect(listed.length).to.be.above(100);
    for (const t of listed) {
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) expect(typeof (t.annotations as Record<string, unknown> | undefined)?.[k], `${t.name} ${k}`).to.equal("boolean");
    }
    expect(listed.find((t) => t.name === "light_look_delete")!.annotations).to.deep.include({ destructiveHint: true, readOnlyHint: false });
    // every tool the instructions name exists: a model is told nothing it cannot call
    const named = [...new Set(client.getInstructions()?.match(/light_[a-z_]+/g) ?? [])];
    expect(named).to.include.members(["light_panic", "light_look_get", "light_show_references", "light_history_restore", "light_activity_list"]);
    expect(named.filter((n) => !tools.includes(n))).to.deep.equal([]);
    // the guided workflows (prompts) of the spec, each citing only tools that exist
    const uris = (await client.listResources()).resources.map((r) => r.uri);
    expect(uris).to.include.members(["light://show", "light://rules", "light://midi/map", "light://osc/map", "light://notes", "light://log"]);
    const midi = (await client.readResource({ uri: "light://midi/map" })).contents[0] as { text: string; mimeType?: string };
    expect(midi.mimeType).to.equal("text/markdown");
    expect(midi.text).to.contain("| Type | Canal |");
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).to.have.members(["preshow_check", "import_qlc_project", "setup_venue", "define_canvas", "program_song", "build_setlist", "rehearsal_review"]);
    const song = await client.getPrompt({ name: "program_song", arguments: { title: "Chant test", bpm: "100" } });
    const songText = (song.messages[0]!.content as { text: string }).text;
    expect(songText).to.contain("« Chant test », 100 BPM");
    for (const name of prompts) {
      const text = ((await client.getPrompt({ name, arguments: {} })).messages[0]!.content as { text: string }).text;
      expect((text.match(/light_[a-z_]+/g) ?? []).filter((n) => !tools.includes(n)), name).to.deep.equal([]);
    }
    const zero = node.next((d) => d[0] === 0);
    const result = await client.callTool({ name: "light_blackout", arguments: { on: true } });
    expect(result.isError).to.not.equal(true);
    await zero;
    await client.callTool({ name: "light_blackout", arguments: { on: false } });
    const resources = (await client.listResources()).resources.map((r) => r.uri);
    expect(resources).to.include.members(["light://show", "light://live", "light://venue", "light://knowledge"]);
    const live = await client.readResource({ uri: "light://live" });
    expect(String((live.contents[0] as { text: string }).text)).to.match(/Tempo : .* BPM/);
    await client.close();
  });

  it("streams DMX frames over WebSocket", async () => {
    const token = await login("1234");
    const { ticket } = (await (await fetch(`${base}/api/auth/ws-ticket`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).json()) as { ticket: string };
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws?ticket=${ticket}`, "light.stream.v1.json");
    const frame = await new Promise<{ topic: string; data: { universes: [number, { $b64: string }][] } }>((resolve, reject) => {
      ws.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString()) as { t: string; topic: string; data: { universes: [number, { $b64: string }][] } };
        if (msg.t === "hello") ws.send(JSON.stringify({ t: "sub", id: 1, topic: "light:dmx", params: { universes: [1] } }));
        if (msg.t === "evt") resolve(msg);
        if (msg.t === "err") reject(new Error(JSON.stringify(msg)));
      });
      ws.on("error", reject);
    });
    expect(frame.topic).to.equal("light:dmx");
    const [u, bytes] = frame.data.universes[0]!;
    expect(u).to.equal(1);
    expect(Buffer.from(bytes.$b64, "base64").length).to.equal(512);
    ws.close();
  });

  it("runs commands from OSC, and answers /light/help", async () => {
    const port = running.light.osc.port!;
    const sock = createSocket("udp4");
    try {
      await bindUdp(sock, 0, LOOPBACK);
      const help: string[] = [];
      sock.on("message", (b) => help.push(String(decodeOsc(b)[0]!.args[0] as string)));
      sock.send(encodeOsc({ address: "/light/help", args: [] }), port, LOOPBACK);
      await new Promise((r) => setTimeout(r, 100));
      expect(help).to.include.members(["/light/panic", "/light/blackout", "/light/tempo/tap", "/light/dmx/set"]);
      const set = node.next((d) => d[4] === 77);
      sock.send(encodeOsc({ address: "/light/dmx/set", args: [1, 5, 77] }), port, LOOPBACK);
      await set;
    } finally {
      sock.close();
    }
  });

  it("turns MIDI received over RTP-MIDI into commands through a mapping", async () => {
    const token = await login("1234");
    const put = await command(token, "midi.mapping.put", {
      mapping: { id: "blackout-note", input: { type: "note", channel: 1, number: 60 }, mode: "latch", on: { command: "blackout", args: { on: true } }, off: { command: "blackout", args: { on: false } } },
    });
    expect(put.status).to.equal(200);
    const status = async () => {
      const response = await command(token, "midi.status", {});
      expect(response.status).to.equal(200);
      return ((await response.json()) as { result: ReturnType<MidiHub["status"]> }).result;
    };
    const { rtp } = await status();
    expect(rtp.error, "server RTP-MIDI session").to.equal(undefined);
    const daw = await startDaw();
    try {
      await daw.invite(LOOPBACK, rtp.port); // The server may have moved to the next free pair.
      const dark = node.next((d) => d[4] === 0 && d[0] === 0);
      daw.send([[0x90, 60, 100]]);
      await dark;
      expect(running.light.engine.isBlackout()).to.equal(true);
      daw.send([[0x90, 60, 100]]); // latch: second press releases
      await new Promise((r) => setTimeout(r, 50));
      expect(running.light.engine.isBlackout()).to.equal(false);
      expect((await status()).inputs.find((input) => input.name === "RTP · DAW")?.lastMessageAt).to.be.a("number");
    } finally {
      await daw.stop();
    }
  });

  it("ties a browser's Web MIDI wheel to its live connection: let go when it closes, or when the same browser reconnects", async () => {
    const token = await login("1234");
    const put = await command(token, "midi.mapping.put", {
      mapping: { id: "ws-bend", input: { type: "pitchbend", channel: 3, number: 0 }, mode: "momentary", threshold: 64, feedback: "none", on: { command: "blackout", args: { on: true } }, off: { command: "blackout", args: { on: false } } },
    });
    expect(put.status).to.equal(200);
    /** A control connection (as a tab's), optionally naming the one it replaces; its « hello ». */
    const open = async (bearer: string, previous?: string) => {
      const { ticket } = (await (await fetch(`${base}/api/auth/ws-ticket`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } })).json()) as { ticket: string };
      const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws?ticket=${ticket}${previous ? `&previous=${previous}` : ""}`, "light.control.v1.json");
      const hello = await new Promise<{ connection: string; resumed?: string }>((ok) => ws.once("message", (raw: Buffer) => ok(JSON.parse(raw.toString()) as { connection: string; resumed?: string })));
      /** midi.in over this connection (REST over the WebSocket): the server knows who relays it from the socket itself. */
      const relay = (bytes: number[]) =>
        new Promise<number>((ok) => {
          ws.on("message", (raw: Buffer) => {
            const msg = JSON.parse(raw.toString()) as { t: string; id?: number; status?: number };
            if (msg.t === "res" && msg.id === 7) ok(msg.status!);
          });
          ws.send(JSON.stringify({ t: "req", id: 7, method: "POST", path: "/api/plugins/light/commands/midi.in", body: { port: "Web MIDI · Pad", bytes } }));
        });
      return { ws, hello, relay };
    };
    const until = async (want: boolean) => {
      for (let i = 0; i < 100 && running.light.engine.isBlackout() !== want; i++) await new Promise((r) => setTimeout(r, 10));
      expect(running.light.engine.isBlackout()).to.equal(want);
    };
    // the tab closed with its wheel pushed: released
    const tab = await open(token);
    expect(await tab.relay([0xe2, 0, 127])).to.equal(200);
    await until(true);
    // plain HTTP claiming that connection (a header, a body field): it reaches nothing the tab holds
    const forged = { authorization: `Bearer ${token}`, "content-type": "application/json", "x-light-connection": tab.hello.connection, "x-light-ws-connection": tab.hello.connection };
    for (const [name, body] of [
      ["midi.in", { port: "Web MIDI · Pad", bytes: [0xe2, 0, 0], client: tab.hello.connection, connection: tab.hello.connection }],
      ["midi.web.closed", { port: "Web MIDI · Pad", client: tab.hello.connection, connection: tab.hello.connection }],
    ] as const) {
      const res = await fetch(`${base}/api/plugins/light/commands/${name}`, { method: "POST", headers: forged, body: JSON.stringify(body) });
      expect(res.status, name).to.equal(200);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(running.light.engine.isBlackout()).to.equal(true);
    tab.ws.close();
    await until(false);
    // the same browser reconnecting: its previous connection let go at once, the old socket still open
    const before = await open(token);
    await before.relay([0xe2, 0, 127]);
    await until(true);
    const after = await open(token, before.hello.connection);
    expect(after.hello.resumed).to.equal(before.hello.connection);
    await until(false);
    // another session's id: refused, its push stays
    const theirs = await open(token);
    await theirs.relay([0xe2, 0, 127]);
    await until(true);
    const other = await login("1234");
    const mine = await open(other, theirs.hello.connection);
    expect(mine.hello.resumed).to.equal(undefined);
    await new Promise((r) => setTimeout(r, 50));
    expect(running.light.engine.isBlackout()).to.equal(true);
    for (const ws of [after.ws, theirs.ws, mine.ws]) ws.close();
    await until(false);
    await command(token, "midi.mapping.delete", { id: "ws-bend" });
  });

  /** A browser's control connection, as the page's relay sees it (`Channel`): online, a `req` answered by its `res`. */
  const relayLink = async (bearer: string) => {
    const { ticket } = (await (await fetch(`${base}/api/auth/ws-ticket`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } })).json()) as { ticket: string };
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws?ticket=${ticket}`, "light.control.v1.json");
    const waiting = new Map<number, (r: { status: number; body: unknown }) => void>();
    const warnings: string[] = [];
    let closedWith: number | undefined;
    ws.on("close", (code: number) => (closedWith = code));
    await new Promise<void>((ok) =>
      ws.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString()) as { t: string; id?: number; status?: number; body?: unknown; topic?: string; data?: { warning?: string } };
        if (msg.t === "hello") {
          ws.send(JSON.stringify({ t: "sub", id: 1, topic: "light:midi" }));
          ok();
        }
        if (msg.t === "res" && msg.id !== undefined) waiting.get(msg.id)?.({ status: msg.status!, body: msg.body });
        if (msg.t === "evt" && msg.data?.warning) warnings.push(msg.data.warning);
      }),
    );
    let next = 10;
    return {
      ws,
      warnings,
      closedWith: () => closedWith,
      channel: {
        online: true,
        reconnect: () => undefined,
        request: (method: "POST", path: string, body: unknown) =>
          new Promise<{ status: number; body: unknown }>((ok) => {
            const id = next++;
            waiting.set(id, ok);
            ws.send(JSON.stringify({ t: "req", id, method, path, body }));
          }),
      },
    };
  };

  it("drops a Web MIDI flood past its rate, counted and said at most once a second, and keeps the connection", async function () {
    this.timeout(60_000);
    const token = await login("1234");
    const policy = ((await (await command(token, "midi.web.policy", {})).json()) as { result: Record<string, unknown> }).result;
    // a rate no machine reads the flood slower than: at the default one, a slow machine earns back all it spends
    expect((await command(running.masterToken, "midi.web.configure", { ratePerSecond: 1, burst: 10 })).status).to.equal(200);
    try {
      const link = await relayLink(token);
      const before = ((await (await command(token, "midi.status", {})).json()) as { result: { webMidiDropped: number } }).result.webMidiDropped;
      const started = Date.now();
      const statuses = await Promise.all(Array.from({ length: 1500 }, () => link.channel.request("POST", "/api/plugins/light/commands/midi.in", { port: "Web MIDI · Flood", bytes: [0xb0, 1, 1] })));
      const seconds = Math.ceil((Date.now() - started) / 1000);
      const dropped = statuses.filter((s) => s.status === 429).length;
      expect(dropped).to.be.greaterThan(0); // the route is lossy: dropped, not refused, never the connection closed
      expect(statuses.filter((s) => s.status !== 200 && s.status !== 429)).to.deep.equal([]);
      await new Promise((r) => setTimeout(r, 1300));
      expect(link.closedWith()).to.equal(undefined);
      const after = ((await (await command(token, "midi.status", {})).json()) as { result: { webMidiDropped: number } }).result.webMidiDropped;
      expect(after - before).to.equal(dropped);
      // in batches: one warning a second at most, which between them count every drop
      expect(link.warnings.length).to.be.within(1, seconds + 1);
      const said = link.warnings.map((w) => Number(/^(\d+) lot\(s\) Web MIDI jeté\(s\) : flux trop rapide$/.exec(w)?.[1]));
      expect(said.reduce((sum, n) => sum + n, 0)).to.equal(dropped);
      link.ws.close();
    } finally {
      expect((await command(running.masterToken, "midi.web.configure", policy)).status).to.equal(200);
    }
  });

  it("8 faders moving for 10 s and a wheel pushed then let go amid them, relayed as the page does: one batch per window", async function () {
    this.timeout(30_000);
    const { MidiBatcher } = await import("../../web/src/midi-coalesce.js");
    const { relayOver } = await import("../../web/src/web-midi-relay.js");
    const token = await login("1234");
    await command(token, "midi.mapping.put", {
      mapping: { id: "faders-bend", input: { type: "pitchbend", channel: 4, number: 0 }, mode: "momentary", threshold: 64, feedback: "none", on: { command: "blackout", args: { on: true } }, off: { command: "blackout", args: { on: false } } },
    });
    const link = await relayLink(token);
    let requests = 0;
    let refused = 0;
    const outcome = { ok: () => undefined, refused: () => void refused++, forbidden: () => void refused++ };
    const batcher = new MidiBatcher(
      (batch, done) => {
        requests++;
        relayOver(link.channel, "midi.in", batch, { ...outcome, dropped: done.dropped, settled: done.settled });
      },
      (fn, ms) => setTimeout(fn, ms),
      (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    );
    const blackoutAt: boolean[] = [];
    const started = Date.now();
    let pushed = false;
    let released = false;
    while (Date.now() - started < 10_000) {
      const t = Date.now() - started;
      for (let k = 0; k < 8; k++) batcher.push("Web MIDI · Faders", [0xb0, 20 + k, (t + k) % 128]);
      // the wheel pushed at 3 s and let go at 6 s, both in the middle of the faders' flow
      if (!pushed && t >= 3000) {
        batcher.push("Web MIDI · Wheel", [0xe3, 0, 127]);
        pushed = true;
      }
      if (!released && t >= 6000) {
        blackoutAt.push(running.light.engine.isBlackout()); // held while pushed
        batcher.push("Web MIDI · Wheel", [0xe3, 0, 64]);
        released = true;
      }
      await new Promise((r) => setTimeout(r, 1));
    }
    batcher.flush();
    for (let i = 0; i < 200 && running.light.engine.isBlackout(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(blackoutAt).to.deep.equal([true]); // the push went through the flood
    expect(running.light.engine.isBlackout()).to.equal(false); // and so did the rest
    expect(requests).to.be.at.most(10_000 / 15 + 20); // one request per window for the whole page, at most
    expect(refused).to.equal(0);
    expect(link.closedWith()).to.equal(undefined);
    link.ws.close();
    await command(token, "midi.mapping.delete", { id: "faders-bend" });
  });

  it("follows tap tempo", async () => {
    const token = await login("1234");
    await command(token, "tempo.tap", {});
    await new Promise((r) => setTimeout(r, 500));
    const res = (await (await command(token, "tempo.tap", {})).json()) as { result: { bpm: number } };
    expect(res.result.bpm).to.be.closeTo(120, 15);
  });

  it("plays a show: patch, canvas, palette, look, panic with and without a safe look", async () => {
    const token = await login("1234");
    const ok = async (name: string, body: unknown) => {
      const res = await command(token, name, body);
      const json = (await res.json()) as { ok: boolean; result: unknown; error?: string };
      expect(res.status, `${name}: ${json.error}`).to.equal(200);
      return json.result;
    };
    await command(token, "dmx.release", {});
    await ok("venue.fixture.put", { fixture: { id: "bar", name: "Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 101 } });
    await ok("venue.canvas.put", { canvas: { id: "mur", name: "Mur", cells: 4, render: [0, 1, 2, 3].map((h) => ({ from: h, to: h, targets: [{ fixture: "bar", head: h }] })) } });
    await ok("palette.put", { palette: { id: "intime", name: "Intime", colors: ["#1e3ce6", "#ff960f"] } });
    await ok("look.put", { look: { id: "refrain", name: "Refrain", canvas: "mur", palette: "intime", technique: { kind: "damier", colors: ["#000000", "#000000"], block: 1 } } });
    await ok("look.put", { look: { id: "secours", name: "Secours", canvas: "mur", technique: { kind: "plat", color: "#ffd8a8" } } });
    const lit = node.next((d) => d[100] === 255 && d[103] === 0x1e && d[105] === 0xe6); // dimmer + head 0 = palette colour 1
    await ok("look.go", { id: "refrain" });
    await lit;
    // Panic without safe look → Blackout
    const dark = node.next((d) => d.every((v) => v === 0));
    expect(await ok("panic", {})).to.deep.equal({ action: "blackout", reason: "aucun look de secours défini" });
    await dark;
    await ok("blackout", { on: false });
    // Panic with a safe look → recalls it
    await ok("show.settings.set", { safeLook: "secours" });
    await ok("look.go", { id: "refrain" });
    const safe = node.next((d) => d[103] === 0xff && d[104] === 0xd8);
    expect(await ok("panic", {})).to.deep.equal({ action: "safe-look", look: "secours" });
    await safe;
    const looks = (await ok("look.list", {})) as { id: string; active: boolean }[];
    expect(looks.filter((l) => l.active).map((l) => l.id)).to.deep.equal(["secours"]);
  });

  it("imports a QLC+ workspace and passes the self-test", async () => {
    const token = await login("1234");
    const call = async (name: string, body: unknown) => {
      const res = await command(token, name, body);
      const json = (await res.json()) as { result: Record<string, unknown>; error?: string };
      expect(res.status, json.error).to.equal(200);
      return json.result;
    };
    const dry = await call("import.qxw", { file: "workspace.qxw" });
    expect(dry.applied).to.equal(false);
    expect(dry.counts).to.deep.equal({ fixtures: 2, cells: 8, looks: 5, groups: 2, mappings: 3 });
    expect(running.light.runtime.looks.get("checker")).to.equal(undefined); // dry run wrote nothing
    const applied = await call("import.qxw", { file: "workspace.qxw", apply: true });
    expect(applied.collisions).to.deep.equal([]);
    expect((await command(token, "import.qxw", { file: "../../etc/passwd" })).status).to.equal(422);
    const result = (await call("selftest.run", {})) as { total: number; passed: number; failed: unknown[]; exclusivity: { ok: boolean }[]; latencyMs: { max: number } };
    expect(result.failed, JSON.stringify(result.failed)).to.deep.equal([]);
    expect(result.passed).to.equal(result.total);
    expect(result.exclusivity.every((e) => e.ok)).to.equal(true);
    expect(result.latencyMs.max).to.be.below(50);
    const table = (await call("export.notes", {})) as unknown as string;
    expect(table).to.contain("| note | 1 | 36 | C1 | Checker | trigger |");
    const rack = await call("export.ableton.rack", {});
    expect(rack.chains).to.equal(3); // notes 36, 37 (imported) and 60 (blackout mapping of an earlier test)
    expect((await command(token, "export.ableton.rack", { shell: "../../x.adg" })).status).to.equal(422);
  });

  it("light pack over HTTP saves the archive under the name the server gives", async function () {
    this.timeout(60_000);
    const out = mkdtempSync(join(tmpdir(), "light-e2e-pack-"));
    try {
      // asynchronous: the server answers in this same process; tsx resolved here, the CLI runs in an empty folder
      const { stdout } = await execFileAsync(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, cliMain, "pack"], {
        cwd: out, env: { ...process.env, LIGHT_CONFIG_PATH: configPath, LIGHT_DATA_ROOT: join(dir, "data"), LIGHT_URL: base },
      });
      const name = `${running.light.state().show.id}.lightshow`;
      expect(stdout).to.contain(`✔ ${name}`);
      expect(readdirSync(out)).to.deep.equal([name]);
      expect(readFileSync(join(out, name)).subarray(0, 2).toString()).to.equal("PK");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("downloads a .lightshow archive and restores it", async () => {
    const token = await login("1234");
    const auth = { authorization: `Bearer ${token}` };
    const res = await fetch(`${base}/api/plugins/light/archive`, { headers: auth });
    expect(res.status).to.equal(200);
    expect(res.headers.get("content-type")).to.equal("application/octet-stream");
    // the same RFC 6266 header as the download link, the name escaped by Express (unquoted for a plain id)
    expect(res.headers.get("content-disposition")).to.equal(`attachment; filename=${running.light.state().show.id}.lightshow`);
    const zip = new Uint8Array(await res.arrayBuffer());
    const looksBefore = running.light.runtime.looks.list().length;
    await command(token, "look.delete", { id: "secours", force: true }); // the safe look: deleted anyway
    expect(running.light.runtime.looks.get("secours")).to.equal(undefined);
    // preview first: what the restore would change, nothing written
    const preview = await fetch(`${base}/api/plugins/light/archive?dryRun=1`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: zip });
    const diff = (await preview.json()) as { dryRun: boolean; show: { added: string[]; changed: string[]; removed: string[] } };
    expect(diff.dryRun).to.equal(true);
    expect(diff.show.added).to.deep.equal(["looks/secours.json"]);
    expect(running.light.runtime.looks.get("secours")).to.equal(undefined);
    const restore = await fetch(`${base}/api/plugins/light/archive`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: zip });
    const body = (await restore.json()) as { restored: boolean; files: { show: number; venue: number } };
    expect(restore.status).to.equal(200);
    expect(body.restored).to.equal(true);
    expect(running.light.runtime.looks.list().length).to.equal(looksBefore);
    expect(running.light.runtime.looks.get("secours")).to.not.equal(undefined);
    const bad = await fetch(`${base}/api/plugins/light/archive`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: new Uint8Array([1, 2, 3]) });
    expect(bad.status).to.equal(400);
    const badPolicy = await fetch(`${base}/api/plugins/light/archive?fixtures=all`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: zip });
    expect(badPolicy.status).to.equal(400);
    const replacePreview = (await (await fetch(`${base}/api/plugins/light/archive?dryRun=1&fixtures=replace`, { method: "POST", headers: { ...auth, "content-type": "application/octet-stream" }, body: zip })).json()) as { fixtures: { policy: string } };
    expect(replacePreview.fixtures.policy).to.equal("replace");
    const volunteer = await login("5678");
    expect((await fetch(`${base}/api/plugins/light/archive`, { headers: { authorization: `Bearer ${volunteer}` } })).status).to.equal(403);
  });
});
