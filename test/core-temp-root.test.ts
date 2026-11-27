import { expect } from "chai";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRunDir, lockRunDir, makeRunDir, refreshTimerCount, removeRunDir, sweepDeadRuns, testRoot } from "./setup/temp-root.js";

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
    symlinkSync(outside, dir);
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
    symlinkSync(outside, dir);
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
});
