import { expect } from "chai";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRunDir, lockRunDir, makeRunDir, removeRunDir, sweepDeadRuns, testRoot } from "./setup/temp-root.js";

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

  it("reserves a directory for one process at a time, and lets a sequential restart in", () => {
    const dir = run();
    const release = lockRunDir(dir);
    // the holder is this very process, which is alive: another claimant (here a lock written by a live parent) is refused
    release();
    writeFileSync(join(dir, "server.lock"), String(process.ppid));
    expect(() => lockRunDir(dir)).to.throw(/in use by process/);
    rmSync(join(dir, "server.lock"));
    lockRunDir(dir)();
    expect(existsSync(join(dir, "server.lock"))).to.equal(false);
    writeFileSync(join(dir, "server.lock"), "2147483000"); // a holder that died
    lockRunDir(dir)();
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
