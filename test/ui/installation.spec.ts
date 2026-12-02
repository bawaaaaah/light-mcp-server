import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import type { InstallPreview } from "../../src/plugins/light/data/install-plan.js";
import { decodeInstallUpload } from "../../src/plugins/light/data/install-wire.js";

interface ShowRow { id: string; name: string; active: boolean }

async function command<T>(page: Page, name: string, args: unknown = {}): Promise<T> {
  return page.evaluate(async ([route, body]) => {
    const response = await fetch(`/api/plugins/light/commands/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${route}: ${await response.text()}`);
    return ((await response.json()) as { result: T }).result;
  }, [name, args] as const);
}

async function files(page: Page, admin: boolean, english = false): Promise<void> {
  if (english) await page.addInitScript(() => localStorage.setItem("lang", "en"));
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(admin ? "admin" : "regisseur");
  await page.getByPlaceholder(/PIN/).fill(admin ? "9999" : "1234");
  await page.locator("form.pin-login button").click();
  await openPage(page, english ? "Files" : "Fichiers", true);
}

test("installation export and import follow the checked tree and resolve a show conflict as a copy", async ({ page }, testInfo) => {
  test.slow(); // a download cancelled by the test's own timeout under load is no download bug
  await files(page, true);
  const baseline = await command<ShowRow[]>(page, "show.list");
  const active = baseline.find((row) => row.active);
  if (!active) throw new Error("Expected the test show to be open");
  const baselineIds = new Set(baseline.map((row) => row.id));

  await page.getByRole("button", { name: "Exporter l’installation" }).click();
  const exportDialog = page.getByRole("dialog", { name: "Exporter l’installation" });
  const tree = exportDialog.getByRole("tree");
  const settings = tree.getByRole("treeitem", { name: "Réglages", exact: true });
  await expect(settings).toHaveAttribute("aria-checked", "mixed");
  // The roving tree owns one tab stop and receives its keys inside the modal.
  await page.keyboard.press("Shift+Tab");
  await expect(tree.locator('[tabindex="0"]')).toBeFocused();
  for (const letter of "regl") await page.keyboard.press(letter);
  await expect(settings).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(settings).toHaveAttribute("aria-expanded", "true");
  await expect(tree.getByRole("treeitem", { name: "Sorties Art-Net, sACN et DMX USB" })).toHaveAttribute("aria-checked", "true");
  await expect(tree.getByRole("treeitem", { name: "Serveur", exact: true })).toHaveAttribute("aria-checked", "false");
  await expect(tree.getByRole("treeitem", { name: "Secrets et clés d’accès" })).toHaveAttribute("aria-checked", "false");
  const download = page.waitForEvent("download", { timeout: 20_000 });
  await exportDialog.getByRole("button", { name: "Télécharger .lightinstall" }).click();
  const archive = await download;
  expect(archive.suggestedFilename()).toBe("installation.lightinstall");
  const archivePath = testInfo.outputPath("transfer.lightinstall");
  await archive.saveAs(archivePath);
  await expect(exportDialog).toHaveCount(0);

  try {
    await command(page, "show.rename", { name: "Nom modifié pour le test" });
    await page.getByRole("button", { name: "Importer une installation" }).click();
    const dialog = page.getByRole("dialog", { name: "Importer une installation" });
    await dialog.getByLabel("Archive .lightinstall").setInputFiles(archivePath);
    await expect(dialog.getByRole("radio", { name: "Fusionner" })).toHaveAttribute("aria-checked", "true");
    const shows = dialog.getByRole("treeitem", { name: "Shows", exact: true });
    await shows.focus();
    await page.keyboard.press("ArrowRight");
    await expect(shows.getByRole("treeitem", { name: active.name, exact: true })).toHaveAccessibleDescription(/Différent/);
    const policy = dialog.getByRole("combobox", { name: active.name, exact: true });
    await expect(policy).toHaveValue("replace");
    await policy.selectOption("copy");
    await expect(dialog.getByRole("button", { name: "Importer la sélection" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Vérifier la sélection" }).click();
    await expect(dialog.getByRole("region", { name: "Aperçu de l’import" })).toContainText(/-copy/);
    expect(new Set((await command<ShowRow[]>(page, "show.list")).map((row) => row.id))).toEqual(baselineIds);
    await dialog.getByRole("button", { name: "Importer la sélection" }).click();
    await expect(dialog.getByText("Installation importée.")).toBeVisible();
    await expect(dialog.getByText("Sauvegarde créée avant l’import")).toBeVisible();
    const result = await command<ShowRow[]>(page, "show.list");
    expect(result.find((row) => row.active)?.id).toBe(active.id);
    expect(result.find((row) => !baselineIds.has(row.id))?.name).toBe(active.name);
  } finally {
    for (const row of await command<ShowRow[]>(page, "show.list")) {
      if (!baselineIds.has(row.id)) await command(page, "show.delete", { id: row.id });
    }
    await command(page, "show.rename", { name: active.name });
  }
});

test("installation replacement offers custom roles for removal and protects built-in roles", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await files(page, true);
  const token = await page.evaluate(() => sessionStorage.getItem("token"));
  const headers = { authorization: `Bearer ${token}` };
  const name = "Rôle temporaire du test";
  const created = await page.request.post("/api/auth/roles", { headers, data: { name, rights: [] } });
  expect(created.ok()).toBe(true);
  const { id } = await created.json() as { id: string };
  const roleIds = async () => {
    const response = await page.request.get("/api/auth/roles", { headers });
    expect(response.ok()).toBe(true);
    return (await response.json() as { id: string }[]).map((role) => role.id);
  };
  const originalIds = (await roleIds()).filter((role) => role !== id).sort();
  try {
    const archive = await page.request.post("/api/plugins/light/install/export", { headers, data: { selected: ["roles/admin.json"] } });
    expect(archive.ok()).toBe(true);
    await page.getByRole("button", { name: "Importer une installation" }).click();
    const dialog = page.getByRole("dialog", { name: "Importer une installation" });
    await dialog.getByLabel("Archive .lightinstall").setInputFiles({ name: "roles.lightinstall", mimeType: "application/zip", buffer: await archive.body() });
    const mode = dialog.getByRole("radiogroup", { name: "Mode d’import" });
    await expect(mode.getByRole("radio", { name: "Fusionner" })).toHaveAttribute("aria-checked", "true");
    await mode.getByRole("radio", { name: "Remplacer" }).click();
    const removals = dialog.getByRole("treeitem", { name: "Éléments à retirer" });
    await removals.focus();
    await page.keyboard.press("ArrowRight");
    await expect(removals.getByRole("treeitem")).toHaveCount(1);
    const role = removals.getByRole("treeitem", { name });
    await expect(role).toHaveAttribute("aria-checked", "false");
    await expect(role).toHaveAccessibleDescription("Sera retiré");
    await expect(dialog.getByRole("button", { name: "Vérifier la sélection" })).toBeDisabled();
    await role.locator(".check-tree-label").click();
    await dialog.getByRole("button", { name: "Vérifier la sélection" }).click();
    expect(await roleIds()).toContain(id);
    await dialog.getByRole("button", { name: "Importer la sélection" }).click();
    await expect(dialog.getByText("Installation importée.")).toBeVisible();
    expect((await roleIds()).sort()).toEqual(originalIds);
  } finally {
    if ((await roleIds()).includes(id)) {
      const removed = await page.request.delete(`/api/auth/roles/${id}`, { headers });
      expect(removed.ok()).toBe(true);
    }
  }
});

test("installation is usable on a phone in English", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await files(page, true, true);
  await page.getByRole("button", { name: "Export installation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export installation" });
  const secret = dialog.getByRole("treeitem", { name: "Secrets and access keys" });
  await expect(secret).toHaveAttribute("aria-checked", "false");
  await secret.locator(".check-tree-label").click();
  await expect(dialog.getByLabel("Secrets password (optional)")).toBeVisible();
  await expect(dialog.getByText("Without a password, secrets will be readable in the archive.")).toBeVisible();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Export installation", exact: true })).toBeFocused();
});

test.describe("on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("the file button of the installation import is a 44 px target", async ({ page }) => {
    await files(page, true);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "a coarse pointer").toBe(true);
    await page.getByRole("button", { name: "Importer une installation" }).click();
    const dialog = page.getByRole("dialog", { name: "Importer une installation" });
    const box = (await dialog.getByRole("button", { name: "⤒ Choisir un fichier .lightinstall", exact: true }).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  });
});

