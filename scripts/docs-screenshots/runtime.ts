/**
 * Everything the documentation run starts and stops: the real server (a child process on free ports and a throwaway data
 * folder), the simulated Art-Net node, and the checks made before anything starts. One `Runtime` owns them all so a single
 * cleanup (also run on Ctrl-C) removes every process and file the run made.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { makeRunDir, removeRunDir, sweepDeadRuns, testRoot } from "../../test/setup/temp-root.js";
import { ArtNetSimulator } from "./simulator.js";

export const REPO = new URL("../../", import.meta.url).pathname;
export const NODE_ADDRESS = "127.0.0.2";
export const TOKEN = "docs-token";

/**
 * The Chromium to drive: DOCS_CHROMIUM when set, else the one Playwright expects for its own version, else the one
 * installed system-wide (/opt/pw-browsers/chromium). Nothing is installed.
 */
export function chromiumPath(): string {
  const candidates = [process.env.DOCS_CHROMIUM, chromium.executablePath(), "/opt/pw-browsers/chromium"].filter((c): c is string => !!c);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`No Chromium found (looked at ${candidates.join(", ")}). The documentation run uses the Chromium already installed: do not run « playwright install »; set DOCS_CHROMIUM to its executable.`);
  return found;
}

/** Fails at once, with what to do, when something the run needs is missing. */
export function checkPrerequisites(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 6)) throw new Error(`Node 22.6 or later is needed (this is ${process.version})`);
  chromiumPath();
  if (!existsSync(join(REPO, "node_modules", ".bin", "tsx"))) throw new Error("Dependencies are missing: run `npm ci` first");
  if (!existsSync(join(REPO, "web", "dist", "index.html"))) throw new Error("The web interface is not built: run `npm run build -w web` first");
}

async function freeTcpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** A UDP port free on both loopback addresses: the server binds the first, the simulated node the second. */
async function freeUdpPort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const first = createSocket("udp4");
    const port = await new Promise<number>((resolve, reject) => {
      first.once("error", reject);
      first.bind(0, "127.0.0.1", () => resolve(first.address().port));
    });
    const second = createSocket("udp4");
    const ok = await new Promise<boolean>((resolve) => {
      second.once("error", () => resolve(false));
      second.bind(port, NODE_ADDRESS, () => resolve(true));
    });
    await Promise.all([new Promise<void>((resolve) => first.close(() => resolve())), new Promise<void>((resolve) => { try { second.close(() => resolve()); } catch { resolve(); } })]);
    if (ok) return port;
  }
  throw new Error("No free UDP port found on 127.0.0.1 and 127.0.0.2");
}

export class Runtime {
  readonly dir: string;
  httpPort = 0;
  artnetPort = 0;
  node?: ArtNetSimulator;
  private server?: ChildProcess;
  private output = "";
  private closed = false;
  private readonly onSignal = (signal: NodeJS.Signals): void => {
    void this.close().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };

  constructor() {
    sweepDeadRuns(testRoot());
    this.dir = makeRunDir("docs");
    // every way out removes the folder: an exit handler for what escapes, signal handlers for Ctrl-C and kill
    process.on("exit", () => { try { this.killServer("SIGKILL"); removeRunDir(this.dir); } catch { /* an exit is no place to fail */ } });
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
  }

  get baseUrl(): string { return `http://127.0.0.1:${this.httpPort}`; }
  get logTail(): string { return this.output.split("\n").slice(-25).join("\n"); }

  /** Starts the simulated node, then the real server routed to it. */
  async start(fixturesDir: string): Promise<void> {
    this.httpPort = await freeTcpPort();
    this.artnetPort = await freeUdpPort();
    const data = join(this.dir, "data");
    mkdirSync(join(data, "fixtures"), { recursive: true });
    for (const file of readdirSync(fixturesDir)) if (file.endsWith(".qxf")) copyFileSync(join(fixturesDir, file), join(data, "fixtures", file));
    const config = {
      version: 1,
      server: { authToken: TOKEN },
      plugins: {
        light: {
          universes: 2,
          discovery: true,
          osc: { enabled: false },
          os2l: { enabled: false, advertise: false },
          output: { bindAddress: "127.0.0.1", artnetPort: this.artnetPort, sourceName: "Docs run", routes: [{ universe: 1, artnet: { portAddress: 0, send: "auto" } }] },
          midi: { active: "local", profiles: { local: { inputs: [], rtp: { enabled: false } } } },
        },
      },
    };
    writeFileSync(join(this.dir, "config.json"), JSON.stringify(config));
    this.node = new ArtNetSimulator({ address: NODE_ADDRESS, port: this.artnetPort, portAddress: 0, shortName: "Sim node", longName: "Simulated Art-Net node (documentation run)", refreshMs: 150 });
    await this.node.start();
    const env = { ...process.env, LIGHT_DATA_ROOT: data, LIGHT_CONFIG_PATH: join(this.dir, "config.json") };
    this.server = spawn(join(REPO, "node_modules", ".bin", "tsx"), ["src/cli/main.ts", "serve", "--port", String(this.httpPort), "--host", "127.0.0.1"], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"], detached: true }); // its own process group: tsx starts the real server as a child, a kill must reach both
    const collect = (chunk: Buffer): void => { this.output += chunk.toString(); };
    this.server.stdout?.on("data", collect);
    this.server.stderr?.on("data", collect);
    const exited = new Promise<never>((_, reject) => this.server?.once("exit", (code) => reject(new Error(`The server exited early (code ${code}):\n${this.logTail}`))));
    await Promise.race([this.waitHealthy(), exited]);
  }

  private async waitHealthy(): Promise<void> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && this.server?.exitCode === null) {
      try {
        const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return;
      } catch { /* not listening yet */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`The server did not become healthy (60 s limit):\n${this.logTail}`);
  }

  private killServer(signal: NodeJS.Signals): void {
    if (this.server?.pid !== undefined && this.server.exitCode === null) {
      try { process.kill(-this.server.pid, signal); } catch { this.server.kill(signal); }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    process.off("SIGINT", this.onSignal);
    process.off("SIGTERM", this.onSignal);
    if (this.server && this.server.exitCode === null) {
      const done = new Promise<void>((resolve) => this.server?.once("exit", () => resolve()));
      this.killServer("SIGTERM");
      const timer = setTimeout(() => this.killServer("SIGKILL"), 8000);
      await done;
      clearTimeout(timer);
    }
    try { await this.node?.stop(); } finally { removeRunDir(this.dir); }
  }
}
