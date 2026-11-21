import { expect, test, type APIRequestContext, type Dialog, type Locator, type Page } from "@playwright/test";
import type { GoboReference } from "../../src/plugins/light/venue/gobo-reference.js";
import { MAX_GOBO_IMAGE_BYTES } from "../../src/plugins/light/venue/gobo-limits.js";
import type { QxfDraft } from "../../src/plugins/light/venue/qxf-draft.js";

const manufacturer = "Test Artwork";
const model = "Spot Rosace";
const missingReference = "https://example.invalid/vendor/Wheel 07.png";
const fixture = Buffer.from(`<?xml version="1.0"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
  <Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>Moving Head</Type>
  <Channel Name="Gobos"><Group Byte="0">Gobo</Group>
    <Capability Min="0" Max="31">Ouvert</Capability>
    <Capability Min="32" Max="255" Preset="GoboMacro" Res1="${missingReference}">Rosace</Capability>
  </Channel>
  <Channel Name="Couleurs"><Group Byte="0">Colour</Group>
    <Capability Min="0" Max="255" Preset="ColorMacro" Res1="#ff4500">Orange</Capability>
  </Channel>
  <Mode Name="Standard"><Channel Number="0">Gobos</Channel><Channel Number="1">Couleurs</Channel></Mode>
</FixtureDefinition>`);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAvElEQVR4nO2UMQ6AIBRDWUwcvP91cXUg+tH+FqRDJw281xrLth9l5sgBLKAGsIAawAJqAAsQLqkzC9RLLMAWqI1YgCXQgk+RsEAnPFzCAi/goRIqeJiEBQLwkefDCvS+IxGItpuyAqv9tBVY7aetwGw/ZQVm+ykrsNuHr8BuH76CAh56DvvTgZ+lah92HvJCdOACTPiwxDICCviQxBICSvhHiRngbyV+LaAGDkn0/EaHjBzAAmoAC6gBvuYE4fzyDHPgfLAAAAAASUVORK5CYII=", "base64");
const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48">
  <path d="M24 3 30 17 45 18 34 28 38 44 24 36 10 44 14 28 3 18 18 17Z" fill="#fff" stroke="#05080c" stroke-width="2"/>
  <circle cx="24" cy="24" r="5" fill="#05080c"/>