test("requires a fresh installation preview after an import fails", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const key = "settings/output.json";
  const item: InstallPreview["items"][number] = { key, kind: "setting", label: "output", dependencies: [], paths: [key], digest: "a".repeat(64) };
  const preview: InstallPreview = {
    items: [item],
    rows: [{ key, target: key, status: "different", selected: true }],
    errors: [], warnings: [], encrypted: false,
  };
  const error = "L’installation a changé depuis l’aperçu. Vérifie de nouveau la sélection.";
  const requests: { action: string; options: Record<string, unknown> }[] = [];
  await page.route("**/commands/install.inventory", route => route.fulfill({ json: { ok: true, result: { items: [{ ...item, digest: "b".repeat(64) }] } } }));
  await page.route("**/install/{preview,apply}", route => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
    const { options } = decodeInstallUpload(route.request().postDataBuffer()!);
    const firstApply = action === "apply" && !requests.some(request => request.action === "apply");
    requests.push({ action, options });
    return firstApply ? route.fulfill({ status: 400, json: { ok: false, error } }) :
      route.fulfill({ json: { ok: true, result: preview } });
  });

  await files(page, true);
  await page.getByRole("button", { name: "Importer une installation" }).click();
  const dialog = page.getByRole("dialog", { name: "Importer une installation" });
  await dialog.getByLabel("Archive .lightinstall").setInputFiles({ name: "sortie-test.lightinstall", mimeType: "application/octet-stream", buffer: Buffer.from("test archive") });
  const replace = dialog.getByRole("radio", { name: "Remplacer", exact: true });
  const verify = dialog.getByRole("button", { name: "Vérifier la sélection" });
  const apply = dialog.getByRole("button", { name: "Importer la sélection" });
  const output = dialog.getByRole("treeitem", { name: "Sorties Art-Net, sACN et DMX USB" });
  const settings = dialog.getByRole("treeitem", { name: "Réglages", exact: true });
  await settings.press("ArrowRight");
  await expect(output).toHaveAttribute("aria-checked", "true");
  await replace.click();
  await verify.click();
  await apply.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(error);
  await expect(apply).toHaveCount(0);
  await expect(verify).toBeFocused();
  await expect(output).toHaveAttribute("aria-checked", "true");
  await expect(replace).toHaveAttribute("aria-checked", "true");
  expect(requests.map(({ action }) => action)).toEqual(["preview", "preview", "apply"]);

  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(dialog.getByRole("status").filter({ hasText: "Installation importée." })).toBeVisible();
  expect(requests.map(({ action }) => action)).toEqual(["preview", "preview", "apply", "preview", "preview", "apply"]);
  expect(requests[3]?.options).toEqual({});
  for (const index of [1, 2, 4, 5]) expect(requests[index]?.options).toMatchObject({ selected: [key], mode: "replace" });
});

