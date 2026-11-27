import { expect } from "chai";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertRunDir, clearRunDir, lockRunDir, makeRunDir, refreshTimerCount, removeRunDir, sweepDeadRuns, testRoot, writeNewFile } from "./setup/temp-root.js";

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

  it("sweeps a symlink whose marker is dead, never its target", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    writeFileSync(join(outside, "witness"), "1");
    const dir = run();
    rmSync(dir, { recursive: true });
    symlinkSync(outside, dir, "junction"); // a junction needs no privilege on Windows; ignored elsewhere
    writeFileSync(`${dir}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" }));
    const aged = new Date(Date.now() - 2 * 3600_000);
    utimesSync(`${dir}.owner`, aged, aged);
    sweepDeadRuns(testRoot());
    expect(existsSync(dir) || existsSync(`${dir}.owner`)).to.equal(false);
    expect(existsSync(join(outside, "witness"))).to.equal(true);
    rmSync(outside, { recursive: true, force: true });
  });

  it("reserves a directory for one process at a time, and lets a sequential restart in", function () {
    this.timeout(10_000);
    const dir = run();
    lockRunDir(dir)();
    expect(readdirSync(dir).filter((name) => name.startsWith("server.lock"))).to.deep.equal([]);
    writeFileSync(join(dir, `server.lock.${process.ppid}`), String(process.ppid)); // a live holder (the parent): refused
    expect(() => lockRunDir(dir)).to.throw(/in use by process/);
    expect(readdirSync(dir).filter((name) => name.startsWith("server.lock") && name !== `server.lock.${process.ppid}`)).to.deep.equal([]);
    rmSync(join(dir, `server.lock.${process.ppid}`));
    writeFileSync(join(dir, "server.lock.2147483000"), "2147483000"); // a holder that died
    lockRunDir(dir)();
    expect(readdirSync(dir).filter((name) => name.startsWith("server.lock"))).to.deep.equal([]);
  });

  it("stops refreshing the marker once the run directory is removed", () => {
    const before = refreshTimerCount();
    const dir = run();
    expect(refreshTimerCount()).to.equal(before + 1);
    removeRunDir(dir);
    expect(refreshTimerCount()).to.equal(before);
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

  it("leaves a run directory alone while a live process holds its lock, and sweeps it afterwards", () => {
    const dir = run();
    writeFileSync(`${dir}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" })); // its runner is dead
    writeFileSync(join(dir, `server.lock.${process.ppid}`), String(process.ppid)); // a live server still holds it
    writeFileSync(join(dir, "state"), "1");
    sweepDeadRuns(testRoot());
    expect(existsSync(join(dir, "state"))).to.equal(true);
    rmSync(join(dir, `server.lock.${process.ppid}`));
    sweepDeadRuns(testRoot());
    expect(existsSync(dir)).to.equal(false);
    rmSync(`${dir}.owner`, { force: true }); // a dead run's marker stays for an hour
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
    const result = spawnSync(process.execPath, ["--import=tsx", server], { env: { ...process.env, TMPDIR: dirname(testRoot()), UI_RUN_DIR: mocha, PORT: "19177", UI_ARTNET_PORT: "16877" }, encoding: "utf8", timeout: 30_000 });
    expect(result.status).to.not.equal(0);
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

  it("refuses a root that already existed and that others can write to, without sweeping it", () => {
    const base = mkdtempSync(join(tmpdir(), "root-check-"));
    try {
      const root = join(base, `light-mcp-server-tests-${process.getuid?.() ?? "user"}`);
      mkdirSync(join(root, "mocha-ABCDEF"), { recursive: true });
      writeFileSync(join(root, "mocha-ABCDEF.owner"), JSON.stringify({ pid: 2147483000, started: "x", token: "t" })); // planted: dead pid, valid marker
      chmodSync(root, 0o777);
      const code = `const m = await import(${JSON.stringify(new URL("./setup/temp-root.ts", import.meta.url).href)}); try { m.makeRunDir("mocha"); } catch (e) { console.log(String(e)); }`;
      const out = execFileSync(process.execPath, ["--import=tsx", "--input-type=module", "-e", code], { env: { ...process.env, TMPDIR: base }, encoding: "utf8" });
      expect(out).to.match(/writable by others/);
      expect(existsSync(join(root, "mocha-ABCDEF"))).to.equal(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
