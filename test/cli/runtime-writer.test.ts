import { expect } from "chai";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../../src/cli/client.js";
import { activeListenerUrl, publishListener } from "../../src/core/server-listener.js";
import { legacyLinuxPidGone, processOwnerGone } from "../../src/core/process-owner.js";
import { reserveDataWriter } from "../../src/plugins/light/venue/definition-lock.js";
import { bootstrap } from "../../src/index.js";

describe("one runtime writer per data folder", () => {
  let root: string;
  let configPath: string;
  const open = () => connect({ configPath, dataRoot: root, offline: true, token: async () => "" });
  const serve = (dataRoot: string, port = 0) => bootstrap({ configPath, host: "127.0.0.1", port, log: () => undefined,
    light: { dataRoot, midiNative: null, standby: true } });
  const failure = (work: Promise<unknown>) => work.then(() => expect.fail("operation must fail"), (error: Error) => error);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "light-writer-"));
    configPath = join(root, "config.json");
    writeFileSync(configPath, JSON.stringify({ version: 1, server: {}, plugins: { light: {
      discovery: false, output: { routes: [] }, osc: { enabled: false }, os2l: { enabled: false },
      midi: { active: "none", profiles: { none: { inputs: [], rtp: { enabled: false } } } },
    } } }));
  });
  afterEach(() => rmSync(root, { force: true, recursive: true }));

  it("reclaims a reused PID in both the data lease and the advertised listener on bootstrap", async () => {
    const lease = reserveDataWriter(root);
    const file = join(root, lease.marker);
    const metadata = JSON.parse(readFileSync(file, "utf8")) as { start?: string; flock: boolean };
    const unpublish = publishListener(root, { host: "127.0.0.1", port: 9001 }, lease.marker);
    if (metadata.flock) {
      // On Linux the helper exited before reserveDataWriter returned. Its lock is still held by
      // the Node parent's fd even when the numerical PID and saved birth disagree.
      writeFileSync(file, JSON.stringify({ ...metadata, start: "a-different-birth" }));
    }
    expect(activeListenerUrl(root)).to.equal("http://127.0.0.1:9001");
    expect(() => reserveDataWriter(root)).to.throw(/CLI/);
    lease.release();
    // The old process is gone and the OS has assigned its PID to this test process.
    writeFileSync(file, JSON.stringify({ ...metadata, start: "previous-process-birth", flock: false }));
    expect(activeListenerUrl(root)).to.equal(undefined);
    const service = await serve(root);
    try {
      expect(existsSync(file)).to.equal(false);
      expect(activeListenerUrl(root)).to.equal(`http://127.0.0.1:${service.gateway!.address!.port}`);
      unpublish(); // cleanup of the old generation cannot erase the replacement
      expect(activeListenerUrl(root)).to.exist;
    } finally { await service.stop(); }
  });

  it("reads legacy listeners and proves a Linux PID absent only from a complete host process view", () => {
    mkdirSync(join(root, "machine"));
    writeFileSync(join(root, "machine", "http-listener.json"), JSON.stringify({ instance: randomUUID(), pid: process.pid, host: "127.0.0.1", port: 9001 }));
    expect(activeListenerUrl(root)).to.equal("http://127.0.0.1:9001");
    if (process.platform === "win32") return; // synthetic procfs uses POSIX symlinks
    const proc = join(root, "proc");
    mkdirSync(join(proc, "1", "ns"), { recursive: true });
    mkdirSync(join(proc, "self"));
    mkdirSync(join(proc, "38"));
    symlinkSync("pid:[4026531836]", join(proc, "1/ns/pid"), "file");
    const mounts = join(proc, "self/mountinfo");
    writeFileSync(mounts, "1 0 0:1 / /proc rw - proc proc rw");
    writeFileSync(join(proc, "1/status"), "NStgid:\t1\n");
    writeFileSync(join(proc, "38/status"), "NStgid:\t38\t7\n");
    expect(legacyLinuxPidGone(37, proc)).to.equal(true);
    expect(legacyLinuxPidGone(7, proc)).to.equal(false);
    writeFileSync(mounts, "1 0 0:1 / /proc rw - proc proc rw,hidepid=2");
    expect(legacyLinuxPidGone(37, proc)).to.equal(false);
  });

  it("distinguishes Linux PID 1 restarts and refuses to infer death across namespaces", () => {
    const current = { platform: "linux", pid: 1, boot: "boot", namespace: "current", timeNamespace: "same-clock", start: "100" };
    const record = { ...current, flock: false, start: "25" };
    const alive = () => ({ absent: false, start: "100" });
    const absent = () => ({ absent: true });
    const unavailable = () => undefined;
    expect(processOwnerGone(record, current, alive, unavailable)).to.equal(true);
    expect(processOwnerGone({ ...record, start: current.start }, current, alive, unavailable)).to.equal(false);
    expect(processOwnerGone({ ...record, boot: "prior" }, current, alive, unavailable)).to.equal(true);
    const foreign = { ...record, namespace: "foreign" };
    expect(processOwnerGone(foreign, current, absent, unavailable)).to.equal(false);
    expect(processOwnerGone({ ...foreign, flock: true }, current, absent, unavailable)).to.equal(false);
    expect(processOwnerGone({ ...foreign, flock: true }, current, absent, () => false)).to.equal(false);
    expect(processOwnerGone({ ...foreign, flock: true }, current, absent, () => true)).to.equal(true);
    expect(processOwnerGone({ ...record, flock: true }, current, alive, () => false)).to.equal(false);
  });

  it("keeps HTTP reads available and releases ownership on stop and failed startup", async () => {
    const cli = await open();
    try {
      expect((await failure(open())).message).to.match(/CLI/);
      expect((await failure(serve(root))).message).to.match(/CLI/);
    } finally { await cli.close(); }
    const running = await serve(root);
    const port = running.gateway!.address!.port;
    const other = join(root, "other");
    try {
      expect((await failure(open())).message).to.match(/serveur/);
      const reader = await connect({ configPath, dataRoot: root, token: async () => running.masterToken, url: `http://127.0.0.1:${port}` });
      expect(reader.mode).to.equal("server");
      try { expect(await reader.call("venue.fixture.list")).to.exist; }
      finally { await reader.close(); }
      expect((await failure(serve(other, port))).message).to.match(/EADDRINUSE/);
    } finally { await Promise.all([running.stop(), running.stop()]); }
    // A failed HTTP binding and a normal shutdown both allow immediate reuse by a launcher.
    const retry = await serve(other, port);
    await retry.stop();
    const restarted = await serve(root, port);
    await restarted.stop();
  });

  it("reserves a stdio-only server through MCP disconnect and permits offline reopening", async () => {
    const entry = new URL("../../src/index.ts", import.meta.url);
    const program = `
      import { bootstrap } from ${JSON.stringify(entry.href)};
      await bootstrap({ http: false, stdio: true, light: { midiNative: null, standby: true } });
    `;
    const proc = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", program], {
      env: { ...process.env, LIGHT_DATA_ROOT: root, LIGHT_CONFIG_PATH: configPath }, stdio: ["pipe", "pipe", "pipe"],
    });
    const ended = once(proc, "exit");
    let stderr = "";
    proc.stderr.on("data", chunk => { stderr += chunk; });
    try {
      const initialized = once(proc.stdout, "data");
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" },
      } }) + "\n");
      await Promise.race([initialized, ended.then(() => { throw new Error("MCP exited before initialization: " + stderr); })]);
      expect((await failure(open())).message).to.match(/CLI/);
      proc.stdin.end();
      expect((await ended)[0], stderr).to.equal(0);
    } finally { proc.kill(); await ended; }
    const cli = await open();
    await cli.close();
  });
});