test("focuses Cancel when the only selected installation item becomes identical", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const key = "settings/output.json";
  const item: InstallPreview["items"][number] = { key, kind: "setting", label: "output", dependencies: [], paths: [key], digest: "a".repeat(64) };
  const requests: string[] = [];
  let identical = false;
  await page.route("**/commands/install.inventory", route => route.fulfill({
    json: { ok: true, result: { items: [identical ? item : { ...item, digest: "b".repeat(64) }] } },
  }));
  await page.route("**/install/preview", route => {
    requests.push("preview");
    const preview: InstallPreview = {
      items: [item],
      rows: [{ key, target: key, status: identical ? "identical" : "different", selected: !identical }],
      errors: [], warnings: [], encrypted: false,
    };
    return route.fulfill({ json: { ok: true, result: preview } });
  });
  await page.route("**/install/apply", route => {
    requests.push("apply");
    identical = true;
    return route.fulfill({ status: 400, json: { ok: false, error: "L’installation a changé depuis l’aperçu." } });
  });

  await files(page, true);
  const open = page.getByRole("button", { name: "Importer une installation" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Importer une installation" });
  await dialog.getByLabel("Archive .lightinstall").setInputFiles({ name: "sortie-test.lightinstall", mimeType: "application/octet-stream", buffer: Buffer.from("test archive") });
  await dialog.getByRole("treeitem", { name: "Réglages", exact: true }).press("ArrowRight");
  const output = dialog.getByRole("treeitem", { name: "Sorties Art-Net, sACN et DMX USB" });
  const verify = dialog.getByRole("button", { name: "Vérifier la sélection" });
  const cancel = dialog.getByRole("button", { name: "Annuler" });
  const apply = dialog.getByRole("button", { name: "Importer la sélection" });
  await expect(output).toHaveAttribute("aria-checked", "true");
  await apply.press("Enter");
  await expect(verify).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("status").filter({ hasText: "Cette archive est identique à ce qui est déjà installé" })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(output).toHaveAccessibleDescription(/Identique/);
  await expect(output).toBeDisabled();
  await expect(apply).toHaveCount(0);
  await expect(verify).toBeDisabled();
  await expect(cancel).toBeFocused();
  expect(requests).toEqual(["preview", "apply", "preview"]);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
});

test("offers a copy when a show appears in the destination after the first preview", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const key = "shows/qa";
  const show: InstallPreview["items"][number] = { key, kind: "show", label: "Show de test", dependencies: [], paths: [key + "/show.json"], digest: "a".repeat(64) };
  let exists = false;
  const inventoryStates: boolean[] = [];
  const requests: { action: string; options: Record<string, unknown> }[] = [];
  await page.route("**/commands/install.inventory", route => {
    inventoryStates.push(exists);
    return route.fulfill({ json: { ok: true, result: { items: exists ? [{ ...show, digest: "b".repeat(64) }] : [] } } });
  });
  await page.route("**/install/{preview,apply}", route => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
    const { options } = decodeInstallUpload(route.request().postDataBuffer()!);
    requests.push({ action, options });
    if (action === "apply" && !exists) {
      exists = true;
      return route.fulfill({ status: 400, json: { ok: false, error: "L’installation a changé depuis l’aperçu." } });
    }
    const target = Array.isArray(options.copies) && options.copies.includes(key) ? key + "-copy" : key;
    const preview: InstallPreview = {
      items: [show], rows: [{ key, target, status: exists ? "different" : "new", selected: true }],
      errors: [], warnings: [], encrypted: false,
    };
    return route.fulfill({ json: { ok: true, result: preview } });
  });

  await files(page, true);
  await page.getByRole("button", { name: "Importer une installation" }).click();
  const dialog = page.getByRole("dialog", { name: "Importer une installation" });
  await dialog.getByLabel("Archive .lightinstall").setInputFiles({ name: "show-test.lightinstall", mimeType: "application/octet-stream", buffer: Buffer.from("test archive") });
  await dialog.getByRole("treeitem", { name: "Shows", exact: true }).press("ArrowRight");
  const row = dialog.getByRole("treeitem", { name: show.label, exact: true });
  const conflict = dialog.getByRole("combobox", { name: show.label, exact: true });
  const verify = dialog.getByRole("button", { name: "Vérifier la sélection" });
  const apply = dialog.getByRole("button", { name: "Importer la sélection" });
  await expect(row).toHaveAccessibleDescription(/Nouveau/);
  await expect(conflict).toHaveCount(0);
  await apply.click();
  await expect(verify).toBeFocused();
  await verify.press("Enter");
  await expect(row).toHaveAccessibleDescription(/Différent/);
  await expect(row).toHaveAttribute("aria-checked", "true");
  await expect(conflict).toHaveValue("replace");
  await conflict.selectOption({ label: "Importer comme copie" });
  await expect(apply).toHaveCount(0);
  exists = false;
  await verify.click();
  await expect(dialog.getByRole("alert")).toHaveText("L’installation a changé. Vérifiez de nouveau la sélection.");
  await expect(verify).toBeFocused();
  await expect(apply).toHaveCount(0);
  await expect(conflict).toHaveCount(0);
  await expect(row).toHaveAccessibleDescription(/Nouveau/);
  await expect(row).toHaveAttribute("aria-checked", "true");
  expect(requests.at(-1)).toEqual({ action: "preview", options: {} });

  exists = true;
  await verify.click();
  await expect(conflict).toHaveValue("replace");
  await conflict.selectOption({ label: "Importer comme copie" });
  await verify.click();
  await expect(dialog.getByRole("region", { name: "Aperçu de l’import" })).toContainText(key + "-copy");
  await expect(conflict).toHaveValue("copy");
  await apply.click();
  await expect(dialog.getByRole("status").filter({ hasText: "Installation importée." })).toBeVisible();
  expect(inventoryStates).toEqual([false, true, false, true, true]);
  expect(requests.filter(({ action, options }) => action === "preview" && Object.keys(options).length === 0)).toHaveLength(5);
  expect(requests.filter(({ action }) => action === "apply")).toHaveLength(2);
  expect(requests.slice(-2).map(({ options }) => options.copies)).toEqual([[key], [key]]);
});

test("the installation controls require auth:admin", async ({ page }) => {
  await files(page, false);
  await expect(page.getByRole("button", { name: "Exporter l’installation" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Importer une installation" })).toHaveCount(0);
});
