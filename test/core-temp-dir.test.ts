import { expect } from "chai";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { descendantsOf, killPid } from "./setup/kill-pid.js";

// resolved, not a path under this checkout: a worktree has no node_modules of its own
const mochaBin = createRequire(import.meta.url).resolve("mocha/bin/mocha.js");

// the cleanup of the mocha setup (test/setup/temp-dir.ts): a small child loads it, makes files, keeps a grandchild writing
// into its temporary directory, and is interrupted; the project's temporary root must then hold no run directory
const setup = new URL("./setup/temp-dir.ts", import.meta.url).href;
const workerProgram = `import ${JSON.stringify(setup)}; console.log("worker"); setInterval(() => {}, 1000);`;
const program = `
  import ${JSON.stringify(setup)};
  import { spawn } from "node:child_process";
  import { mkdtempSync, writeFileSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  writeFileSync(join(mkdtempSync(join(tmpdir(), "x-")), "f"), "1");
  // a grandchild that outlives its directory unless it is killed: it keeps going when a write fails
  const grandchild = spawn(process.execPath, ["-e", "const fs=require('fs'),p=require('path');setTimeout(()=>process.exit(0),8000);setInterval(()=>{try{fs.mkdirSync(process.env.TMPDIR,{recursive:true});fs.writeFileSync(p.join(process.env.TMPDIR,'w'+Date.now()),'x')}catch{}},20)"], { stdio: "ignore" });
  if (process.env.EXTRA_LISTENER) process.on("SIGTERM", () => {}); // another listener that never exits
  let worker = "";
  if (process.env.SPAWN_WORKER) { // a mocha worker: it inherits this process's TMPDIR, a run of the root
    const w = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", ${JSON.stringify(workerProgram)}], { stdio: ["ignore", "pipe", "ignore"], env: process.env });
    await new Promise((resolve) => w.stdout.once("data", resolve));
    worker = " " + w.pid;
  }
  console.log("ready " + grandchild.pid + worker);
  setInterval(() => {}, 1000);
`;
const rootName = `light-mcp-server-tests-${process.getuid?.() ?? "user"}`;

