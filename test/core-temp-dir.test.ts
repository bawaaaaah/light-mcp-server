import { expect } from "chai";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// the cleanup of the mocha setup (test/setup/temp-dir.ts): a small child loads it, makes files, keeps a grandchild writing
// into its temporary directory, and is interrupted; the project's temporary root must then hold no run directory
const setup = new URL("./setup/temp-dir.ts", import.meta.url).href;
const program = `
  import ${JSON.stringify(setup)};
  import { spawn } from "node:child_process";
  import { mkdtempSync, writeFileSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  writeFileSync(join(mkdtempSync(join(tmpdir(), "x-")), "f"), "1");
  spawn(process.execPath, ["-e", "const fs=require('fs'),p=require('path');setTimeout(()=>process.exit(0),4000);setInterval(()=>fs.writeFileSync(p.join(process.env.TMPDIR,'w'+Date.now()),'x'),20)"], { stdio: "ignore" });
  console.log("ready");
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
    base = mkdtempSync(join(tmpdir(), "setup-check-"));
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true });
  });

  async function start(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["--import=tsx", "--input-type=module", "-e", program], { env: { ...process.env, TMPDIR: base }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => { throw new Error(`child exited at start: ${stderr}`); })]);
    await new Promise((resolve) => setTimeout(resolve, 200)); // the grandchild is writing
    return child;
  }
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
    });
  }

  it("leaves a killed run for the next one to sweep, and only runs that carry a marker of a dead pid", async () => {
    const first = await start();
    first.kill("SIGKILL");
    await once(first, "exit");
    const decoy = join(base, rootName, "mocha-ABCDEF"); // same shape, no marker: not ours
    mkdirSync(decoy);
    writeFileSync(join(decoy, "keep"), "1");
    expect(runs()).to.have.length(2);
    expect(entries().filter((name) => name.endsWith(".owner"))).to.have.length(1); // the killed run only
    const second = await start();
    expect(runs().filter((name) => name !== "mocha-ABCDEF")).to.have.length(1); // only the second run is left besides the decoy
    expect(existsSync(join(decoy, "keep"))).to.equal(true);
    second.kill("SIGTERM");
    await once(second, "exit");
    expect(runs()).to.deep.equal(["mocha-ABCDEF"]);
    expect(entries().filter((name) => name.endsWith(".owner"))).to.have.length(1); // the killed run's marker is gone, the second's stays
  });
});
