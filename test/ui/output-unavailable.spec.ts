/**
 * An output that cannot bind at start: the interface stays up, says so, and corrects the address for the next start.
 * Needs a server of its own (the shared one is bound to loopback): same build, temporary data, nothing sent.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap, type Running } from "../../src/index.js";
import { FakeSerial } from "../fakes/serial.js";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

/** A documentation address (RFC 5737): the bind fails. */
const FOREIGN = "192.0.2.1";
let dir: string;
let running: Running;
let base: string;

const configPath = () => join(dir, "config.json");
const savedOutput = () => (JSON.parse(readFileSync(configPath(), "utf8")) as { plugins: { light: { output: { bindAddress?: string; onBindFailure?: string } } } }).plugins.light.output;
const boot = () => bootstrap({ configPath: configPath(), port: 0, host: "127.0.0.1", log: () => undefined, light: { dataRoot: join(dir, "data"), midiNative: null, serial: new FakeSerial() } });
const address = () => `http://127.0.0.1:${running.gateway!.address!.port}`;

test.beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "light-ui-unbound-"));
  writeFileSync(configPath(), JSON.stringify({ version: 1, server: { authToken: "ui-test-token" }, plugins: { light: {
    universes: 1, discovery: false, osc: { enabled: false }, os2l: { enabled: false },
    midi: { active: "local", profiles: { local: { inputs: [], rtp: { enabled: false } } } },
    output: { bindAddress: FOREIGN, artnetPort: Number(process.env.UI_ARTNET_PORT ?? 16455), routes: [{ universe: 1, artnet: { portAddress: 0, send: "nodes", targets: ["127.0.0.2"] } }] },
  } } }));
  running = await boot();
  base = address();
});
test.afterAll(async () => {
  await running?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a cut output is said on every page and corrected from the settings", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "fr"));
  await page.goto(`${base}/#token=ui-test-token`);
  await expect(page.getByRole("button", { name: /Sortie coupée/ })).toBeVisible();
  await openPage(page, "Réglages", true);
  const cut = page.locator(".output-cut");
  await expect(cut).toContainText(`impossible de la lier à l’adresse ${FOREIGN}`);
  await expect(cut).toContainText("redémarrez le serveur");
  const settings = page.locator(".output-network");
  const addressField = settings.getByLabel("Adresse réseau de la sortie");
  const policy = settings.getByLabel("Si cette adresse est inutilisable au démarrage");
  await expect(addressField).toHaveValue(FOREIGN);
  await expect(policy).toHaveValue("muted");
  await policy.selectOption("stop");
  await expect(settings).toContainText("le prochain démarrage échouera");
  await addressField.selectOption("127.0.0.1");
  await settings.getByRole("button", { name: "Enregistrer" }).click();
  await expect(settings).toContainText("Redémarrez le serveur");
  expect(savedOutput()).toMatchObject({ bindAddress: "127.0.0.1", onBindFailure: "stop" });
  // no rebinding while running: the output stays cut until the restart
  await expect(cut).toBeVisible();

  await running.stop();
  running = await boot();
  await page.goto(`${address()}/#token=ui-test-token`);
  await openPage(page, "Réglages", true);
  await expect(page.locator(".output-network").getByLabel("Adresse réseau de la sortie")).toHaveValue("127.0.0.1");
  await expect(page.locator(".output-cut")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Sortie coupée/ })).toHaveCount(0);
});