</svg>`);

async function command<T = unknown>(request: APIRequestContext, name: string, data: unknown = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  if (!response.ok()) throw new Error(`${name}: ${response.status()} ${await response.text()}`);
  return ((await response.json()) as { result: T }).result;
}

const definitions = (request: APIRequestContext) =>
  command<{ definitions: { id: string; manufacturer: string }[] }>(request, "library.list");

async function chooseFile(page: Page, button: Locator, name: string, mimeType: string, buffer: Buffer): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await button.click();
  await (await chooser).setFiles({ name, mimeType, buffer });
}

async function snap(locator: Locator, name: string): Promise<void> {
  const folder = process.env.UI_T19_SCREENSHOTS;
  if (folder) await locator.screenshot({ path: `${folder}/${name}.png`, animations: "disabled" });
}

async function openSavedEditor(page: Page): Promise<void> {
  await page.getByRole("searchbox").fill(model);
  await page.getByRole("button", { name: `Actions sur ${manufacturer} ${model}` }).click();
  await page.getByRole("button", { name: "Modifier la définition…" }).click();
}

test.afterEach(async ({ request }) => {
  const library = await definitions(request);
  for (const row of library.definitions.filter((item) => item.manufacturer === manufacturer && item.id.startsWith("venue/"))) {
    await command(request, "library.delete", { id: row.id, force: true });
  }
  await command(request, "library.trash.empty");
});

for (const [layout, width, height, format] of [
  ["desktop", 1440, 1000, "png"], ["tablet", 820, 1180, "svg"], ["phone", 390, 844, "svg"],
] as const) {
  test(`replaces a missing QXF image, previews and reloads it on ${layout}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    const vendorRequests: string[] = [];
    const reads: unknown[] = [];
    const uploads: unknown[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (event) => {
      if (event.url().includes("example.invalid")) vendorRequests.push(event.url());
      if (event.url().endsWith("/library.gobo.get")) reads.push(event.postDataJSON());
      if (event.url().endsWith("/library.gobo.put")) uploads.push(event.postDataJSON());
    });
    await page.goto("/#token=ui-test-token");
    await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
    await chooseFile(page, page.getByRole("button", { name: "Ouvrir un .qxf" }), "artwork.qxf", "application/xml", fixture);

    const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
    const channels = editor.getByRole("tab", { name: "Canaux" });
    const modes = editor.getByRole("tab", { name: "Modes" });
    const range = editor.getByRole("group", { name: "Rosace", exact: true });
    const picture = range.getByRole("img", { name: "Image de Rosace" });
    const replace = range.getByRole("button", { name: "Remplacer l’image", exact: true });
    await channels.click();
    await expect(range.getByText("Image indisponible")).toBeVisible();
    await expect(range.locator("code")).toHaveText(missingReference);
    expect(reads).toEqual([]);
    await snap(range, `${layout}-missing`);

    const mime = format === "png" ? "image/png" : "image/svg+xml";
    const bytes = format === "png" ? png : svg;
    if (layout === "desktop") {
      await chooseFile(page, replace, "too-large.png", mime, Buffer.alloc(MAX_GOBO_IMAGE_BYTES + 1));
      await expect(range.getByRole("alert")).toHaveText("Choisissez une image de 1 Mio maximum.");
      await expect(range.locator("code")).toHaveText(missingReference);
      expect(uploads).toEqual([]);
      await snap(range, "desktop-too-large");
    }
    if (layout === "phone") {
      await page.route("**/library.gobo.get", (route) => route.fulfill({ status: 503, json: { error: "Temporary failure" } }), { times: 1 });
    }
    await chooseFile(page, replace, `rosace.${format}`, mime, bytes);
    if (layout === "phone") {
      await expect(range.getByRole("alert")).toHaveText("Impossible de charger l’image.");
      await expect(range.getByText("Image indisponible")).toHaveCount(0);
      await snap(range, "phone-retry-image");
      await range.getByRole("button", { name: "Réessayer le chargement" }).click();
    }
    await expect(picture).toBeVisible();
    await expect(picture).toHaveJSProperty("naturalWidth", 48);
    await expect(picture).toHaveAttribute("src", new RegExp(`^data:${mime.replace("+", "\\+")};base64,`));
    expect(uploads).toHaveLength(1);
    expect(reads).toHaveLength(layout === "phone" ? 2 : 1);
    expect(reads[0]).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), format });
    if (layout === "phone") expect(reads[1]).toEqual(reads[0]);
    await range.scrollIntoViewIfNeeded();
    await snap(editor, `${layout}-replacement`);

    if (layout === "phone") {
      await range.getByRole("button", { name: "Retirer l’image", exact: true }).click();
      await expect(range.getByText("Image retirée du brouillon.")).toBeVisible();
      await range.getByRole("button", { name: "Annuler le changement", exact: true }).click();
      await expect(range.locator("code")).toHaveText(missingReference);
      await chooseFile(page, replace, "rosace.svg", mime, bytes);
      await expect(picture).toHaveJSProperty("naturalWidth", 48);
    }

    await modes.click();
    await editor.getByText("Aperçu du mode", { exact: true }).click();
    const preview = editor.locator(".qxf-mode-preview");
    await expect(preview.getByRole("img", { name: "Image de Rosace" })).toHaveJSProperty("naturalWidth", 48);
    await expect(preview).toContainText("32–255 Rosace");
    await expect(preview).toContainText("Orange");
    await snap(preview, `${layout}-mode-preview`);
    await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
    const review = editor.getByRole("region", { name: "Aperçu de l’enregistrement" });
    await expect(review).toBeVisible();
    await expect(review.getByRole("heading", { name: "Images modifiées" })).toBeVisible();
    await expect(review.getByRole("img", { name: "Image de Rosace" })).toHaveJSProperty("naturalWidth", 48);
    await snap(editor, `${layout}-save-preview`);
    expect((await definitions(request)).definitions.some((row) => row.manufacturer === manufacturer)).toBe(false);
    await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
    await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
    await channels.click();
    await expect(picture).toHaveJSProperty("naturalWidth", 48);
    await expect(range.getByRole("spinbutton", { name: "Min", exact: true })).toHaveValue("32");
    await expect(range.getByRole("spinbutton", { name: "Max", exact: true })).toHaveValue("255");

    const id = (await definitions(request)).definitions.find((row) => row.manufacturer === manufacturer)?.id;
    expect(id).toMatch(/^venue\//);
    const reopened = await command<{ draft: QxfDraft; images: GoboReference[] }>(request, "library.edit.open", { source: { kind: "library", action: "edit", id } });
    const gobo = reopened.draft.channels[0]?.capabilities[1];
    expect(gobo).toMatchObject({ name: "Rosace", min: 32, max: 255, preset: "GoboMacro" });
    expect(reopened.images).toEqual([{ reference: gobo?.image, status: "available", asset: { id: expect.stringMatching(/^[a-f0-9]{64}$/), format } }]);
    expect(reopened.draft.channels[1]?.capabilities[0]).toMatchObject({ name: "Orange", min: 0, max: 255, preset: "ColorMacro", color: "#ff4500" });
    if (layout === "desktop") {
      await page.reload();
      await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
      await openSavedEditor(page);
      await channels.click();
      await expect(picture).toHaveJSProperty("naturalWidth", 48);
      const exportFile = editor.getByRole("button", { name: "Exporter le .qxf", exact: true });
      await chooseFile(page, replace, "alternative.svg", "image/svg+xml", svg);
      await expect(picture).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
      await expect(exportFile).toBeDisabled();
      await range.getByRole("button", { name: "Annuler le changement", exact: true }).click();
      await expect(picture).toHaveAttribute("src", /^data:image\/png;base64,/);
      await expect(exportFile).toBeEnabled();
      await snap(editor, "desktop-image-undo");
      const download = page.waitForEvent("download");
      await exportFile.click();
      expect((await download).suggestedFilename()).toBe("Test-Artwork-Spot-Rosace.qxf");
      const prompts: string[] = [];
      const recordPrompt = async (dialog: Dialog) => {
        prompts.push(dialog.message());
        await dialog.dismiss();
      };
      page.on("dialog", recordPrompt);
      await editor.getByRole("button", { name: "Fermer", exact: true }).click();
      await expect(editor).toHaveCount(0);
      expect(prompts).toEqual([]);
      page.off("dialog", recordPrompt);
      await openSavedEditor(page);
      await channels.click();
      await expect(picture).toHaveJSProperty("naturalWidth", 48);
      await range.getByRole("button", { name: "Retirer l’image", exact: true }).click();
      await expect(range.getByRole("button", { name: "Ajouter une image", exact: true })).toBeFocused();
      await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
      await expect(review.getByText("Image retirée du brouillon.")).toBeVisible();
      await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
      await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
      await expect(range.getByRole("button", { name: "Ajouter une image", exact: true })).toBeVisible();
      await expect(picture).toHaveCount(0);
    }
    expect(vendorRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

const phoneTest = test.extend({ hasTouch: true, viewport: { width: 390, height: 844 } });

test.describe("generic gobo patterns", () => {
  phoneTest("attaches only a chosen pattern and reuses its managed image across ranges", async ({ page, request }) => {
    let uploads = 0;
    page.on("request", (r) => { if (r.url().endsWith("/library.gobo.put")) uploads++; });
    await page.goto("/#token=ui-test-token");
    await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
    await chooseFile(page, page.getByRole("button", { name: "Ouvrir un .qxf" }), "artwork.qxf", "application/xml", fixture);
    const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
    await editor.getByRole("tab", { name: "Canaux" }).click();
    const range = editor.getByRole("group", { name: "Rosace", exact: true });
    const choose = range.getByRole("button", { name: "Choisir un motif" });
    const palette = range.getByRole("group", { name: "Choisir un motif", exact: true });
    await choose.press("Enter");
    await expect(palette.getByRole("button")).toHaveText(["Point", "Étoile", "Rayons", "Anneaux"]);
    await page.keyboard.press("Tab");
    await expect(palette.getByRole("button", { name: "Point" })).toBeFocused();
    await snap(range, "phone-generic-patterns");
    expect(uploads).toBe(0);
    const picture = range.getByRole("img", { name: "Image de Rosace" });
    const motifs = new Set<string | null>();
    for (const [i, name] of ["Point", "Étoile", "Rayons", "Anneaux"].entries()) {
      if (i === 0) {
        await page.route("**/library.gobo.put", async (route) => {
          const response = await route.fetch();
          await expect(choose).toBeDisabled();
          await expect(range.getByRole("status")).toBeVisible();
          await route.fulfill({ response });
        }, { times: 1 });
        await page.keyboard.press("Enter");
      } else {
        await choose.tap();
        await palette.getByRole("button", { name }).tap();
      }
      await expect(choose).toHaveAttribute("aria-expanded", "false");
      await expect(picture).toHaveJSProperty("naturalWidth", 64);
      if (i === 0) await expect(choose).toBeFocused();
      motifs.add(await picture.getAttribute("src"));
      expect(uploads).toBe(i + 1);
    }
    expect(motifs.size).toBe(4);
    await range.getByRole("button", { name: "Annuler le changement" }).tap();
    await expect(range.locator("code")).toHaveText(missingReference);
    for (const name of ["Ouvert", "Rosace"]) {
      const row = editor.getByRole("group", { name, exact: true });
      await row.getByRole("button", { name: "Choisir un motif" }).tap();
      await row.getByRole("button", { name: "Étoile", exact: true }).tap();
      await expect(row.getByRole("img", { name: `Image de ${name}` })).toHaveJSProperty("naturalWidth", 64);
    }
    await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
    await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
    await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
    const id = (await definitions(request)).definitions.find((row) => row.manufacturer === manufacturer)?.id;
    const { draft } = await command<{ draft: QxfDraft }>(request, "library.edit.open", { source: { kind: "library", action: "edit", id } });
    const [open, rosette] = draft.channels[0].capabilities;
    expect(open.image).toMatch(/^light-gobos\/[a-f0-9]{64}\.svg$/);
    expect(rosette).toMatchObject({ image: open.image, name: "Rosace", min: 32, max: 255, preset: "GoboMacro" });
  });
});

test("closes the palette when switching to the same range index on another channel", async ({ page }) => {
  await page.goto("/#token=ui-test-token");
  await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
  await chooseFile(page, page.getByRole("button", { name: "Ouvrir un .qxf" }), "artwork.qxf", "application/xml", fixture);
  const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
  await editor.getByRole("tab", { name: "Canaux" }).click();
  const open = editor.getByRole("group", { name: "Ouvert", exact: true });
  await open.getByRole("button", { name: "Choisir un motif" }).click();
  await expect(open.getByRole("button", { name: "Anneaux" })).toBeVisible();
  await editor.getByRole("combobox", { name: "Canal", exact: true }).selectOption({ label: "2 · Couleurs" });
  const orange = editor.getByRole("group", { name: "Orange", exact: true });
  await expect(orange.getByRole("button", { name: "Choisir un motif" })).toHaveAttribute("aria-expanded", "false");
  await expect(orange.getByRole("button", { name: "Anneaux" })).toHaveCount(0);
});

phoneTest("waits for an artwork attachment before reopening a changed source", async ({ page, request }) => {
  await page.goto("/#token=ui-test-token");
  await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
  await chooseFile(page, page.getByRole("button", { name: "Ouvrir un .qxf" }), "artwork.qxf", "application/xml", fixture);
  const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  const notes = editor.getByRole("textbox", { name: "Notes", exact: true });
  await notes.fill("Brouillon local");
  const id = (await definitions(request)).definitions.find((row) => row.manufacturer === manufacturer)?.id;
  const source = { kind: "library", action: "edit", id };
  const { draft, version } = await command<{ draft: QxfDraft; version: string }>(request, "library.edit.open", { source });
  const external = { source, version, draft: { ...draft, notes: "Note enregistrée ailleurs" } };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...external, dryRun: true });
  await command(request, "library.edit", { ...external, token });
  await editor.getByRole("tab", { name: "Simulation DMX" }).click();
  await editor.getByRole("button", { name: "Simuler", exact: true }).click();
  const reopen = editor.getByRole("button", { name: "Rouvrir la définition" });
  await expect(reopen).toBeEnabled();

  await editor.getByRole("tab", { name: "Canaux" }).click();
  const range = editor.getByRole("group", { name: "Rosace", exact: true });
  await range.getByRole("button", { name: "Choisir un motif" }).click();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/library.gobo.put", async (route) => {
    const response = await route.fetch();
    await waiting;
    await route.fulfill({ response });
  });
  let confirmations = 0;
  page.on("dialog", async (dialog) => { confirmations++; await dialog.accept(); });
  const upload = page.waitForRequest("**/library.gobo.put");
  await range.getByRole("button", { name: "Étoile", exact: true }).click();
  await upload;
  try {
    await expect(reopen).toBeDisabled();
    await reopen.tap({ force: true });
    await expect(reopen).toBeFocused();
    await page.keyboard.press("Enter");
    expect(confirmations).toBe(0);
  } finally { release(); }
  await expect(range.getByRole("img", { name: "Image de Rosace" })).toHaveJSProperty("naturalWidth", 64);
  await expect(reopen).toBeEnabled();
  await expect(reopen).toBeFocused();
  await reopen.click();
  await expect(range.locator("code")).toHaveText(missingReference);
  await editor.getByRole("tab", { name: "Identité" }).click();
  await expect(notes).toHaveValue("Note enregistrée ailleurs");
  expect(confirmations).toBe(1);
});

