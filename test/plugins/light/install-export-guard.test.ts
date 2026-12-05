import { expect } from "chai";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInstallation } from "../../../src/cli/install.js";
import { CliError, type Caller } from "../../../src/cli/client.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { OneTimeTokens } from "../../../src/core/one-time-tokens.js";
import { ActivityLog } from "../../../src/plugins/light/activity.js";
import { registerDownloadCommands, type PreparedDownload } from "../../../src/plugins/light/commands/download-commands.js";
import { registerInstallCommands } from "../../../src/plugins/light/commands/install-commands.js";
import { openApiDocument } from "../../../src/plugins/light/commands/openapi.js";
import { CommandRegistry, type CommandError, type CommandContext, type CommandEvent, type Origin } from "../../../src/plugins/light/commands/registry.js";
import { installDigest, packInstall } from "../../../src/plugins/light/data/install-archive.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { wireActivity } from "../../../src/plugins/light/wiring/activity-wiring.js";

const SENTINEL = "sentinel-password-never-logged";
const KEY = "secrets/master.json";

/**
 * `install.export` carries the secrets and `install.apply` can set them (docs/specs/data-cli-sdk.md, « Transfert »):
 * never from an AI client. Every export is written in the activity log, never with its password.
 */
describe("installation transfer guards", () => {
  let reg: CommandRegistry;
  let events: CommandEvent[];
  let machineWrites: string[];
  const bytes = Buffer.from('"example-secret"');
  beforeEach(() => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-export-guard-")), "data");
    mkdirSync(dataRoot, { recursive: true });
    reg = new CommandRegistry();
    events = [];
    machineWrites = [];
    reg.onCommand((e) => events.push(e));
    wireActivity(reg, new ActivityLog(), () => undefined);
    const item = { key: KEY, kind: "secret" as const, label: "secret", paths: [KEY], dependencies: [], digest: installDigest([KEY], () => bytes) };
    registerInstallCommands(reg, {
      dataRoot, current: () => ({ show: "live", venue: "stage" }), flush() {}, reload: () => Promise.resolve(),
      machine: () => ({
        snapshot: () => ({ items: [item], files: new Map([[KEY, bytes]]) }),
        prepare: (files) => ({ warnings: [], apply: () => Promise.resolve(void machineWrites.push(...files.keys())), rollback: () => Promise.resolve() }),
      }),
    });
    registerDownloadCommands(reg, { tokens: new OneTimeTokens<PreparedDownload>(30_000), validForMs: 30_000, basePath: "/d/", dataRoot, archive: () => ({ bytes: new Uint8Array(), name: "x" }), schedule: () => undefined });
  });

  const ctx = (origin: Origin): CommandContext => ({ origin, can: () => true, who: "operator" });
  const refusal = async (promise: Promise<unknown>): Promise<CommandError> => {
    try { await promise; } catch (error) { return error as CommandError; }
    throw new Error("expected a refusal");
  };
  const log = async () => (await reg.invoke("activity.list", {}, ctx("ui"))) as { name: string; who?: string; origin: string; ok: boolean }[];

  it("is refused from an AI client, directly and through a download link", async () => {
    expect((await refusal(reg.invoke("install.export", { selected: [KEY] }, ctx("mcp")))).code).to.equal("forbidden");
    expect((await refusal(reg.invoke("export.download", { kind: "installation", args: { selected: [KEY] } }, ctx("mcp")))).code).to.equal("forbidden");
  });

  /** An archive that would replace the destination's master token. */
  const tokenArchive = async () => {
    const chosen = Buffer.from('"chosen-by-the-caller"');
    const item = { key: KEY, kind: "secret" as const, label: "secret", paths: [KEY], dependencies: [], digest: installDigest([KEY], () => chosen) };
    return Buffer.from(await packInstall([item], [KEY], () => chosen)).toString("base64");
  };

  it("never lets an AI client import, so never set the master token", async () => {
    const args = { archive: await tokenArchive(), selected: [KEY], importSecrets: true };
    expect((await refusal(reg.invoke("install.apply", args, ctx("mcp")))).code).to.equal("forbidden");
    expect(machineWrites).to.deep.equal([]);
    await reg.invoke("install.apply", args, ctx("ui"));
    expect(machineWrites).to.deep.equal([KEY]);
  });

  it("is refused by the MCP import tool itself, and openapi.ts names no MCP adapter for it", async () => {
    const plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: join(mkdtempSync(join(tmpdir(), "light-import-mcp-")), "data"), midiNative: null });
    const tools: Record<string, (args: unknown, extra: object) => Promise<{ isError?: boolean }>> = {};
    plugin.registerTools({ registerResource: () => undefined, registerPrompt: () => undefined, registerTool: (name: string, _tool: unknown, handler: never) => void (tools[name] = handler) } as never);
    // an empty selection changes nothing: it succeeds wherever the command is allowed
    const archive = Buffer.from(await packInstall([], [], () => Buffer.alloc(0))).toString("base64");
    expect(await plugin.commands.invoke("install.apply", { archive, selected: [] }, ctx("ui"))).to.have.property("rows");
    expect((await tools.light_install_apply!({ archive, selected: [] }, {})).isError).to.equal(true);
    const paths = openApiDocument(plugin.commands.list(), "0").paths as Record<string, { post: { description: string } }>;
    expect(paths["/api/plugins/light/commands/install.apply"]!.post.description).to.not.contain("light_install_apply");
  });

  it("is refused by the MCP tool itself, and openapi.ts names no MCP adapter for it", async () => {
    const plugin = new LightPlugin({ eventBus: new EventBus(), dataRoot: join(mkdtempSync(join(tmpdir(), "light-export-mcp-")), "data"), midiNative: null });
    const tools: Record<string, (args: unknown, extra: object) => Promise<{ isError?: boolean }>> = {};
    plugin.registerTools({ registerResource: () => undefined, registerPrompt: () => undefined, registerTool: (name: string, _tool: unknown, handler: never) => void (tools[name] = handler) } as never);
    expect((await tools.light_install_export!({ selected: [] }, {})).isError).to.equal(true);
    const paths = openApiDocument(plugin.commands.list(), "0").paths as Record<string, { post: { description: string; "x-read-only": boolean } }>;
    const command = paths["/api/plugins/light/commands/install.export"]!.post;
    expect(command.description).to.not.contain("light_install_export");
    expect(command["x-read-only"]).to.equal(false);
    expect(paths["/api/plugins/light/install/export"]!.post["x-read-only"]).to.equal(false);
  });

  it("refuses an empty password, and keeps the password optional", async () => {
    expect((await refusal(reg.invoke("install.export", { selected: [KEY], password: "" }, ctx("ui")))).code).to.equal("invalid");
    expect(await reg.invoke("install.export", { selected: [KEY] }, ctx("cli"))).to.have.property("archive");
  });

  it("writes every export in the activity log, the password in no event", async () => {
    await reg.invoke("install.export", { selected: [KEY], password: SENTINEL }, ctx("ui"));
    await refusal(reg.invoke("install.export", { selected: ["absent"], password: SENTINEL }, ctx("ui")));
    await reg.invoke("export.download", { kind: "installation", args: { selected: [KEY], password: SENTINEL } }, ctx("cli"));
    const exports = events.filter((e) => e.name === "install.export");
    expect(exports.map((e) => [e.origin, e.ok])).to.deep.equal([["ui", true], ["ui", false], ["cli", true]]);
    expect(exports.map((e) => e.args)).to.deep.equal([{}, {}, {}]);
    const lines = (await log()).filter((l) => l.name === "install.export");
    expect(lines).to.have.length(3);
    expect(lines.every((l) => l.who === "operator")).to.equal(true);
    expect(JSON.stringify([events, await log()])).to.not.contain(SENTINEL);
  });

  it("the CLI refuses an empty --password-file before asking anything", async () => {
    const dir = mkdtempSync(join(tmpdir(), "light-export-cli-"));
    const file = join(dir, "password");
    writeFileSync(file, "\n");
    const calls: string[] = [];
    const caller = { mode: "offline", call: async (name: string) => (calls.push(name), { items: [], archive: "" }), close: async () => undefined } as unknown as Caller;
    for (const action of ["export", "import"]) {
      const error = await refusal(runInstallation(caller, [action, join(dir, "out.lightinstall")], { "password-file": file }));
      expect(error, action).to.be.instanceOf(CliError);
      expect(error.message, action).to.contain("--password-file");
    }
    expect(calls).to.deep.equal([]);
  });
});
