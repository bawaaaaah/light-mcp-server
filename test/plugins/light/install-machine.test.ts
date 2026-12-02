import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService, resolveAuthToken } from "../../../src/core/auth.js";
import { ConfigStore } from "../../../src/core/config-store.js";
import { PasskeyService } from "../../../src/core/passkeys.js";
import { InstallationMachine } from "../../../src/plugins/light/data/install-machine.js";
import { decryptInstallSecret, encryptInstallSecret } from "../../../src/plugins/light/data/install-secrets.js";
import { ConfigCell, LightConfigSchema } from "../../../src/plugins/light/light-config.js";

describe("installation machine settings", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "light-install-machine-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function machine(name: string) {
    const config = new ConfigStore({ filePath: join(root, name + ".json") });
    await config.load();
    const token = await resolveAuthToken(config);
    const auth = new AuthService(token, config);
    const passkeys = new PasskeyService(config, undefined);
    const cell = new ConfigCell(LightConfigSchema.parse({}), () => config.scoped("light"));
    const installation = new InstallationMachine({
      config, auth, passkeys, pluginId: "light",
      lightConfig: () => cell.persisted(),
      applyLightConfig: (next) => cell.stageInstallation(next),
    });
    return { config, auth, token, cell, installation };
  }

  it("separates PINs from users, imports them independently, and rolls back a machine update", async () => {
    const source = await machine("source");
    const target = await machine("target");
    await source.auth.addUser({ id: "operator", name: "Operator", role: "regisseur", pin: "7426" });
    const { items, files } = source.installation.snapshot();
    const userKey = "users/operator.json";
    const pinKey = "secrets/pin-operator.json";
    const userBytes = files.get(userKey);
    const pinBytes = files.get(pinKey);
    assert.ok(userBytes && pinBytes);
    const exportedUser: unknown = JSON.parse(Buffer.from(userBytes).toString());
    assert.ok(exportedUser && typeof exportedUser === "object");
    assert.equal(Object.hasOwn(exportedUser, "pinHash"), false);
    assert.deepEqual(items.find((item) => item.key === pinKey)?.dependencies, [userKey]);

    await target.installation.prepare(new Map([[userKey, userBytes]]), []).apply();
    assert.equal(target.auth.userById("operator")?.hasPin, false);
    const plan = target.installation.prepare(new Map([[pinKey, pinBytes]]), []);
    await plan.apply();
    assert.equal(target.auth.login("7426", "operator").user.id, "operator");
    await plan.rollback();
    assert.equal(target.auth.userById("operator")?.hasPin, false);
    assert.equal(target.config.getServerAuthToken(), target.token);
  });

  it("carries a trustProxy list of proxy addresses through export and import of the server settings", async () => {
    for (const trustProxy of [["127.0.0.1", "10.0.0.0/8"], "192.0.2.10", 2]) {
      const name = `proxy-${JSON.stringify(trustProxy).replace(/\W/g, "")}`;
      await writeFile(join(root, name + ".json"), JSON.stringify({ version: 1, server: { trustProxy }, plugins: {} }));
      const source = await machine(name);
      const target = await machine(name + "-target");
      const server = source.installation.snapshot().files.get("settings/server.json");
      assert.ok(server, JSON.stringify(trustProxy));
      await target.installation.prepare(new Map([["settings/server.json", server]]), []).apply();
      assert.deepEqual(target.config.getServerTrustProxy(), typeof trustProxy === "string" ? [trustProxy] : trustProxy);
    }
  });

  it("never rolls back an external edit after a reverted stage is retried and refused", async () => {
    const { installation, cell } = await machine("target");
    const plan = installation.prepare(new Map([["settings/discovery.json", Buffer.from("false")]]), []);
    await plan.apply();
    await plan.rollback();
    cell.put({ ...cell.get(), discovery: false });
    await assert.rejects(plan.apply());
    await plan.rollback();
    assert.equal(cell.persisted().discovery, false);
  });

  it("preserves an excluded PIN when removing its user would orphan it", async () => {
    const { installation, auth } = await machine("target");
    await auth.addUser({ id: "operator", name: "Operator", role: "regisseur", pin: "7426" });
    const user = "users/operator.json";
    const pin = "secrets/pin-operator.json";
    assert.throws(() => installation.prepare(new Map(), [user]), /Sélectionne aussi/);
    await installation.prepare(new Map(), [user, pin]).apply();
    assert.equal(auth.userById("operator"), undefined);
  });

  it("refuses an ambiguous PIN brought from a different installation", async () => {
    const source = await machine("source");
    const target = await machine("target");
    await source.auth.addUser({ id: "other", name: "Other", role: "regisseur", pin: "7426" });
    await target.auth.addUser({ id: "operator", name: "Operator", role: "regisseur", pin: "7426" });
    const { files } = source.installation.snapshot();
    const selected = new Map(Array.from(files).filter(([key]) => key === "users/other.json" || key === "secrets/pin-other.json"));
    await target.installation.prepare(selected, []).apply();
    assert.throws(() => target.auth.login("7426"), /PIN incorrect/);
    assert.throws(() => target.auth.login("7426", "operator"), /PIN incorrect/);
    await target.auth.setPin("other", "3275");
    assert.equal(target.auth.login("7426").user.id, "operator");
    await target.config.setAuthState(target.auth.installationState());
  });

  it("keeps pending universes in the file when the open show changes before restart", async () => {
    const { cell, config, installation } = await machine("target");
    const plan = installation.prepare(new Map([["settings/universes.json", Buffer.from("8")]]), []);
    assert.equal(plan.warnings.length, 1);
    await plan.apply();
    assert.equal(cell.get().universes, 4);
    cell.put({ ...cell.get(), show: "other" });
    await cell.save();
    const stored = LightConfigSchema.parse(config.getPluginConfig("light"));
    assert.equal(stored.universes, 8);
    assert.equal(stored.show, "other");
  });

  it("applies output routes now and keeps a changed socket binding for restart", async () => {
    const { cell, config, installation } = await machine("target");
    const output = { bindAddress: "127.0.0.1", artnetPort: 16489, routes: [{ universe: 2, artnet: { portAddress: 0 } }] };
    const plan = installation.prepare(new Map([["settings/output.json", Buffer.from(JSON.stringify(output))]]), []);
    assert.equal(plan.warnings.length, 1);
    await plan.apply();
    assert.equal(cell.get().output.routes[0]?.universe, 2);
    assert.equal(cell.get().output.bindAddress, undefined);
    assert.equal(cell.get().output.artnetPort, undefined);
    cell.put({ ...cell.get(), output: { ...cell.get().output, standby: true } });
    await cell.save();
    const stored = LightConfigSchema.parse(config.getPluginConfig("light")).output;
    assert.equal(stored.bindAddress, output.bindAddress);
    assert.equal(stored.artnetPort, output.artnetPort);
    assert.equal(stored.standby, true);
  });

  it("preserves a concurrent new user during an import of light settings", async () => {
    const { auth, installation, config } = await machine("target");
    const plan = installation.prepare(new Map([["settings/discovery.json", Buffer.from("false")]]), []);
    await Promise.all([plan.apply(), auth.addUser({ id: "operator", name: "Operator", role: "regisseur" })]);
    assert.equal(auth.userById("operator")?.name, "Operator");
    const reloaded = new AuthService(auth.installationToken(), config);
    assert.equal(reloaded.userById("operator")?.name, "Operator");
  });

  it("preserves a concurrent standby toggle when importing a different light setting", async () => {
    const { cell, config, installation } = await machine("target");
    const plan = installation.prepare(new Map([["settings/discovery.json", Buffer.from("false")]]), []);
    const effect = plan.apply();
    cell.put({ ...cell.get(), output: { ...cell.get().output, standby: true } });
    await Promise.all([effect, cell.save()]);
    assert.equal(cell.get().output.standby, true);
    const stored = LightConfigSchema.parse(config.getPluginConfig("light"));
    assert.equal(stored.output.standby, true);
    assert.equal(stored.discovery, false);
  });

  it("restores the local session when rolling back an imported user change", async () => {
    const { auth, config, installation } = await machine("target");
    await auth.addUser({ id: "operator", name: "Operator", role: "regisseur" });
    const { token } = auth.openSession("operator");
    const record = Buffer.from('{"id":"operator","name":"Changed","role":"regisseur"}');
    const plan = installation.prepare(new Map([["users/operator.json", record]]), []);
    await plan.apply();
    assert.equal(auth.isValidCredential(token), false);
    await plan.rollback();
    assert.equal(auth.userById("operator")?.name, "Operator");
    assert.equal(auth.isValidCredential(token), true);
    const reloaded = new AuthService(auth.installationToken(), config);
    assert.equal(reloaded.isValidCredential(token), true);
  });

  it("refuses to overwrite accounts changed after preparation", async () => {
    const { auth, installation } = await machine("target");
    const key = "users/other.json";
    const user = Buffer.from('{"id":"other","name":"Other","role":"regisseur"}');
    const plan = installation.prepare(new Map([[key, user]]), []);
    await auth.addUser({ id: "operator", name: "Operator", role: "regisseur" });
    await assert.rejects(plan.apply(), /changé/);
    await plan.rollback();
    assert.equal(auth.userById("other"), undefined);
    assert.equal(auth.userById("operator")?.name, "Operator");
  });

  it("authenticates encrypted secrets to their archive path", async () => {
    const key = "secrets/master.json";
    const secret = Buffer.from('"secret-example"');
    const encrypted = await encryptInstallSecret(secret, "correct", key);
    assert.equal(encrypted.includes(secret), false);
    assert.deepEqual(await decryptInstallSecret(encrypted, "correct", key), secret);
    await assert.rejects(decryptInstallSecret(encrypted, "wrong", key));
    await assert.rejects(decryptInstallSecret(encrypted, "correct", "secrets/other.json"));
  });
});
