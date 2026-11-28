import { expect } from "chai";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { killPid } from "./setup/kill-pid.js";
import { assertRunDir, clearRunDir, lockRunDir, makeRunDir, refreshTimerCount, removeRunDir, socketPath, sweepDeadRuns, testRoot, writeNewFile } from "./setup/temp-root.js";

// the project's temporary root (test/setup/temp-root.ts): what it removes, and what it must never touch
describe("the project's temporary root", () => {
  const made: string[] = [];
  const run = (kind = "tst"): string => {
    const dir = makeRunDir(kind);
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0)) removeRunDir(dir);
  });

  it("makes a run directory with its marker beside it, and removes both", () => {
    const dir = run();
    expect(existsSync(`${dir}.owner`)).to.equal(true);
    removeRunDir(dir);
    expect(existsSync(dir) || existsSync(`${dir}.owner`)).to.equal(false);
  });

  it("does not follow a symlink when a cycle ends: a witness file outside the run survives", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "witness"), "1");
    const dir = run();
    rmSync(dir, { recursive: true });
    symlinkSync(outside, dir, "junction"); // a junction needs no privilege on Windows; ignored elsewhere
    expect(() => clearRunDir(dir)).to.throw(/not a run directory/);
    removeRunDir(dir);
    expect(existsSync(join(outside, "witness"))).to.equal(true);
    rmSync(dir, { force: true }); // the link, and the marker the refused removal left
    rmSync(`${dir}.owner`, { force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("sweeps a symlink whose marker is dead, never its target", async () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "witness"), "1");
    const dir = run();
    rmSync(dir, { recursive: true });
    symlinkSync(outside, dir, "junction"); // a junction needs no privilege on Windows; ignored elsewhere
    writeFileSync(`${dir}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" }));
    const aged = new Date(Date.now() - 2 * 3600_000);
    utimesSync(`${dir}.owner`, aged, aged);
    await sweepDeadRuns(testRoot());
    expect(existsSync(dir) || existsSync(`${dir}.owner`)).to.equal(false);
    expect(existsSync(join(outside, "witness"))).to.equal(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("reserves a directory for one process at a time, and lets a sequential restart in", async function () {
    this.timeout(20_000);
    const dir = run();
    (await lockRunDir(dir))();
    expect(readdirSync(dir)).to.deep.equal([]); // neither lock file nor socket is left
    writeFileSync(join(dir, "server.lock.2147483000"), "2147483000"); // a claimant that died: no socket answers for it
    const child = await holder(dir);
    try {
      await lockRunDir(dir).then(() => expect.fail("a second claimant got a held directory"), (error: Error) => expect(error.message).to.match(/in use by process/));
      expect(readdirSync(dir).filter((name) => name.includes(String(process.pid))), "a refused claimant leaves nothing").to.deep.equal([]);
    } finally {
      killPid(child.pid!, "SIGKILL");
      await once(child, "exit");
    }
    (await lockRunDir(dir))(); // the holder is dead: the next server takes it
  });

  it("stops refreshing the marker once the run directory is removed", () => {
    const before = refreshTimerCount();
    const dir = run();
    expect(refreshTimerCount()).to.equal(before + 1);
    removeRunDir(dir);
    expect(refreshTimerCount()).to.equal(before);
  });

  it("sweeps an interrupted creation (a temporary marker of a dead pid) and leaves a marker-less look-alike alone", async () => {
    const root = testRoot();
    const unique = randomBytes(6).toString("hex"); // not fixed names: two runs may share the root
    const stale = join(root, `tst-${unique.slice(0, 6)}.owner.2147483000.tmp`);
    writeFileSync(stale, "{");
    const decoy = join(root, `tst-${unique.slice(6)}`);
    mkdirSync(decoy);
    await sweepDeadRuns(root);
    expect(existsSync(stale)).to.equal(false);
    expect(existsSync(decoy)).to.equal(true);
    rmSync(decoy, { recursive: true });
  });

  const rootEnv = (): NodeJS.ProcessEnv => ({ ...process.env, TMPDIR: dirname(testRoot()), TEMP: dirname(testRoot()), TMP: dirname(testRoot()) }); // the same root in a child, on any platform

  /** A child that holds the run directory (see lockRunDir) until it is killed. */
  async function holder(dir: string): Promise<ChildProcess> {
    const code = `const m = await import(${JSON.stringify(new URL("./setup/temp-root.ts", import.meta.url).href)}); await m.lockRunDir(${JSON.stringify(dir)}); console.log("locked"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", code], { env: rootEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (data) => { stderr += data; });
    await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => { throw new Error(`the holder exited before it held the directory: ${stderr}`); })]);
    return child;
  }
  const deadRunner = (dir: string): void => writeFileSync(`${dir}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" }));

  it("leaves a run directory alone while a real holder keeps it, and sweeps it once the holder is dead", async function () {
    this.timeout(30_000);
    const dir = run();
    deadRunner(dir);
    writeFileSync(join(dir, "state"), "1");
    const child = await holder(dir);
    try {
      await sweepDeadRuns(testRoot());
      expect(existsSync(join(dir, "state")), "held by a live server").to.equal(true);
    } finally {
      killPid(child.pid!, "SIGKILL");
      await once(child, "exit");
    }
    // POSIX: a killed server leaves its socket file; a named pipe goes with its last holder
    if (process.platform !== "win32") expect(existsSync(socketPath(dir, child.pid!)), "the killed holder leaves its socket file").to.equal(true);
    await sweepDeadRuns(testRoot()); // the kernel freed the socket: it refuses the connection, so nobody holds the directory
    expect(existsSync(dir), "released by the death of its holder").to.equal(false);
    rmSync(`${dir}.owner`, { force: true }); // a dead run's marker stays for an hour
  });

  it("keeps a run directory held by a suspended holder, however long", async function () {
    if (process.platform === "win32") this.skip(); // no SIGSTOP there
    this.timeout(30_000);
    const dir = run();
    deadRunner(dir);
    writeFileSync(join(dir, "state"), "1");
    const child = await holder(dir);
    try {
      expect(killPid(child.pid!, "SIGSTOP"), "the holder is stopped").to.equal(true);
      await sweepDeadRuns(testRoot(), Date.now() + 3 * 3600_000); // the old heartbeat gave up after a minute; the delay is simulated
      expect(existsSync(join(dir, "state")), "held by a suspended server").to.equal(true);
      await lockRunDir(dir).then(() => expect.fail("a second claimant got a suspended holder's directory"), (error: Error) => expect(error.message).to.match(/in use by process/));
    } finally {
      killPid(child.pid!, "SIGCONT");
      killPid(child.pid!, "SIGKILL");
      await once(child, "exit");
    }
    rmSync(`${dir}.owner`, { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it("never removes a run directory that a holder gets while it is being swept", async function () {
    this.timeout(60_000);
    for (let round = 0; round < 12; round++) {
      const dir = run();
      deadRunner(dir);
      writeFileSync(join(dir, "state"), "1");
      const claim = holder(dir).then((child) => ({ child }), (error: Error) => ({ error })); // a server that starts while the sweep goes on
      await new Promise((wake) => setTimeout(wake, round * 25));
      await sweepDeadRuns(testRoot());
      const outcome = await claim;
      if ("child" in outcome) {
        try {
          await sweepDeadRuns(testRoot());
          expect(existsSync(join(dir, "state")), `round ${round}: a holder that holds the directory must still have it`).to.equal(true);
        } finally {
          killPid(outcome.child.pid!, "SIGKILL");
          await once(outcome.child, "exit");
        }
      }
      rmSync(`${dir}.owner`, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never enters a symlink to sweep it: a lock file and a plain file named like a socket in its target survive", async () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "server.lock.42"), "42");
    writeFileSync(join(outside, "s42"), "plain"); // what the old sweep removed on a refused connection
    const dir = run();
    rmSync(dir, { recursive: true });
    symlinkSync(outside, dir, "junction");
    deadRunner(dir);
    await sweepDeadRuns(testRoot());
    expect(existsSync(dir), "the link is removed").to.equal(false);
    expect(readdirSync(outside).sort()).to.deep.equal(["s42", "server.lock.42"]);
    rmSync(`${dir}.owner`, { force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("does not take a plain file, or a socket of someone else, for a holder's socket", async function () {
    if (process.platform === "win32") this.skip(); // a pipe has no file type to check
    const dir = run();
    deadRunner(dir);
    writeFileSync(join(dir, `server.lock.${process.ppid}`), String(process.ppid));
    writeFileSync(socketPath(dir, process.ppid), "not a socket"); // connecting to it fails with ENOTSOCK, which counts as held
    await sweepDeadRuns(testRoot());
    expect(existsSync(dir)).to.equal(false);
    rmSync(`${dir}.owner`, { force: true });
  });

  it("does not let a recycled pid hold a run directory: a live pid that listens nowhere holds nothing", async () => {
    const dir = run();
    deadRunner(dir);
    writeFileSync(join(dir, `server.lock.${process.ppid}`), String(process.ppid)); // a live pid, but it never held this directory
    await sweepDeadRuns(testRoot());
    expect(existsSync(dir)).to.equal(false);
    rmSync(`${dir}.owner`, { force: true });
  });

  it("names the socket in the run directory, and refuses a path too long for a Unix socket", () => {
    if (process.platform === "win32") {
      expect(socketPath(join(tmpdir(), "ui-AbCdEf"), 4242)).to.match(/^\\\\\.\\pipe\\/); // a pipe name, whatever the length
      return;
    }
    expect(socketPath(join(tmpdir(), "ui-AbCdEf"), 4242, 10_000)).to.equal(join(tmpdir(), "ui-AbCdEf", "s4242"));
    expect(() => socketPath(join("/", "x".repeat(120), "ui-AbCdEf"), 4242)).to.throw(/too long for a Unix socket.*shorter TMPDIR/);
  });

  it("only takes a run directory of the asked kind", () => {
    const mocha = run("mocha");
    expect(() => assertRunDir(mocha, "ui")).to.throw(/not a ui run directory/);
    expect(assertRunDir(mocha, "mocha")).to.equal(mocha);
  });

  it("does not let a UI server empty a mocha run directory handed to it as UI_RUN_DIR", () => {
    const mocha = run("mocha");
    mkdirSync(join(mocha, "data"));
    writeFileSync(join(mocha, "config.json"), "{}");
    const server = fileURLToPath(new URL("./ui/server.ts", import.meta.url));
    const result = spawnSync(process.execPath, ["--import=tsx", server], { env: { ...rootEnv(), UI_RUN_DIR: mocha, PORT: "19177", UI_ARTNET_PORT: "16877" }, encoding: "utf8", timeout: 30_000 });
    expect(result.error, "the server did not time out or fail to start").to.equal(undefined);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/not a ui run directory/);
    expect(existsSync(join(mocha, "data")) && existsSync(join(mocha, "config.json"))).to.equal(true);
  });

  it("does not let a refused second UI server touch what the holder of the directory uses", async function () {
    this.timeout(60_000);
    const dir = run("ui");
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "config.json"), "{}");
    const child = await holder(dir);
    try {
      const server = fileURLToPath(new URL("./ui/server.ts", import.meta.url));
      const result = spawnSync(process.execPath, ["--import=tsx", server], { env: { ...rootEnv(), UI_RUN_DIR: dir, PORT: "19178", UI_ARTNET_PORT: "16878" }, encoding: "utf8", timeout: 30_000 });
      expect(result.error, "the server did not time out or fail to start").to.equal(undefined);
      expect(result.status).to.not.equal(0);
      expect(result.stderr).to.match(/in use by process/);
      expect(existsSync(join(dir, "data")) && existsSync(join(dir, "config.json")), "the holder's data and config").to.equal(true);
    } finally {
      killPid(child.pid!, "SIGKILL");
      await once(child, "exit");
    }
  });

  it("writes a file only when it does not exist yet, and removes only what it created", () => {
    const dir = run();
    const taken = join(dir, "taken.wav");
    writeFileSync(taken, "mine");
    expect(() => writeNewFile(taken, "other")).to.throw(/EEXIST/);
    expect(readFileSync(taken, "utf8")).to.equal("mine");
    const fresh = join(dir, "fresh.wav");
    const remove = writeNewFile(fresh, "new");
    expect(readFileSync(fresh, "utf8")).to.equal("new");
    remove();
    expect(existsSync(fresh)).to.equal(false);
  });

  it("refuses a root that already existed and that others can write to, without sweeping it", function () {
    if (process.getuid === undefined) this.skip(); // permission bits are a POSIX matter
    const base = mkdtempSync(join(tmpdir(), "root-check-"));
    try {
      const root = join(base, `light-mcp-server-tests-${process.getuid()}`);
      mkdirSync(join(root, "mocha-ABCDEF"), { recursive: true });
      writeFileSync(join(root, "mocha-ABCDEF.owner"), JSON.stringify({ pid: 2147483000, started: "x", token: "t" })); // planted: dead pid, valid marker
      chmodSync(root, 0o777);
      const code = `const m = await import(${JSON.stringify(new URL("./setup/temp-root.ts", import.meta.url).href)}); try { m.makeRunDir("mocha"); } catch (e) { console.log(String(e)); }`;
      const out = execFileSync(process.execPath, ["--import=tsx", "--input-type=module", "-e", code], { env: { ...process.env, TMPDIR: base, TEMP: base, TMP: base }, encoding: "utf8" });
      expect(out).to.match(/writable by others/);
      expect(out).to.match(/move it aside/); // and says what to do
      expect(existsSync(join(root, "mocha-ABCDEF"))).to.equal(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("repairs the mode of a root it has just made when an umask took the owner's rights", function () {
    if (process.getuid === undefined) this.skip();
    const base = mkdtempSync(join(tmpdir(), "root-umask-"));
    try {
      const code = `const m = await import(${JSON.stringify(new URL("./setup/temp-root.ts", import.meta.url).href)}); const before = process.umask(0o777); m.testRoot(); process.umask(before); console.log(m.makeRunDir("mocha"));`;
      const out = execFileSync(process.execPath, ["--import=tsx", "--input-type=module", "-e", code], { env: { ...process.env, TMPDIR: base, TEMP: base, TMP: base }, encoding: "utf8" });
      expect(out.trim()).to.match(/mocha-[A-Za-z0-9]{6}$/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("removes the file it created when writing it fails", () => {
    const file = join(run(), "half.wav");
    expect(() => writeNewFile(file, {} as unknown as string)).to.throw();
    expect(existsSync(file)).to.equal(false);
  });

  it("never signals a pid that is not a process (0 would be the whole process group)", () => {
    const sent: number[] = [];
    for (const pid of [0, 1, -1, Number.NaN, 1.5]) expect(killPid(pid, "SIGKILL", (target) => sent.push(target)), String(pid)).to.equal(false);
    expect(sent).to.deep.equal([]);
    expect(killPid(4242, "SIGKILL", (target) => sent.push(target))).to.equal(true);
    expect(sent).to.deep.equal([4242]);
  });
});
