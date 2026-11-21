import { expect, test, type Page } from "@playwright/test";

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
  await page.locator("nav.pages").getByRole("button", { name: english ? "Files" : "Fichiers", exact: true }).click();
}

test("installation export and import follow the checked tree and resolve a show conflict as a copy", async ({ page }, testInfo) => {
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
  const download = page.waitForEvent("download");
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

test("the installation controls require auth:admin", async ({ page }) => {
  await files(page, false);
  await expect(page.getByRole("button", { name: "Exporter l’installation" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Importer une installation" })).toHaveCount(0);
});
