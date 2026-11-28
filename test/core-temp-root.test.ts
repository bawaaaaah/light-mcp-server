import { expect } from "chai";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { killPid } from "./setup/kill-pid.js";
import { assertRunDir, clearRunDir, makeRunDir, removeRunDir, sweepDeadRuns, testRoot, writeNewFile } from "./setup/temp-root.js";

// the project's temporary root (test/setup/temp-root.ts): what it removes, and what it must never touch
describe("the project's temporary root", () => {
  const made: string[] = [];
  const run = (kind = "tst"): string => {
    const dir = makeRunDir(kind);
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0)) {
      removeRunDir(dir);
      rmSync(`${dir}.owner`, { force: true }); // also when the removal was refused (a link)
    }
  });
  const DEAD = 2147483000; // a pid no process has
  /** Marks `dir` as the run of `pid`, begun `ageMs` ago. */
  function setOwner(dir: string, pid: number, ageMs: number): void {
    writeFileSync(`${dir}.owner`, JSON.stringify({ pid, started: "x", token: "t" }));
    const at = new Date(Date.now() - ageMs);
    utimesSync(`${dir}.owner`, at, at);
  }
  const HOUR = 3600_000;
  const rootEnv = (): NodeJS.ProcessEnv => ({ ...process.env, TMPDIR: dirname(testRoot()), TEMP: dirname(testRoot()), TMP: dirname(testRoot()) }); // the same root in a child, on any platform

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

  it("keeps the run of a dead pid for an hour, then removes it", () => {
    const young = run();
    setOwner(young, DEAD, HOUR - 60_000);
    sweepDeadRuns(testRoot());
    expect(existsSync(young), "dead for less than an hour").to.equal(true);
    const old = run();
    setOwner(old, DEAD, HOUR + 60_000);
    sweepDeadRuns(testRoot());
    expect(existsSync(old) || existsSync(`${old}.owner`), "dead for more than an hour").to.equal(false);
    expect(existsSync(young), "the young one is still there").to.equal(true);
  });

  it("never removes the run of a live pid, however old", () => {
    const dir = run();
    setOwner(dir, process.pid, 5 * HOUR);
    sweepDeadRuns(testRoot());
    expect(existsSync(dir)).to.equal(true);
  });

  it("removes a link of a dead run, never its target", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "witness"), "1");
    const dir = run();
    rmSync(dir, { recursive: true });
    symlinkSync(outside, dir, "junction"); // a junction needs no privilege on Windows; ignored elsewhere
    setOwner(dir, DEAD, 2 * HOUR);
    sweepDeadRuns(testRoot());
    expect(existsSync(dir) || existsSync(`${dir}.owner`), "the link and its marker").to.equal(false);
    expect(existsSync(join(outside, "witness")), "the target").to.equal(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("sweeps an interrupted creation (a temporary marker of a dead pid) and leaves a marker-less look-alike alone", () => {
    const root = testRoot();
    const unique = randomBytes(6).toString("hex"); // not fixed names: two runs may share the root
    const stale = join(root, `tst-${unique.slice(0, 6)}.owner.2147483000.tmp`);
    writeFileSync(stale, "{");
    const decoy = join(root, `tst-${unique.slice(6)}`);
    mkdirSync(decoy);
    sweepDeadRuns(root);
    expect(existsSync(stale)).to.equal(false);
    expect(existsSync(decoy)).to.equal(true);
    rmSync(decoy, { recursive: true });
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