describe("the temporary directory of the mocha setup", function () {
  this.timeout(30_000);
  let base: string;
  const children: ChildProcess[] = [];

  before(function () {
    if (process.platform === "win32") this.skip(); // the setup cannot kill children there
  });
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "sc-"));
  });
  let pidsDir: string | undefined;
  afterEach(() => {
    // the workers first (killing the launcher alone leaves them and their children running, and a worker still starting could
    // publish after the last look), then the launcher
    for (const child of children.splice(0)) {
      for (const pid of descendantsOf(child.pid!) ?? []) killPid(pid, "SIGKILL");
      child.kill("SIGKILL");
    }
    // the pids the workers published, read again here: when the test failed before it tracked them (one worker only was up
    // in time), they would otherwise keep running for ever. Only published names (no leading dot); a file that went away or
    // was half written must not stop the others (a bad read gives 0 or NaN, which killPid refuses).
    if (pidsDir) {
      for (const name of readdirSync(pidsDir).filter((entry) => !entry.startsWith("."))) {
        try {
          killPid(Number(readFileSync(join(pidsDir, name), "utf8")), "SIGKILL");
        } catch {
          // gone already
        }
      }
      pidsDir = undefined;
    }
    for (const pid of grandchildren.splice(0)) killPid(pid, "SIGKILL"); // a fallback: the setup is what must have killed them
    rmSync(base, { recursive: true, force: true });
  });

  const grandchildren: number[] = [];
  /** Remembers a pid for the cleanup, only if it is one: a bad read (0, NaN) must never become a kill of a process group. */
  function track(pid: number): void {
    expect(Number.isInteger(pid) && pid > 1, `a process id, got ${pid}`).to.equal(true);
    grandchildren.push(pid);
  }
  async function start(extra: NodeJS.ProcessEnv = {}): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", program], { env: { ...process.env, TMPDIR: base, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (data) => { stderr += data; });
    const [chunk] = (await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => { throw new Error(`child exited at start: ${stderr}`); })])) as [Buffer];
    const ids = /ready (\d+)(?: (\d+))?/.exec(String(chunk));
    track(Number(ids?.[1]));
    if (ids?.[2]) track(Number(ids[2])); // the worker, killed with the others at the end
    await new Promise((resolve) => setTimeout(resolve, 200)); // the grandchild is writing
    return child;
  }
  const alive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const entries = (): string[] => (existsSync(join(base, rootName)) ? readdirSync(join(base, rootName)) : []);
  const runs = (): string[] => entries().filter((name) => !name.endsWith(".owner")); // the markers stay until the next run sweeps them

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it(`removes the run directory, with a child still writing, on ${signal}`, async () => {
      const child = await start();
      expect(runs()).to.have.length(1);
      child.kill(signal);
      await once(child, "exit");
      await new Promise((resolve) => setTimeout(resolve, 600)); // a surviving writer would have recreated files by now
      expect(runs()).to.deep.equal([]);
      expect(alive(grandchildren[0]!), "the grandchild is killed by the setup").to.equal(false);
    });
  }

  it("still exits, after 2 s, when another listener of the signal never does", async () => {
    const child = await start({ EXTRA_LISTENER: "1" });
    const started = Date.now();
    child.kill("SIGTERM");
    await once(child, "exit");
    expect(Date.now() - started).to.be.within(1500, 6000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(runs()).to.deep.equal([]);
    expect(alive(grandchildren[0]!)).to.equal(false);
  });

  it("leaves a killed run for the next start to sweep once it is old, and only runs that carry a marker", async () => {
    const first = await start();
    first.kill("SIGKILL");
    await once(first, "exit");
    killPid(grandchildren[0]!, "SIGKILL"); // the survivor of a SIGKILLed parent: it would recreate the directory the sweep removes
    const decoy = join(base, rootName, "mocha-ABCDEF"); // same shape, no marker: not ours
    mkdirSync(decoy);
    writeFileSync(join(decoy, "keep"), "1");
    expect(runs()).to.have.length(2);
    const killed = entries().find((name) => name.endsWith(".owner"))!;
    const second = await start();
    expect(runs().filter((name) => name !== "mocha-ABCDEF"), "dead for less than an hour: kept, with the second run").to.have.length(2);
    second.kill("SIGTERM");
    await once(second, "exit");
    const aged = new Date(Date.now() - 2 * 3600_000);
    utimesSync(join(base, rootName, killed), aged, aged); // an hour has passed since the killed run began
    const third = await start();
    expect(runs().filter((name) => name !== "mocha-ABCDEF"), "only the third run is left besides the decoy").to.have.length(1);
    expect(entries().includes(killed), "the killed run and its marker").to.equal(false);
    expect(existsSync(join(decoy, "keep"))).to.equal(true);
    third.kill("SIGTERM");
    await once(third, "exit");
  });

  it("does not sweep the run of a live worker with the run of its dead coordinator", async () => {
    const coordinator = await start({ SPAWN_WORKER: "1" });
    const owners = (): number[] => entries().filter((name) => name.endsWith(".owner")).map((name) => (JSON.parse(readFileSync(join(base, rootName, name), "utf8")) as { pid: number }).pid);
    expect(runs(), "the coordinator's run and the worker's, side by side under the root").to.have.length(2);
    coordinator.kill("SIGKILL");
    await once(coordinator, "exit");
    killPid(grandchildren[0]!, "SIGKILL"); // its writer
    const worker = grandchildren[1]!;
    const dead = entries().find((name) => name.endsWith(".owner") && (JSON.parse(readFileSync(join(base, rootName, name), "utf8")) as { pid: number }).pid === coordinator.pid)!;
    const aged = new Date(Date.now() - 2 * 3600_000);
    utimesSync(join(base, rootName, dead), aged, aged); // an hour has passed since the coordinator began
    const next = await start(); // its start sweeps
    expect(existsSync(join(base, rootName, dead.slice(0, -".owner".length))), "the dead coordinator's run").to.equal(false);
    expect(owners().includes(worker), "the live worker's run is still there").to.equal(true);
    expect(runs(), "the worker's run and the new one").to.have.length(2);
    next.kill("SIGTERM");
    await once(next, "exit");
  });

  // The watch runs watch only the fixtures (`--watch-files`): by default mocha watches the whole working directory, and in a
  // checkout with many files (docs, web, other worktrees) chokidar runs out of file descriptors (EMFILE) before any cycle runs.
  it("sweeps again at the second cycle of a `mocha --watch`", async function () {
    this.timeout(60_000);
    const mocha = mochaBin;
    const rootDir = join(base, rootName);
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const deadRun = (name: string): string => {
      const dir = join(rootDir, name);
      mkdirSync(dir);
      writeFileSync(`${dir}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" }));
      const aged = new Date(Date.now() - 2 * 3600_000);
      utimesSync(`${dir}.owner`, aged, aged);
      return dir;
    };
    const first = deadRun("mocha-FIRST1");
    const launcher = spawn(process.execPath, [mocha, "--watch", "--watch-files", "test/fixtures/temp-dir-watch*.ts", "test/fixtures/temp-dir-watch.ts"], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, TMPDIR: base }, stdio: ["pipe", "pipe", "pipe"] });
    children.push(launcher);
    let out = "";
    launcher.stdout!.on("data", (data) => { out += data; });
    const passes = (): number => (out.match(/1 passing/g) ?? []).length;
    const until = async (condition: () => boolean): Promise<boolean> => {
      for (let i = 0; i < 400 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      return condition();
    };
    expect(await until(() => passes() === 1), `the first cycle ran: ${out}`).to.equal(true);
    expect(existsSync(first), "swept before the first cycle").to.equal(false);
    const second = deadRun("mocha-SECND2");
    launcher.stdin!.write("rs\n");
    expect(await until(() => passes() === 2), "the second cycle ran").to.equal(true);
    expect(existsSync(second), "swept at the second cycle").to.equal(false);
  });

  it("sweeps at the second cycle of a `mocha --parallel --watch` too (the workers' hook, on the common root)", async function () {
    this.timeout(90_000);
    const mocha = mochaBin;
    const rootDir = join(base, rootName);
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const launcher = spawn(process.execPath, [mocha, "--parallel", "--jobs", "2", "--watch", "--watch-files", "test/fixtures/temp-dir-watch*.ts", "test/fixtures/temp-dir-watch.ts", "test/fixtures/temp-dir-watch-b.ts"], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, TMPDIR: base }, stdio: ["pipe", "pipe", "pipe"] });
    children.push(launcher);
    let out = "";
    launcher.stdout!.on("data", (data) => { out += data; });
    const passes = (): number => (out.match(/2 passing/g) ?? []).length;
    const until = async (condition: () => boolean): Promise<boolean> => {
      for (let i = 0; i < 600 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      return condition();
    };
    expect(await until(() => passes() === 1), `the first cycle ran: ${out}`).to.equal(true);
    const late = join(rootDir, "mocha-LATE1");
    mkdirSync(late);
    writeFileSync(`${late}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" }));
    const aged = new Date(Date.now() - 2 * 3600_000);
    utimesSync(`${late}.owner`, aged, aged);
    launcher.stdin!.write("rs\n");
    expect(await until(() => passes() === 2), `the second cycle ran: ${out}`).to.equal(true);
    expect(existsSync(late), "swept at the second cycle").to.equal(false);
  });

  it("leaves nothing after SIGINT on a real `mocha --parallel` run whose workers started a child", async function () {
    this.timeout(60_000);
    const pids = join(base, "pids");
    mkdirSync(pids);
    pidsDir = pids;
    // a dead run left in the root by an earlier coordinator: swept by the coordinator of this run at its start
    const staleRun = join(base, rootName, "mocha-ZZZZZZ");
    mkdirSync(staleRun, { recursive: true, mode: 0o700 });
    writeFileSync(`${staleRun}.owner`, JSON.stringify({ pid: 2147483000, started: "x", token: "t" }));
    const aged = new Date(Date.now() - 2 * 3600_000);
    utimesSync(`${staleRun}.owner`, aged, aged);
    const mocha = mochaBin;
    const launcher = spawn(process.execPath, [mocha, "--parallel", "--jobs", "2", "--timeout", "60000", "test/fixtures/temp-dir-parallel-a.ts", "test/fixtures/temp-dir-parallel-b.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, TMPDIR: base, PIDS_DIR: pids }, stdio: "ignore",
    });
    children.push(launcher);
    const deadline = Date.now() + 45_000; // one deadline for every wait of the test
    const until = async (condition: () => boolean): Promise<boolean> => {
      while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      return condition();
    };
    const published = (): string[] => readdirSync(pids).filter((name) => !name.startsWith(".")); // published whole, by rename
    expect(await until(() => published().length === 2), "both workers published the pid of their child").to.equal(true);
    for (const name of published()) track(Number(readFileSync(join(pids, name), "utf8")));
    const started = [...grandchildren];
    expect(started.filter(alive), "the children are alive just before the signal").to.deep.equal(started);
    expect(runs().length, "the workers and the coordinator each have a run directory").to.be.greaterThan(0);
    expect(existsSync(staleRun), "swept by the coordinator").to.equal(false);
    launcher.kill("SIGINT");
    await once(launcher, "exit");
    expect(await until(() => started.every((pid) => !alive(pid)) && runs().length === 0), `children still alive: ${JSON.stringify(started.filter(alive))}, run directories: ${JSON.stringify(runs())}`).to.equal(true);
  });
});
