import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService, resolveAuthToken, UserSchema } from "../../../src/core/auth.js";
import { ConfigStore } from "../../../src/core/config-store.js";
import { PasskeyService, type StoredPasskey } from "../../../src/core/passkeys.js";
import { CommandRegistry, type CommandContext, type Origin } from "../../../src/plugins/light/commands/registry.js";
import { registerInstallCommands } from "../../../src/plugins/light/commands/install-commands.js";
import { installDigest, packInstall, type InstallItem } from "../../../src/plugins/light/data/install-archive.js";
import { InstallationMachine } from "../../../src/plugins/light/data/install-machine.js";
import type { InstallPreview } from "../../../src/plugins/light/data/install-plan.js";
import { ConfigCell, LightConfigSchema } from "../../../src/plugins/light/light-config.js";

/** An AI client sees no secret entry of the installation (docs/specs/data-cli-sdk.md, « Transfert »). */
describe("installation inventory and preview from an AI client", () => {
  let root: string;
  beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "light-install-ai-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** An installation with one account « operator »; `secrets`: with a PIN and a passkey, and its own master token. */
  async function installation(name: string, secrets: boolean) {
    const dataRoot = join(root, name, "data");
    mkdirSync(dataRoot, { recursive: true });
    const config = new ConfigStore({ filePath: join(root, name, "config.json") });
    await config.load();
    await config.setServerAuthToken(secrets ? "token-with-secrets" : "token-without");
    const auth = new AuthService(await resolveAuthToken(config), config);
    await auth.addUser({ id: "operator", name: "Operator", role: "regisseur", ...(secrets ? { pin: "7426" } : {}) });
    if (secrets) {
      const key: StoredPasskey = { id: "key-1", userId: "operator", name: "Test key", publicKey: "AAAA", counter: 0, rpId: "localhost", createdAt: "2026-01-01T00:00:00.000Z" };
      await config.setPasskeyState({ credentials: [key] });
    }
    const passkeys = new PasskeyService(config, undefined);
    const cell = new ConfigCell(LightConfigSchema.parse({}), () => config.scoped("light"));
    const machine = new InstallationMachine({ config, auth, passkeys, pluginId: "light", lightConfig: () => cell.persisted(), applyLightConfig: (next) => cell.stageInstallation(next) });
    const reg = new CommandRegistry();
    registerInstallCommands(reg, { dataRoot, current: () => ({ show: "live", venue: "stage" }), flush() {}, reload: () => Promise.resolve(), machine: () => machine });
    return { reg, machine };
  }

  const ctx = (origin: Origin): CommandContext => ({ origin, can: () => true });
  const inventory = async (reg: CommandRegistry, origin: Origin) => ((await reg.invoke("install.inventory", {}, ctx(origin))) as { items: InstallItem[] }).items;
  const preview = (reg: CommandRegistry, origin: Origin, args: object) => reg.invoke("install.preview", args, ctx(origin)) as Promise<InstallPreview>;

  const leaf = (key: string, kind: InstallItem["kind"], value: unknown, dependencies: string[] = []) => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { item: { key, kind, label: key, paths: [key], dependencies, digest: installDigest([key], () => bytes) } satisfies InstallItem, bytes };
  };
  const archive = async (leaves: ReturnType<typeof leaf>[], password?: string) => {
    const files = new Map(leaves.map((l) => [l.item.key, l.bytes]));
    return Buffer.from(await packInstall(leaves.map((l) => l.item), leaves.map((l) => l.item.key), (name) => files.get(name)!, new Date(), password)).toString("base64");
  };
  const user = leaf("users/operator.json", "user", UserSchema.omit({ pinHash: true, passwordHash: true }).parse({ id: "operator", name: "Operator", role: "regisseur" }), ["roles/regisseur.json", "secrets/master.json"]);
  const secretLeaves = () => [
    leaf("secrets/master.json", "secret", "token-with-secrets"),
    leaf("secrets/pin-operator.json", "secret", `scrypt:${"a".repeat(22)}:${"b".repeat(43)}`, ["users/operator.json"]),
    leaf("secrets/passkeys-operator.json", "secret", [], ["users/operator.json"]),
  ];
  const SECRET_KEYS = ["secrets/master.json", "secrets/pin-operator.json", "secrets/passkeys-operator.json"];

  it("lists no secret entry, nor a dependency on one; the interface still does", async () => {
    const { reg } = await installation("a", true);
    const seen = await inventory(reg, "mcp");
    assert.ok(seen.some((item) => item.key === "users/operator.json"));
    assert.deepEqual(seen.filter((item) => item.kind === "secret" || item.key.startsWith("secrets/") || item.dependencies.some((d) => d.startsWith("secrets/"))), []);
    for (const origin of ["ui", "cli"] as const) assert.deepEqual((await inventory(reg, origin)).filter((i) => i.kind === "secret").map((i) => i.key).sort(), [...SECRET_KEYS].sort(), origin);
  });

  it("previews a forged archive the same whatever secrets the installation holds", async () => {
    const withSecrets = await installation("a", true);
    const without = await installation("b", false);
    const full = await archive([user, ...secretLeaves()]);
    const encrypted = await archive([user, ...secretLeaves()], "mot-de-passe-d-archive");
    const bare = await archive([user]);
    const cases: object[] = [
      { archive: full },
      { archive: full, importSecrets: true, selected: ["users/operator.json", ...SECRET_KEYS] },
      { archive: full, importSecrets: true, selected: SECRET_KEYS, copies: SECRET_KEYS },
      { archive: encrypted, importSecrets: true, password: "mot-de-passe-d-archive" },
      { archive: encrypted, importSecrets: true, password: "wrong-archive-password" },
      { archive: bare, importSecrets: true, selected: ["secrets/pin-operator.json", "secrets/absent.json"] },
      { archive: bare, importSecrets: true, mode: "replace", replaceKinds: ["secret", "user"] },
      // an account removed: nothing says whether it has a secret
      { archive: await archive([]), mode: "replace", replaceKinds: ["user", "secret"], importSecrets: true },
    ];
    for (const [n, args] of cases.entries()) {
      const a = await preview(withSecrets.reg, "mcp", args);
      const b = await preview(without.reg, "mcp", args);
      assert.deepEqual(a, b, `case ${n}`);
      const text = JSON.stringify(a);
      assert.ok(!text.includes("secrets/") && !text.includes('"secret"'), `case ${n}: ${text}`);
      assert.equal(a.encrypted, false, `case ${n}`);
      assert.deepEqual(a.errors, [], `case ${n}`);
    }
    const removal = await preview(withSecrets.reg, "mcp", cases.at(-1)!);
    assert.deepEqual(removal.rows.filter((row) => row.selected).map((row) => [row.key, row.status]), [["users/operator.json", "removed"]]);
  });

  it("leaves the interface's preview as it was", async () => {
    const { reg } = await installation("a", true);
    const result = await preview(reg, "ui", { archive: await archive([user, ...secretLeaves()]), importSecrets: true });
    assert.deepEqual(result.rows.filter((row) => row.key.startsWith("secrets/")).map((row) => [row.key, row.status]),
      [["secrets/master.json", "identical"], ["secrets/pin-operator.json", "different"], ["secrets/passkeys-operator.json", "different"]]);
    const removal = await preview(reg, "ui", { archive: await archive([]), mode: "replace", replaceKinds: ["user"] });
    assert.equal(removal.errors.length, 1);
  });
});