test("reports artwork removed with a range or channel and missing artwork in a restoration", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  const missingAsset = `light-gobos/${"0".repeat(64)}.svg`;
  const imported = Buffer.from(fixture.toString().replace(missingReference, missingAsset));
  await page.goto("/#token=ui-test-token");
  await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
  await chooseFile(page, page.getByRole("button", { name: "Ouvrir un .qxf" }), "missing-artwork.qxf", "application/xml", imported);
  const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
  const prepare = editor.getByRole("button", { name: "Vérifier avant d’enregistrer" });
  const save = editor.getByRole("button", { name: "Enregistrer la définition" });
  const saved = editor.getByRole("status").filter({ hasText: "Définition enregistrée." });
  await prepare.click();
  await save.click();
  await expect(saved).toBeVisible();
  await editor.getByRole("tab", { name: "Canaux" }).click();
  const range = editor.getByRole("group", { name: "Rosace", exact: true });
  await expect(range.locator("code")).toHaveText(missingAsset);
  await editor.getByRole("textbox", { name: "Nom du canal" }).fill("Nouvelle roue");
  await range.getByRole("textbox", { name: "Nom de la plage" }).fill("Ancien motif");
  await editor.getByRole("button", { name: "Retirer Ancien motif", exact: true }).click();
  await prepare.click();
  const review = editor.getByRole("region", { name: "Aperçu de l’enregistrement" });
  const removal = review.getByRole("listitem").filter({ hasText: "Gobos · Rosace" });
  await expect(removal).toContainText("Image retirée du brouillon.");
  await editor.getByRole("button", { name: "Revenir au brouillon" }).click();

  page.once("dialog", async (dialog) => { await dialog.accept(); });
  await editor.getByRole("button", { name: "Retirer Nouvelle roue", exact: true }).click();
  await prepare.click();
  await expect(removal).toContainText("Image retirée du brouillon.");
  await snap(editor, "tablet-channel-artwork-removal");
  await save.click();
  await expect(saved).toBeVisible();

  await editor.getByRole("button", { name: "Annuler l’enregistrement…" }).click();
  const restoreReview = editor.getByRole("region", { name: "Aperçu de la restauration" });
  await expect(restoreReview.getByRole("heading", { name: "Images indisponibles dans la version à restaurer" })).toBeVisible();
  await expect(restoreReview.locator("code")).toHaveText(missingAsset);
  await snap(editor, "tablet-restore-missing-artwork");
  await editor.getByRole("button", { name: "Restaurer cette version" }).click();
  await expect(editor.getByRole("status").filter({ hasText: "Version restaurée." })).toBeVisible();
  await editor.getByRole("combobox", { name: "Canal", exact: true }).selectOption({ label: "1 · Gobos" });
  await expect(range.locator("code")).toHaveText(missingAsset);
});
