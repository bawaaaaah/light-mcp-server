import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { loginWithPin, openPage } from "./nav.js";
import type { FadeRangesView } from "../../src/plugins/light/venue/fade-ranges.js";
import { parseQxf } from "../../src/plugins/light/venue/qxf-import.js";
import type { WheelOverrides } from "../../src/plugins/light/venue/overrides.js";
import type { QxfDraft } from "../../src/plugins/light/venue/qxf-draft.js";
import { command as rawCommand, trackLibrary, type LibraryScenario } from "./command.js";
import { onceDialog } from "./dialogs.js";

const manufacturer = "Test Editor";
const movingModel = "Lyre 16 bits";
const importModel = "Appareil importé";
const fixedId = "definition-editor-ui";

async function openLibrary(page: Page): Promise<void> {
  page.setDefaultTimeout(5000);
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Bibliothèque", true);
}

async function snap(locator: Locator, name: string): Promise<void> {
  const folder = process.env.UI_T39_SCREENSHOTS;
  if (folder) await locator.screenshot({ path: `${folder}/${name}.png`, animations: "disabled" });
}

function editorOf(page: Page): Locator {
  return page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
}

// What a scenario adds to the library is recorded from the answers of its own actions, and removed after it: nothing else (what was there, a definition of the same
// manufacturer included) is ever touched. The commands the tests make themselves go through `command` below, which records them.
let scenario: LibraryScenario | undefined;
let fixturePutSucceeded = false;
const command = async <T = unknown>(_request: unknown, name: string, data: unknown = {}): Promise<T> => {
  const result = await scenario!.call<T>(name, data);
  if (name === "venue.fixture.put" && (data as { fixture: { id: string } }).fixture.id === fixedId) fixturePutSucceeded = true;
  return result;
};
test.beforeEach(async ({ request, page }) => {
  scenario = undefined;
  fixturePutSucceeded = false;
  scenario = await trackLibrary(request, page);
  // the fixture of these scenarios is theirs: it must not be there already (it is removed after them)
  expect((await rawCommand<{ id: string }[]>(request, "venue.fixture.list")).some(({ id }) => id === fixedId), `a fixture «${fixedId}» exists already: not ours to remove`).toBe(false);
});

test.afterEach(async ({ request }) => {
  if (!scenario) return;
  if (fixturePutSucceeded) {
    const fixtures = await rawCommand<{ id: string }[]>(request, "venue.fixture.list");
    if (fixtures.some(({ id }) => id === fixedId)) await rawCommand(request, "venue.fixture.delete", { id: fixedId });
  }
  await scenario.cleanup();
});

async function addChannel(editor: Locator, name: string, group: string, preset?: string): Promise<void> {
  await editor.getByRole("button", { name: "Ajouter un canal", exact: true }).click();
  const label = editor.getByRole("textbox", { name: "Nom du canal", exact: true });
  await expect(label).toBeFocused();
  await label.fill(name);
  await editor.getByRole("combobox", { name: "Groupe QLC+", exact: true }).fill(group);
  if (preset) await editor.getByRole("combobox", { name: "Préréglage", exact: true }).fill(preset);
}

test("creates a 16-bit fixture, inspects its DMX modes, previews, saves and restores its definition", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openLibrary(page);
  await page.getByRole("button", { name: "Nouvelle définition", exact: true }).click();
  const editor = editorOf(page);
  await editor.getByRole("textbox", { name: "Fabricant", exact: true }).fill(manufacturer);
  await editor.getByRole("textbox", { name: "Modèle", exact: true }).fill(movingModel);
  const type = editor.getByRole("combobox", { name: "Type", exact: true });
  const typeOptions = await type.evaluate((field: HTMLInputElement) => Array.from(field.list?.options ?? [], (option) => option.value));
  expect(typeOptions).toContain("LED Bar (Beams)");
  expect(typeOptions).not.toContain("LED Bar");
  await type.fill("Moving Head");
  await editor.getByRole("textbox", { name: "Notes", exact: true }).fill("Version d’origine");
  await snap(editor, "desktop-identity");
  const identity = editor.getByRole("tab", { name: "Identité" });
  await identity.focus();
  await page.keyboard.press("ArrowRight");
  await expect(editor.getByRole("tab", { name: "Canaux" })).toBeFocused();
  await addChannel(editor, "Pan", "Pan", "PositionPan");
  await editor.getByRole("combobox", { name: "Octet DMX" }).selectOption("0");
  await addChannel(editor, "Pan fin", "Pan", "PositionPanFine");
  await editor.getByRole("combobox", { name: "Octet DMX" }).selectOption("1");
  await addChannel(editor, "Roue", "Colour");

  const ranges = editor.getByRole("region", { name: "Plages DMX" });
  await ranges.getByRole("button", { name: "Ajouter une plage" }).click();
  let last = ranges.locator("fieldset").last();
  const rangePresets = last.getByRole("combobox", { name: "Préréglage", exact: true });
  const rangeOptions = await rangePresets.evaluate((field: HTMLInputElement) => Array.from(field.list?.options ?? [], (option) => option.value));
  expect(rangeOptions).toEqual(expect.arrayContaining(["GoboMacro", "PrismEffectOn", "ResetAll"]));
  for (const name of ["GoboIndex", "PrismOn", "Reset"]) expect(rangeOptions).not.toContain(name);
  await last.getByRole("spinbutton", { name: "Max", exact: true }).fill("31");
  await last.getByRole("textbox", { name: "Nom de la plage" }).fill("Rouge");
  await last.getByRole("textbox", { name: "Couleur de case", exact: true }).fill("#ff0000");
  await expect(ranges).toContainText("32–255");
  await ranges.getByRole("button", { name: "Ajouter une plage" }).click();
  last = ranges.locator("fieldset").last();
  await last.getByRole("spinbutton", { name: "Min", exact: true }).fill("31");
  await expect(ranges.getByRole("status").filter({ hasText: "se chevauchent" })).toBeVisible();
  await last.getByRole("spinbutton", { name: "Min", exact: true }).fill("32");
  await last.getByRole("spinbutton", { name: "Max", exact: true }).fill("255");
  await last.getByRole("textbox", { name: "Nom de la plage" }).fill("Vert");
  await last.getByRole("textbox", { name: "Couleur de case", exact: true }).fill("#00ff00");
  await snap(editor, "desktop-channels");

  await editor.getByRole("tab", { name: "Modes" }).click();
  await editor.getByRole("button", { name: "Ajouter un mode" }).click();
  const add = editor.getByRole("button", { name: "Ajouter au mode", exact: true });
  for (const name of ["Roue", "Pan", "Pan fin"]) {
    await editor.getByRole("combobox", { name: "Canal", exact: true }).selectOption({ label: name });
    await add.click();
  }
  await editor.getByRole("button", { name: "Monter Pan", exact: true }).click();
  await editor.getByRole("button", { name: "Monter Pan fin", exact: true }).click();
  await editor.getByText("Liaisons entre canaux", { exact: true }).click();
  await editor.getByRole("combobox", { name: "Canal à relier" }).selectOption({ label: "2 · Pan fin" });
  await editor.getByRole("combobox", { name: "Agit sur", exact: true }).selectOption({ label: "1 · Pan" });
  await editor.getByText("Têtes et zones", { exact: true }).click();
  await editor.getByRole("button", { name: "Ajouter une tête" }).click();
  const prepare = editor.getByRole("button", { name: "Vérifier avant d’enregistrer" });
  await expect(prepare).toBeDisabled();
  await editor.getByRole("tab", { name: "Identité" }).click();
  const headError = editor.getByRole("button", { name: "Standard · Tête 1 sans canal" });
  await headError.focus();
  await headError.press("Enter");
  const head = editor.getByRole("group", { name: "Tête 1", exact: true });
  await expect(head).toBeFocused();
  await expect(head).toHaveAccessibleDescription("Cochez au moins un canal ou retirez cette tête.");
  await page.setViewportSize({ width: 820, height: 1050 });
  await snap(editor, "tablet-empty-head");
  await head.getByRole("checkbox", { name: "3 · Roue" }).check();
  await editor.getByText("Aperçu du mode", { exact: true }).click();
  await expect(editor.locator(".qxf-mode-preview")).toContainText("0–31 Rouge");
  await expect(editor.locator(".qxf-mode-preview")).toContainText("Tête 1");
  await page.setViewportSize({ width: 820, height: 1050 });
  await editor.locator(".qxf-editor-body").evaluate((panel) => panel.scrollTo(0, 0));
  await snap(editor, "tablet-mode");
  await snap(editor.locator(".qxf-mode-preview"), "tablet-mode-preview");
  await editor.getByRole("button", { name: "Copier le mode" }).click();
  await editor.getByRole("textbox", { name: "Nom du mode" }).fill("Étendu");
  await editor.getByText("Physique propre au mode", { exact: true }).click();
  await editor.getByRole("spinbutton", { name: "Course pan (°)" }).fill("630");
  await editor.getByRole("tab", { name: "Physique" }).click();
  for (const [name, whole] of [["Course pan (°)", "540"], ["Course tilt (°)", "270"], ["Largeur (mm)", "120"],
    ["Hauteur (mm)", "250"], ["Profondeur (mm)", "220"], ["Puissance (W)", "80"]]) {
    const field = editor.getByRole("spinbutton", { name, exact: true });
    await expect(field).toHaveAttribute("step", "1");
    await field.fill(`${whole}.5`);
    await expect(field).toHaveAccessibleDescription(/Saisissez un entier/);
    await expect(prepare).toBeDisabled();
    if (name === "Largeur (mm)") {
      await field.fill("2147483648");
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(field).toHaveAccessibleDescription(/^Maximum /);
      await field.fill("120.5");
      await snap(editor, "tablet-integer-error");
    }
    await field.fill(whole);
    await expect(field).not.toHaveAttribute("aria-invalid", "true");
  }
  for (const [name, decimal] of [["Faisceau max. (°)", "25.5"], ["Poids (kg)", "6.25"]]) {
    const field = editor.getByRole("spinbutton", { name, exact: true });
    await expect(field).toHaveAttribute("step", "any");
    await field.fill(decimal);
    await expect(field).not.toHaveAttribute("aria-invalid", "true");
  }

  await prepare.click();
  const review = editor.getByRole("region", { name: "Aperçu de l’enregistrement" });
  await expect(review).toContainText("Test-Editor-Lyre-16-bits.qxf");
  await expect(review).toContainText("Aucun appareil du patch concerné.");
  await expect(review.getByRole("heading")).toBeFocused();
  await snap(editor, "tablet-save-preview");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => editor.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await snap(editor, "phone-save-preview");
  const openCommand = "**/api/plugins/light/commands/library.edit.open";
  let releaseOpen!: () => void;
  const holdOpen = new Promise<void>((resolve) => { releaseOpen = resolve; });
  await page.route(openCommand, async (route) => {
    await holdOpen;
    await route.continue();
  }, { times: 1 });
  try {
    const reopening = page.waitForRequest(openCommand);
    await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
    await reopening;
    await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
    await expect(editor.getByRole("status")).toHaveCount(1);
    await expect(editor.getByText("Chargement…", { exact: true })).toHaveCount(0);
    await expect(editor.getByRole("heading", { name: `${manufacturer} ${movingModel}` })).toBeVisible();
    await snap(editor, "phone-saved-reopening");
  } finally {
    releaseOpen();
  }
  await editor.getByRole("tab", { name: "Identité" }).click();
  await expect(editor.getByRole("textbox", { name: "Notes", exact: true })).toHaveValue("Version d’origine");
  const id = (await scenario!.created()).definitions[0];
  expect(id).toMatch(/^venue\//);
  const saved = await command<{ draft: QxfDraft }>(request, "library.edit.open", { source: { kind: "library", id, action: "edit" } });
  expect(saved.draft.modes.map((mode) => mode.name)).toEqual(["Standard", "Étendu"]);
  expect(saved.draft.modes[0]?.channels.map((slot) => saved.draft.channels.find((ch) => ch.id === slot.channel)?.name)).toEqual(["Pan", "Pan fin", "Roue"]);
  expect(saved.draft.modes[0]?.channels[1]?.actsOn).toBe(saved.draft.modes[0]?.channels[0]?.id);
  expect(saved.draft.modes[0]?.heads[0]?.channels).toEqual([saved.draft.modes[0]?.channels[2]?.id]);
  const xml = await command<{ xml: string }>(request, "library.get", { id });
  const model = parseQxf(xml.xml);
  expect(model.modes.map((mode) => [mode.panMax, mode.tiltMax])).toEqual([[undefined, undefined], [630, 270]]);
  expect([model.panMax, model.tiltMax]).toEqual([540, 270]);
  expect(saved.draft.physical).toMatchObject({ width: 120, height: 250, depth: 220, power: 80, weight: 6.25, beamAngle: 25.5 });

  await editor.getByRole("textbox", { name: "Notes", exact: true }).fill("Notes modifiées");
  await prepare.click();
  await expect(review).toContainText("Aucun appareil du patch concerné.");
  const patch = { id: fixedId, name: "Lyre test éditeur", manufacturer, model: movingModel, mode: "Standard", universe: 2, address: 101 };
  await command(request, "venue.fixture.put", { fixture: patch });
  const save = editor.getByRole("button", { name: "Enregistrer la définition" });
  await save.click();
  await expect(editor.getByRole("alert")).toContainText("Votre brouillon est conservé.");
  await expect(editor.getByRole("button", { name: "Rouvrir la définition" })).toHaveCount(0);
  await expect(save).toHaveCount(0);
  const refresh = editor.getByRole("button", { name: "Recalculer l’aperçu" });
  await expect(refresh).toBeEnabled();
  await snap(editor, "phone-stale-preview");
  await editor.getByRole("button", { name: "Revenir au brouillon" }).click();
  await expect(editor.getByRole("textbox", { name: "Notes", exact: true })).toHaveValue("Notes modifiées");
  await expect(refresh).toBeFocused();
  await snap(editor, "phone-draft-kept");
  await refresh.click();
  await expect(review).toContainText(patch.name);
  await save.click();
  await expect(editor.getByRole("textbox", { name: "Notes", exact: true })).toHaveValue("Notes modifiées");
  const undo = editor.getByRole("button", { name: "Annuler l’enregistrement…" });
  const restoreReview = editor.getByRole("region", { name: "Aperçu de la restauration" });
  const restore = editor.getByRole("button", { name: "Restaurer cette version" });
  const staleRestore = async () => {
    await undo.click();
    await expect(restoreReview).toContainText(patch.name);
    const stamp = await restoreReview.locator("time").getAttribute("datetime");
    expect(stamp).toBeTruthy();
    await command(request, "venue.fixture.delete", { id: fixedId });
    await restore.click();
    await expect(editor.getByRole("alert")).toContainText("L’aperçu est périmé.");
    await expect(restore).toHaveCount(0);
    return stamp!;
  };
  await staleRestore();
  await editor.getByRole("button", { name: "Revenir au brouillon" }).click();
  await expect(editor.getByRole("textbox", { name: "Notes", exact: true })).toHaveValue("Notes modifiées");
  await expect(prepare).toBeFocused();
  await expect(refresh).toHaveCount(0);

  await command(request, "venue.fixture.put", { fixture: patch });
  const restoreAt = await staleRestore();
  await snap(editor, "phone-stale-restore");
  await refresh.click();
  await expect(restoreReview).toContainText("Aucun appareil du patch concerné.");
  await expect(restoreReview.locator("time")).toHaveAttribute("datetime", restoreAt);
  await expect(save).toHaveCount(0);
  await snap(editor, "phone-refreshed-restore");
  await restore.click();
  await expect(editor.getByRole("status").filter({ hasText: "Version restaurée." })).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Notes", exact: true })).toHaveValue("Version d’origine");
  const restored = await command<{ draft: QxfDraft }>(request, "library.edit.open", { source: { kind: "library", id, action: "edit" } });
  expect(restored.draft.notes).toBe("Version d’origine");

  await command(request, "venue.fixture.put", { fixture: patch });
  await editor.getByRole("tab", { name: "Modes" }).click();
  await editor.getByRole("button", { name: "Descendre Pan", exact: true }).click();
  await prepare.click();
  const migration = review.getByRole("region", { name: "Report DMX", exact: true });
  await expect(migration).toContainText("Lyre test éditeur");
  await migration.getByText("Positions des canaux (2)", { exact: true }).click();
  await expect(migration.getByText("Pan · 1 → 2", { exact: true })).toBeVisible();
  await expect(save).toBeEnabled();
  await snap(editor, "phone-patch-migration");
  expect(errors).toEqual([]);
});

test("opens a library template or imported QXF, copies a mode twice and retains its physical settings", async ({ page, request }) => {
  test.slow(); // a download cancelled by the test's own timeout under load is no download bug
  await openLibrary(page);
  await page.getByRole("button", { name: "Partir d’un modèle" }).click();
  const choice = page.getByRole("dialog", { name: "Choisir une définition de départ" });
  await choice.getByRole("searchbox").fill("Spot 7");
  await choice.getByRole("button", { name: /Test Spot 7/ }).click();
  await choice.getByRole("button", { name: "Faire une copie" }).click();
  const editor = editorOf(page);
  await expect(editor.getByRole("textbox", { name: "Modèle", exact: true })).toHaveValue("Spot 7");
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  await expect(editor.getByRole("region", { name: "Aperçu de l’enregistrement" })).toContainText("Ce modèle existe");
  await editor.getByRole("button", { name: "Revenir au brouillon" }).click();
  await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(page.getByRole("button", { name: "Partir d’un modèle" })).toBeFocused();

  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Ouvrir un .qxf" }).click();
  await (await chooser).setFiles({
    name: "synthetic.qxf", mimeType: "application/xml", buffer: Buffer.from(`<?xml version="1.0"?>
    <FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition" vendor="keep">
      <Manufacturer>${manufacturer}</Manufacturer><Model>${importModel}</Model><Type>Dimmer</Type>
      <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
      <Mode Name="Standard" vendor="mode"><Channel Number="0">Dimmer</Channel></Mode>
      <Physical><Focus PanMax="540" TiltMax="270"/><Lens DegreesMax="45"/></Physical>
    </FixtureDefinition>`),
  });
  await expect(editor.getByRole("textbox", { name: "Modèle", exact: true })).toHaveValue(importModel);
  await editor.getByRole("tab", { name: "Modes" }).click();
  const copy = editor.getByRole("button", { name: "Copier le mode" });
  const modeName = editor.getByRole("textbox", { name: "Nom du mode" });
  await copy.click();
  await modeName.fill("Départ");
  await editor.getByText("Physique propre au mode", { exact: true }).click();
  await expect(editor.getByRole("spinbutton", { name: "Course tilt (°)" })).toHaveAttribute("placeholder", "270");
  await editor.getByRole("spinbutton", { name: "Course pan (°)" }).fill("630");
  await snap(editor, "desktop-physics-override");
  await copy.click();
  await modeName.fill("Final");
  await editor.getByText("Physique propre au mode", { exact: true }).click();
  await expect(editor.getByRole("spinbutton", { name: "Course pan (°)" })).toHaveValue("630");
  await editor.getByRole("combobox", { name: "Modes", exact: true }).selectOption({ label: "Départ · 1 DMX" });
  await editor.getByRole("button", { name: "Retirer Départ", exact: true }).click();
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  const download = page.waitForEvent("download", { timeout: 20_000 });
  await editor.getByRole("button", { name: /Exporter le \.qxf/ }).click();
  expect((await download).suggestedFilename()).toBe("Test-Editor-Appareil-importe.qxf");
  const id = (await scenario!.created()).definitions[0];
  const { xml } = await command<{ xml: string }>(request, "library.get", { id });
  const model = parseQxf(xml);
  expect(xml.match(/vendor="mode"/g)?.length).toBe(2);
  expect(model.modes.map((mode) => [mode.name, mode.panMax, mode.tiltMax, mode.beamAngle])).toEqual([
    ["Standard", undefined, undefined, undefined], ["Final", 630, 270, 45],
  ]);
});

test("keeps legacy layout for a note edit and reopens a concurrently changed source on confirmation", async ({ page, request }) => {
  const legacyModel = "Lyre définition ancienne";
  const legacy = Buffer.from(`<?xml version="1.0"?>
  <FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
    <Manufacturer>${manufacturer}</Manufacturer><Model>Lyre ancienne importée</Model><Type>Moving Head</Type>
    <Channel Name="Pan"><Group Byte="0">Pan</Group><Colour>Warm White</Colour></Channel>
    <Channel Name="Pan" Preset="PositionPan"/>
    <Mode Name="Standard"><Channel Number="0">Pan</Channel></Mode>
    <Mode Name="Standard"><Channel Number="0">Pan</Channel></Mode>
    <Physical><Lens DegreesMin="30" DegreesMax="10"/></Physical>
  </FixtureDefinition>`);
  await openLibrary(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Ouvrir un .qxf" }).click();
  await (await chooser).setFiles({ name: "legacy.qxf", mimeType: "application/xml", buffer: legacy });
  const editor = editorOf(page);
  const notes = editor.getByRole("textbox", { name: "Notes", exact: true });
  const preview = editor.getByRole("button", { name: "Vérifier avant d’enregistrer" });
  const save = editor.getByRole("button", { name: "Enregistrer la définition" });
  await editor.getByRole("textbox", { name: "Modèle", exact: true }).fill(legacyModel);
  await notes.fill("Note pour la définition historique");
  await expect(preview).toBeEnabled();

  await editor.getByRole("tab", { name: "Physique" }).click();
  const beam = editor.getByRole("spinbutton", { name: "Faisceau max. (°)", exact: true });
  await expect(beam).toHaveAttribute("aria-invalid", "true");
  await beam.fill("35");
  await expect(preview).toBeDisabled();
  await expect(editor.getByText("Deux canaux ont le même nom.")).toBeVisible();
  await expect(editor.getByText("Deux modes ont le même nom.")).toBeVisible();
  await beam.fill("10");
  await expect(preview).toBeEnabled();

  await editor.getByRole("tab", { name: "Canaux" }).click();
  const colour = editor.getByRole("combobox", { name: "Composante couleur" });
  await expect(colour).toHaveValue("Warm White");
  const colourOptions = await colour.evaluate((field: HTMLInputElement) => Array.from(field.list?.options ?? [], (option) => option.value));
  expect(colourOptions).toContain("Indigo");
  expect(colourOptions).not.toContain("Warm White");
  const presets = editor.getByRole("combobox", { name: "Préréglage", exact: true });
  const channelOptions = await presets.evaluate((field: HTMLInputElement) => Array.from(field.list?.options ?? [], (option) => option.value));
  expect(channelOptions).toContain("BeamFocusNearFar");
  expect(channelOptions).toContain("GoboIndex");
  expect(channelOptions).not.toContain("BeamFocus");

  await preview.click();
  await save.click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  await editor.getByRole("tab", { name: "Identité" }).click();
  await expect(notes).toHaveValue("Note pour la définition historique");
  const id = (await scenario!.created()).definitions[0];
  expect(id).toBeDefined();
  const source = { kind: "library", id, action: "edit" };
  const current = await command<{ draft: QxfDraft; version: string }>(request, "library.edit.open", { source });
  expect(current.draft.channels.map(({ name }) => name)).toEqual(["Pan", "Pan"]);
  expect(current.draft.modes.map(({ name }) => name)).toEqual(["Standard", "Standard"]);
  expect(current.draft.physical).toMatchObject({ beamAngleMin: 30, beamAngle: 10 });

  await notes.fill("Mon brouillon local");
  await preview.click();
  const external = { source, version: current.version, draft: { ...current.draft, notes: "Note écrite ailleurs" } };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...external, dryRun: true });
  await command(request, "library.edit", { ...external, token });
  await save.click();
  await expect(editor.getByRole("alert")).toContainText("La définition d’origine a changé.");
  await page.setViewportSize({ width: 390, height: 844 });
  await snap(editor, "phone-stale-source");
  await editor.getByRole("button", { name: "Revenir au brouillon" }).click();
  await expect(notes).toHaveValue("Mon brouillon local");
  await expect(preview).toBeDisabled();
  const reload = editor.getByRole("button", { name: "Rouvrir la définition" });
  onceDialog(page, (dialog) => void dialog.dismiss());
  await reload.click();
  await expect(page.locator(".ask-confirm")).toHaveCount(0);
  await expect(notes).toHaveValue("Mon brouillon local");
  onceDialog(page, (dialog) => void dialog.accept());
  await reload.click();
  await expect(notes).toHaveValue("Note écrite ailleurs");
});

test("saves venue corrections independently of the draft and requires a fresh fixture selection after a patch change", async ({ page, request }) => {
  const fixture = { id: fixedId, name: "Sélection correction", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 150 };
  await command(request, "venue.fixture.put", { fixture });
  const source = { kind: "library", id: "shared/spot.qxf", action: "copy" };
  const before = await command<{ version: string }>(request, "library.edit.open", { source });
  await openLibrary(page);
  await page.getByRole("button", { name: "Nouvelle définition", exact: true }).click();
  const editor = editorOf(page);
  const tab = editor.getByRole("tab", { name: "Corrections du lieu" });
  await tab.click();
  await expect(editor.getByRole("tabpanel")).toContainText("Enregistrez la définition");
  await expect(editor.getByRole("combobox")).toHaveCount(0);
  await editor.getByRole("button", { name: "Fermer" }).click();

  await page.getByRole("button", { name: "Partir d’un modèle" }).click();
  const choice = page.getByRole("dialog", { name: "Choisir une définition de départ" });
  await choice.getByRole("searchbox").fill("Spot 7");
  await choice.getByRole("button", { name: /Test Spot 7/ }).click();
  await choice.getByRole("button", { name: "Faire une copie" }).click();
  const notes = editor.getByRole("textbox", { name: "Notes" });
  await notes.fill("Brouillon local");
  await editor.getByRole("tab", { name: "Simulation DMX" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab).toBeFocused();
  await expect(editor.getByRole("tabpanel")).toContainText("fichier source de cette copie");
  await expect(editor.getByRole("tabpanel")).toContainText("modifications du brouillon restent en attente");
  const select = editor.getByRole("combobox", { name: "Appareil du lieu" });
  const tracks = editor.getByRole("button", { name: /Transitions…/ });
  await expect(select).toHaveValue("");
  await expect(tracks).toHaveCount(0);
  await select.selectOption(fixedId);
  const wheelButton = editor.getByRole("button", { name: "Roue de couleurs…", exact: true });
  await wheelButton.click();
  const wheel = editor.getByRole("group", { name: "Roue de couleurs…" });
  await wheel.getByRole("radio", { name: "Cet appareil seul" }).click();
  await wheel.getByLabel("Couleur réelle de la case · Red", { exact: true }).fill("#bb1122");
  await expect(wheel.locator(".wheel-modified")).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const columns = await wheel.locator(".wheel-head > span:nth-child(2), .wheel-real > input").evaluateAll(elements => elements.map(el => Math.round(el.getBoundingClientRect().left)));
    expect(new Set(columns).size).toBe(1);
    const add = await wheel.locator(".wheel-add input").first().boundingBox();
    expect(add?.width).toBeGreaterThanOrEqual(width === 390 ? 44 : 20);
  }
  const small = await wheel.locator('button:enabled, input[type="color"], select').evaluateAll(elements =>
    elements.filter(el => el.getBoundingClientRect().width < 44 || el.getBoundingClientRect().height < 44).map(el => el.getAttribute("aria-label") ?? el.textContent));
  expect(small).toEqual([]);
  await wheelButton.click();
  await tracks.click();
  const enable = editor.getByRole("button", { name: "Pistes activées sur cet appareil" });
  await expect(enable).toHaveAttribute("aria-pressed", "false");
  await enable.click();
  await expect(enable).toHaveAttribute("aria-pressed", "true");
  await expect(editor.getByRole("status").filter({ hasText: "Correction enregistrée" })).toBeVisible();
  expect((await command<{ enabled: boolean }>(request, "venue.tracks.get", { fixture: fixedId })).enabled).toBe(true);
  expect((await command<{ version: string }>(request, "library.edit.open", { source })).version).toBe(before.version);

  await command(request, "venue.fixture.put", { fixture: { ...fixture, address: 175 } });
  await expect(select).toHaveValue("");
  await expect(tracks).toHaveCount(0);
  await expect(editor.getByRole("status")).toContainText("Le patch a changé");
  await editor.getByRole("tab", { name: "Identité" }).click();
  await expect(notes).toHaveValue("Brouillon local");
});

test("keeps the selected scope’s wheel colour during a delayed reload and describes an absent fixture on a phone", async ({ page, request }) => {
  const fixture = { id: fixedId, name: "Appareil au nom très long pour l’affichage sur un téléphone", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 150 };
  await command(request, "venue.fixture.put", { fixture });
  const wheelView = () => command<{ model: WheelOverrides | null; own: WheelOverrides | null }>(request, "venue.wheel.get", { id: fixedId });
  const baseline = (await wheelView()).model;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    await command(request, "venue.wheel.put", { id: fixedId, scope: "model", wheel: { slots: { "16": { color: "#ee1111" } } } });
    await command(request, "venue.fixture.presence", { fixtures: [fixedId], present: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await openLibrary(page);
    await page.getByRole("button", { name: "Partir d’un modèle" }).click();
    const choice = page.getByRole("dialog", { name: "Choisir une définition de départ" });
    await choice.getByRole("searchbox").fill("Spot 7");
    await choice.getByRole("button", { name: /Test Spot 7/ }).click();
    await choice.getByRole("button", { name: "Faire une copie" }).click();
    const editor = editorOf(page);
    await editor.getByRole("tab", { name: "Corrections du lieu" }).click();
    const selection = editor.getByRole("combobox", { name: "Appareil du lieu" });
    await selection.selectOption(fixedId);
    await expect(editor.getByText("Cet appareil est absent de ce show.", { exact: true })).toBeVisible();
    await expect(selection).toHaveAccessibleDescription("Cet appareil est absent de ce show.");
    await snap(editor, "phone-absent-visible");
    await editor.getByRole("button", { name: "Roue de couleurs…", exact: true }).click();
    const panel = editor.getByRole("group", { name: "Roue de couleurs…" });
    const red = panel.getByLabel("Couleur réelle de la case · Red", { exact: true });
    await panel.getByRole("radio", { name: "Cet appareil seul" }).click();
    await expect(red).toHaveValue("#ee1111");
    let started!: () => void;
    const fetched = new Promise<void>(resolve => { started = resolve; });
    await page.route("**/commands/venue.wheel.get", async route => {
      const response = await route.fetch();
      started();
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    await red.fill("#aa2222");
    await fetched;
    await panel.getByRole("radio", { name: "Ce modèle", exact: true }).click();
    await expect(red).toHaveValue("#ee1111");
    release();
    await expect(editor.getByRole("status").filter({ hasText: "Correction enregistrée" })).toBeVisible();
    await expect(red).toHaveValue("#ee1111");
    await snap(editor, "phone-wheel-confirmed-model");
    const saved = await wheelView();
    expect(saved.model?.slots?.["16"]?.color).toBe("#ee1111");
    expect(saved.own?.slots?.["16"]?.color).toBe("#aa2222");
    await panel.getByRole("radio", { name: "Cet appareil seul" }).click();
    await expect(red).toHaveValue("#aa2222");
  } finally {
    release();
    await command(request, "venue.fixture.presence", { fixtures: [fixedId], present: true });
    if (baseline) await command(request, "venue.wheel.put", { id: fixedId, scope: "model", wheel: baseline });
    else await command(request, "venue.wheel.clear", { id: fixedId, scope: "model" });
  }
});

test("offers to reopen a changed simulation source and preserves the local draft until accepted", async ({ page, request }) => {
  const model = "Source de simulation";
  const { id } = await command<{ id: string }>(request, "library.duplicate", { id: "shared/bar4.qxf", manufacturer, model });
  await openLibrary(page);
  await page.getByRole("button", { name: `Actions sur ${manufacturer} ${model}`, exact: true }).click();
  await page.getByRole("button", { name: "Modifier la définition…" }).click();
  const editor = editorOf(page);
  const notes = editor.getByRole("textbox", { name: "Notes", exact: true });
  await notes.fill("Brouillon à conserver");
  const simulation = editor.getByRole("tab", { name: "Simulation DMX" });
  await simulation.click();

  const source = { kind: "library", id, action: "edit" };
  const { draft, version } = await command<{ draft: QxfDraft; version: string }>(request, "library.edit.open", { source });
  const elsewhere = { source, version, draft: { ...draft, notes: "Enregistré ailleurs" } };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...elsewhere, dryRun: true });
  await command(request, "library.edit", { ...elsewhere, token });

  // Delay the real refusal while the operator changes the value. Only the next, still-current refusal may mark the editor stale.
  const url = "**/commands/library.edit.audition.preview";
  let attempts = 0;
  page.on("request", (r) => { if (r.url().endsWith("/library.edit.audition.preview")) attempts++; });
  let ready!: () => void;
  let release!: () => void;
  const received = new Promise<void>((resolve) => { ready = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route(url, async (route) => {
    const response = await route.fetch();
    ready();
    await wait;
    await route.fulfill({ response });
  }, { times: 1 });
  const run = editor.getByRole("button", { name: "Simuler", exact: true });
  const findFixtures = editor.getByText(/Simulez ce canal/);
  await expect(findFixtures).toBeVisible();
  await run.click();
  await received;
  await editor.getByLabel("Valeur à simuler").fill("10");
  const late = page.waitForResponse(url);
  release();
  await (await late).finished();
  const reopen = editor.getByRole("button", { name: "Rouvrir la définition" });
  await expect(reopen).toHaveCount(0);
  await run.click();
  await expect(editor.getByRole("alert")).toContainText("La définition d’origine a changé");
  await expect(run).toBeDisabled();
  await expect(run).toBeFocused();
  await expect(findFixtures).toHaveCount(0);
  await run.click({ force: true });
  await page.keyboard.press("Enter");

  await editor.getByRole("tab", { name: "Identité" }).click();
  onceDialog(page, (dialog) => void dialog.dismiss());
  await reopen.click();
  await expect(page.locator(".ask-confirm")).toHaveCount(0);
  await expect(notes).toHaveValue("Brouillon à conserver");
  onceDialog(page, (dialog) => void dialog.accept());
  await reopen.click();
  await expect(notes).toHaveValue("Enregistré ailleurs");
  expect(attempts).toBe(2);
  await simulation.click();
  await run.click();
  await expect(editor.getByRole("region", { name: "Résultat de la simulation" })).toBeVisible();
});

const parisTest = test.extend({ timezoneId: "Europe/Paris" });
parisTest("distinguishes subsecond versions and repeated local times in the phone list and restore preview", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const model = "Historique précis";
  const { id } = await command<{ id: string }>(request, "library.duplicate", { id: "shared/bar4.qxf", manufacturer, model });
  const source = { kind: "library", id, action: "edit" };
  const times = [
    "2026-11-21T12:00:00.981Z", "2026-11-21T12:00:00.981Z", "2026-11-21T12:00:00.020Z", "2026-11-21T11:59:37.001Z",
    "2026-10-25T01:30:00.777Z", "2026-10-25T01:01:00.900Z", "2026-10-25T00:30:00.777Z", "2026-10-25T00:01:00.321Z",
  ];
  for (const [index] of times.entries()) {
    const { draft, version } = await command<{ draft: QxfDraft; version: string }>(request, "library.edit.open", { source });
    const change = { source, version, draft: { ...draft, notes: String(index) } };
    const { token } = await command<{ token: string }>(request, "library.edit", { ...change, dryRun: true });
    await command(request, "library.edit", { ...change, token });
  }
  // Give real, restorable stamps deterministic clock collisions in the order returned by the server.
  await page.route("**/commands/library.edit.open", async route => {
    const response = await route.fetch();
    const body = await response.json() as { result: { versions: { at: string }[] } };
    body.result.versions = body.result.versions.slice(0, times.length).map((entry, i) => ({ ...entry, at: times[i] }));
    await route.fulfill({ response, json: body });
  });
  await openLibrary(page);
  await page.getByRole("button", { name: `Actions sur ${manufacturer} ${model}` }).click();
  await page.getByRole("button", { name: "Modifier la définition…" }).click();
  const editor = editorOf(page);
  await editor.getByRole("tab", { name: "Versions", exact: true }).click();
  const rows = editor.locator(".qxf-history li");
  const dates = rows.locator("time");
  const ordinary = await page.evaluate(at => new Date(at).toLocaleString(), times[3]);
  await expect(dates).toHaveText([
    /,981 · #1$/, /,981 · #2$/, /,020$/, ordinary,
    /02:30:00,777 UTC\+1$/, /02:01:00,900$/, /02:30:00,777 UTC\+2$/, /02:01:00,321$/,
  ]);
  expect(await rows.first().evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true);
  await snap(editor, "phone-subsecond-versions");
  for (const index of times.keys()) {
    const row = rows.nth(index);
    const label = await row.locator("time").innerText();
    await row.getByRole("button", { name: "Vérifier la restauration" }).click();
    const selected = editor.getByRole("region", { name: "Aperçu de la restauration" }).locator("time");
    await expect(selected).toHaveText(label);
    await expect(selected).toHaveAttribute("datetime", times[index]);
    await editor.getByRole("button", { name: "Revenir au brouillon" }).click();
  }
});

test("declares a model mode dependency and diagnoses its matching DMX selector in the console", async ({ page, request }) => {
  const fixture = { id: fixedId, name: "Appareil avec sélecteur", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 150 };
  await command(request, "venue.fixture.put", { fixture });
  const source = { kind: "library", id: "shared/spot.qxf", action: "copy" };
  const opened = await command<{ version: string }>(request, "library.edit.open", { source });
  const { version } = await command<{ version: string }>(request, "library.edit.fixtures", { source, version: opened.version });
  const readDependencies = (id: string) => command<{ settingsVersion: string; value: { rules: unknown[] } }>(
    request, "venue.fixture.dependencies.get", { fixture: id, correctionTarget: { fixture: id, version } },
  );
  const { value: { rules: baseline } } = await readDependencies(fixedId);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openLibrary(page);
    await page.getByRole("button", { name: "Partir d’un modèle" }).click();
    const choice = page.getByRole("dialog", { name: "Choisir une définition de départ" });
    await choice.getByRole("searchbox").fill("Spot 7");
    await choice.getByRole("button", { name: /Test Spot 7/ }).click();
    await choice.getByRole("button", { name: "Faire une copie" }).click();

    const editor = editorOf(page);
    await editor.getByRole("tab", { name: "Corrections du lieu" }).click();
    await editor.getByRole("combobox", { name: "Appareil du lieu" }).selectOption(fixedId);
    const toggle = editor.getByRole("button", { name: "Dépendances DMX…" });
    let begin!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    await page.route("**/commands/venue.fixture.dependencies.get", async route => {
      if (++reads === 1) {
        begin();
        await held;
      }
      await route.continue();
    });
    try {
      await toggle.click();
      await started;
      await toggle.click();
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    } finally {
      release();
    }
    const form = editor.getByRole("form", { name: "Dépendances DMX…" });
    await expect(form).toContainText("Ce modèle dans le mode « Standard »");
    expect(reads).toBe(1);
    await form.getByRole("button", { name: "Ajouter une condition" }).click();
    const selector = form.getByRole("combobox", { name: "Canal sélecteur" });
    await expect(selector).toBeFocused();
    await selector.selectOption({ label: "5 · Color Wheel" });
    await expect(form.getByRole("checkbox", { name: "5 · Color Wheel" })).toHaveCount(0);
    const first = form.getByRole("checkbox", { name: "1 · Pan", exact: true });
    await first.check();
    await selector.selectOption("");
    await expect(first).toBeChecked();
    await selector.selectOption({ label: "5 · Color Wheel" });
    await expect(first).toBeChecked();
    await first.uncheck();
    await form.getByRole("checkbox", { name: "6 · Dimmer" }).check();
    const min = form.getByRole("spinbutton", { name: "DMX minimum" });
    const max = form.getByRole("spinbutton", { name: "DMX maximum" });
    await min.fill("80");
    await max.fill("79");
    const save = form.getByRole("button", { name: "Enregistrer les dépendances" });
    await expect(save).toBeDisabled();
    await expect(form.getByText("Le minimum doit être inférieur ou égal au maximum.")).toBeVisible();
    await max.fill("255");
    await toggle.click();
    await toggle.click();
    await expect(min).toHaveValue("80");
    await save.click();
    await expect(editor.getByRole("status").filter({ hasText: "Correction enregistrée" })).toBeVisible();
    const expected = [{ selector: 4, min: 80, max: 255, blocked: [5] }];
    expect((await readDependencies("spot")).value.rules).toEqual([...baseline, ...expected]);
    await snap(form, "desktop-dmx-dependencies");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await form.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await snap(form, "phone-dmx-dependencies");

    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await openPage(page, "Console DMX");
    await page.getByRole("combobox", { name: "Univers" }).selectOption("2");
    const diagnostic = page.getByRole("region", { name: "Pourquoi ce canal 155" });
    await command(request, "dmx.set", { universe: 2, values: { 154: 80, 155: 120 } });
    await page.getByRole("button", { name: "Pourquoi ce canal 155", exact: true }).click();
    await expect(diagnostic).toContainText("U2.155 = 120");
    await expect(diagnostic).toContainText("Color Wheel (DMX 154) vaut de 80 à 255. Valeur calculée : 80.");
    await snap(diagnostic, "desktop-dmx-dependency-diagnostic");
    await command(request, "dmx.set", { universe: 2, channel: 154, value: 79 });
    await expect(diagnostic).not.toContainText("Selon la correction du lieu");
  } finally {
    await command(request, "dmx.release", { universe: 2, channels: [154, 155] });
    const { settingsVersion } = await readDependencies(fixedId);
    await command(request, "venue.fixture.dependencies.put", {
      fixture: fixedId, correctionTarget: { fixture: fixedId, version, settingsVersion }, rules: baseline,
    });
  }
});

test("edits inclusive no-fade ranges for the selected fixture mode", async ({ page, request }) => {
  const fixture = { id: fixedId, name: "Appareil à plages", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 150 };
  await command(request, "venue.fixture.put", { fixture });
  const source = { kind: "library", id: "shared/spot.qxf", action: "copy" };
  const opened = await command<{ version: string }>(request, "library.edit.open", { source });
  const readRanges = async (id: string) => {
    const { version } = await command<{ version: string }>(request, "library.edit.fixtures", { source, version: opened.version });
    const result = await command<{ settingsVersion: string; value: FadeRangesView }>(
      request, "venue.fixture.fadeRanges.get", { fixture: id, correctionTarget: { fixture: id, version } },
    );
    return { ...result, version };
  };
  const { value: { rules: baseline } } = await readRanges("spot");
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openLibrary(page);
    await page.getByRole("button", { name: "Partir d’un modèle" }).click();
    const choice = page.getByRole("dialog", { name: "Choisir une définition de départ" });
    await choice.getByRole("searchbox").fill("Spot 7");
    await choice.getByRole("button", { name: /Test Spot 7/ }).click();
    await choice.getByRole("button", { name: "Faire une copie" }).click();
    const editor = editorOf(page);
    await editor.getByRole("tab", { name: "Corrections du lieu" }).click();
    const fixtureSelector = editor.getByRole("combobox", { name: "Appareil du lieu" });
    await fixtureSelector.selectOption(fixedId);
    const toggle = editor.getByRole("button", { name: "Plages sans fondu…" });
    await toggle.click();
    const form = editor.getByRole("form", { name: "Plages sans fondu…" });
    await expect(form).toContainText("Ce modèle dans le mode « Standard »");
    await expect(form).toContainText("0 à 255, bornes incluses");
    const add = form.getByRole("button", { name: "Ajouter une plage" });
    await add.click();
    const first = form.getByRole("group", { name: "Plage 1", exact: true });
    const channel = first.getByRole("combobox", { name: "Canal DMX" });
    await expect(channel).toBeFocused();
    await expect(channel.getByRole("option", { name: /Pan|Tilt|Color Wheel/ })).toHaveCount(0);
    await channel.selectOption({ label: "6 · Dimmer" });
    const min = first.getByRole("spinbutton", { name: "DMX minimum" });
    const max = first.getByRole("spinbutton", { name: "DMX maximum" });
    const save = form.getByRole("button", { name: "Enregistrer les plages" });
    await min.fill("80");
    await max.fill("79");
    await expect(save).toBeDisabled();
    await expect(first).toContainText("Le minimum doit être inférieur ou égal au maximum.");
    await max.fill("256");
    await expect(save).toBeDisabled();
    await expect(max).toHaveAccessibleDescription("Saisissez un nombre entier de 0 à 255.");
    await max.fill("80");
    await toggle.click();
    await toggle.click();
    await expect(min).toHaveValue("80");
    await add.click();
    const second = form.getByRole("group", { name: "Plage 2", exact: true });
    await second.getByRole("combobox", { name: "Canal DMX" }).selectOption({ label: "6 · Dimmer" });
    await second.getByRole("spinbutton", { name: "DMX minimum" }).fill("245");
    await second.getByRole("spinbutton", { name: "DMX maximum" }).fill("255");
    await save.click();
    await expect(editor.getByRole("status").filter({ hasText: "Correction enregistrée" })).toBeVisible();
    expect((await readRanges("spot")).value.rules).toEqual([
      ...baseline, { offset: 5, min: 80, max: 80 }, { offset: 5, min: 245, max: 255 },
    ]);
    await snap(form, "desktop-dmx-no-fade-ranges");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await form.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await second.getByRole("button", { name: "Retirer la plage" }).click();
    await expect(add).toBeFocused();
    await save.click();
    await expect(save).toBeDisabled();
    expect((await readRanges("spot")).value.rules).toEqual([...baseline, { offset: 5, min: 80, max: 80 }]);

    await snap(form, "phone-dmx-no-fade-ranges");

    await command(request, "venue.fixture.put", { fixture: { ...fixture, mode: "Basic" } });
    await expect(fixtureSelector).toHaveValue("");
    await fixtureSelector.selectOption(fixedId);
    await toggle.click();
    await expect(form).toContainText("Ce modèle dans le mode « Basic »");
    await expect(form).toContainText("Aucune plage sans fondu déclarée.");
    await form.getByRole("button", { name: "Ajouter une plage" }).click();
    await expect(form.getByRole("option", { name: "3 · Dimmer" })).toHaveCount(1);
    await expect(form.getByRole("option", { name: "6 · Dimmer" })).toHaveCount(0);
  } finally {
    const { settingsVersion, version } = await readRanges("spot");
    await command(request, "venue.fixture.fadeRanges.put", {
      fixture: "spot", correctionTarget: { fixture: "spot", version, settingsVersion }, rules: baseline,
    });
  }
});

test("opens the effective shared definition without a copy and saves the patched mode as a copy for this venue", async ({ page, request }) => {
  const model = "Barre couleur";
  const filename = "test-editor-colour.qxf";
  const shared = `shared/${filename}`;
  const source = { kind: "library", id: shared, action: "copy" };
  const xml = `<FixtureDefinition><Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>LED Bar (Pixels)</Type>
    <Channel Name="Emitter A"><Group>Nothing</Group></Channel><Channel Name="Emitter B"><Group>Nothing</Group></Channel><Channel Name="Emitter C"><Group>Nothing</Group></Channel>
    <Mode Name="Short"><Channel Number="0">Emitter A</Channel></Mode>
    <Mode Name="Pixels"><Channel Number="0">Emitter A</Channel><Channel Number="1">Emitter B</Channel><Channel Number="2">Emitter C</Channel></Mode>
    </FixtureDefinition>`;
  await command(request, "fixture.definition.add", { name: filename, xml });
  await command(request, "venue.fixture.put", { fixture: { id: fixedId, name: "Barre test éditeur", manufacturer, model, mode: "Pixels", universe: 2, address: 101 } });
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openLibrary(page);
    const fromLibrary = page.getByRole("button", { name: `Modifier la définition de ${manufacturer} ${model}`, exact: true });
    await fromLibrary.click();
    // reading a shared definition writes nothing: no copy, no confirmation
    await expect(editorOf(page)).toContainText("La consulter ne crée aucune copie.");
    await snap(editorOf(page), "desktop-shared-open");
    await editorOf(page).getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(editorOf(page)).toHaveCount(0);
    await expect(fromLibrary).toBeFocused();
    expect((await command<{ definitions: { id: string }[] }>(request, "library.list")).definitions.some(({ id }) => id === `venue/${filename}`)).toBe(false);
    const fixture = async () => (await command<{ id: string; definition: { id: string; mode: string } }[]>(request, "venue.fixture.list"))
      .find(({ id }) => id === fixedId)?.definition;
    expect(await fixture()).toMatchObject({ id: shared, mode: "Pixels" });
    await snap(page.locator(".library-page"), "desktop-edit-definition");

    await page.setViewportSize({ width: 390, height: 844 });
    await openPage(page, "Lieu", true);
    await page.getByRole("button", { name: "Modifier la définition de Barre test éditeur", exact: true }).click();
    const editor = editorOf(page);
    await expect(editor.getByRole("tab", { name: "Modes" })).toHaveAttribute("aria-selected", "true");
    await expect(editor.getByRole("textbox", { name: "Nom du mode" })).toHaveValue("Pixels");
    await snap(editor, "phone-patched-definition");
    expect(await fixture()).toMatchObject({ id: shared, mode: "Pixels" });

    await editor.getByRole("tab", { name: "Canaux" }).click();
    for (const [position, component] of ["Red", "Green", "Blue"].entries()) {
      await editor.getByRole("combobox", { name: "Canal", exact: true }).selectOption({ label: `${position + 1} · Emitter ${"ABC"[position]}` });
      await editor.getByRole("combobox", { name: "Couleur de la LED" }).selectOption(component);
    }
    await snap(editor, "phone-led-component");
    await editor.getByRole("tab", { name: "Modes" }).click();
    await editor.getByText("Têtes et zones", { exact: true }).click();
    await editor.getByRole("button", { name: "Ajouter une tête" }).click();
    const head = editor.getByRole("group", { name: "Tête 1" });
    for (const [position, name] of ["A", "B", "C"].entries()) {
      await head.getByRole("checkbox", { name: `${position + 1} · Emitter ${name}` }).check();
    }
    await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
    await expect(editor.getByRole("button", { name: "Modifier pour tous", exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Copie pour ce lieu", exact: true }).click();
    await expect(editor.getByText("Dossier privé du lieu", { exact: true })).toBeVisible();
    // the copy is created by the confirmation only: the review still reads the shared file
    expect(await fixture()).toMatchObject({ id: shared, mode: "Pixels" });
    await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
    await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
    expect(await fixture()).toMatchObject({ id: `venue/${filename}`, mode: "Pixels" });
    const channels = await command<{ id: string; channels: { color?: string }[] }[]>(request, "venue.fixture.channels");
    expect(channels.find(({ id }) => id === fixedId)?.channels.map(({ color }) => color)).toEqual(["red", "green", "blue"]);
    const saved = await command<{ xml: string }>(request, "library.get", { id: `venue/${filename}` });
    expect(parseQxf(saved.xml).modes[1]?.heads).toEqual([[0, 1, 2]]);
    const original = await command<{ draft: QxfDraft }>(request, "library.edit.open", { source });
    expect(original.draft.channels.map(({ group }) => group)).toEqual(["Nothing", "Nothing", "Nothing"]);
  } finally {
    await command(request, "venue.fixture.delete", { id: fixedId });
    await command(request, "library.delete", { id: shared });
  }
});

test("edits a used shared definition for everyone: renaming a function writes no copy and no DMX report", async ({ page, request }) => {
  const model = "Lyre gobo partagée";
  const filename = "test-editor-shared-gobo.qxf";
  const shared = `shared/${filename}`;
  const xml = `<FixtureDefinition><Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>Moving Head</Type>
    <Channel Name="Dimmer" Preset="IntensityDimmer"/>
    <Channel Name="Gobo"><Group Byte="0">Gobo</Group><Capability Min="0" Max="127">Open</Capability><Capability Min="128" Max="255">Dots</Capability></Channel>
    <Mode Name="Standard"><Channel Number="0">Dimmer</Channel><Channel Number="1">Gobo</Channel></Mode>
    </FixtureDefinition>`;
  await command(request, "fixture.definition.add", { name: filename, xml });
  await command(request, "venue.fixture.put", { fixture: { id: fixedId, name: "Lyre test partagée", manufacturer, model, mode: "Standard", universe: 2, address: 201 } });
  const writes: string[] = [];
  page.on("request", (call) => {
    const name = /\/commands\/(library\.(?:duplicate|edit|delete)|fixture\.definition\.add)$/.exec(call.url())?.[1];
    if (name && !(call.postDataJSON() as { dryRun?: boolean } | null)?.dryRun) writes.push(name);
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openLibrary(page);
  await page.getByRole("button", { name: `Modifier la définition de ${manufacturer} ${model}`, exact: true }).click();
  const editor = editorOf(page);
  await editor.getByRole("tab", { name: "Canaux" }).click();
  await editor.getByRole("combobox", { name: "Canal", exact: true }).selectOption({ label: "2 · Gobo" });
  const ranges = editor.getByRole("textbox", { name: "Nom de la plage", exact: true });
  await expect(ranges.nth(1)).toHaveValue("Dots");
  expect(writes, "opening and editing the draft writes nothing").toEqual([]);
  await ranges.nth(1).fill("Stars");
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  const everyone = editor.getByRole("button", { name: "Modifier pour tous", exact: true });
  await expect(everyone).toBeVisible();
  await expect(editor.getByRole("button", { name: "Copie pour ce lieu", exact: true })).toBeVisible();
  await expect(editor.getByRole("heading", { name: "Enregistrer une définition partagée" })).toBeFocused();
  await snap(editor, "desktop-shared-choice");
  await everyone.click();
  await expect(editor.getByText("Fichier partagé de la bibliothèque", { exact: true })).toBeVisible();
  await expect(editor.getByRole("heading", { name: "Autres lieux touchés" })).toBeVisible();
  await expect(editor.getByText("Report DMX", { exact: true })).toHaveCount(0);
  await snap(editor, "desktop-shared-review");
  expect(writes).toEqual([]);
  await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  expect(writes).toEqual(["library.edit"]);
  const saved = await command<{ xml: string }>(request, "library.get", { id: shared });
  expect(saved.xml).toContain("Stars");
  expect(saved.xml).not.toContain("Dots");
  const library = await command<{ definitions: { id: string }[] }>(request, "library.list");
  expect(library.definitions.some(({ id }) => id === `venue/${filename}`)).toBe(false);
  const fixtures = await command<{ id: string; definition: { id: string; mode: string } }[]>(request, "venue.fixture.list");
  expect(fixtures.find(({ id }) => id === fixedId)?.definition).toMatchObject({ id: shared, mode: "Standard" });
});

test("lets a read-only account consult a shared definition without any way to save it", async ({ page }) => {
  page.setDefaultTimeout(5000);
  await loginWithPin(page, "1357");
  await openPage(page, "Bibliothèque", true);
  await page.getByRole("button", { name: "Consulter la définition de Test Spot 7", exact: true }).click();
  const editor = editorOf(page);
  await expect(editor).toContainText("Lecture seule");
  await expect(editor.getByRole("tab", { name: "Canaux" })).toBeVisible();
  await expect(editor.getByRole("tab", { name: "Simulation DMX" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Vérifier avant d’enregistrer" })).toHaveCount(0);
  await expect(editor.getByRole("textbox", { name: "Modèle", exact: true })).toBeDisabled();
  // the channels and modes can still be browsed, not changed
  await editor.getByRole("tab", { name: "Canaux" }).click();
  const picker = editor.getByRole("combobox", { name: "Canal", exact: true });
  await expect(picker).toBeEnabled();
  const name = editor.getByRole("textbox", { name: "Nom du canal", exact: true });
  const first = await name.inputValue();
  await picker.selectOption({ index: 1 });
  await expect(name).not.toHaveValue(first);
  await expect(name).toBeDisabled();
  await expect(editor.getByRole("button", { name: "Ajouter un canal", exact: true })).toHaveCount(0);
  await editor.getByRole("tab", { name: "Modes" }).click();
  await expect(editor.getByRole("combobox", { name: "Modes", exact: true })).toBeEnabled();
  await expect(editor.getByRole("textbox", { name: "Nom du mode", exact: true })).toBeDisabled();
  await snap(editor, "desktop-read-only");
});

test.describe("on a touch phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("the two ways of saving a shared definition are 44 x 44 px targets", async ({ page }) => {
    const model = "Lyre tactile partagée";
    const filename = "test-editor-touch-shared.qxf";
    const xml = `<FixtureDefinition><Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>Moving Head</Type>
      <Channel Name="Dimmer" Preset="IntensityDimmer"/>
      <Channel Name="Gobo"><Group Byte="0">Gobo</Group><Capability Min="0" Max="127">Open</Capability><Capability Min="128" Max="255">Dots</Capability></Channel>
      <Mode Name="Standard"><Channel Number="0">Dimmer</Channel><Channel Number="1">Gobo</Channel></Mode>
      </FixtureDefinition>`;
    await command(page.request, "fixture.definition.add", { name: filename, xml });
    await openLibrary(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "a coarse pointer").toBe(true);
    await page.getByRole("button", { name: `Modifier la définition de ${manufacturer} ${model}`, exact: true }).click();
    const editor = editorOf(page);
    await editor.getByRole("tab", { name: "Canaux" }).click();
    await editor.getByRole("combobox", { name: "Canal", exact: true }).selectOption({ label: "2 · Gobo" });
    await editor.getByRole("textbox", { name: "Nom de la plage", exact: true }).nth(1).fill("Stars");
    await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
    for (const name of ["Modifier pour tous", "Copie pour ce lieu"]) {
      const box = (await editor.getByRole("button", { name, exact: true }).boundingBox())!;
      expect(box.height, `${name}: height`).toBeGreaterThanOrEqual(44);
      expect(box.width, `${name}: width`).toBeGreaterThanOrEqual(44);
    }
  });
});

test("keeps an in-flight copy for this venue and old library rows bound to their original venue", async ({ page, request }) => {
  const open = (await command<{ id: string; active: boolean }[]>(request, "venue.list")).find(({ active }) => active);
  if (!open) throw new Error("Expected an active venue");
  const other = await command<{ id: string; venue: string }>(request, "show.create", { name: "Show test copie définition", venue: "new", open: false });
  let releaseCopy!: () => void;
  let copySent!: () => void;
  let releaseRows!: () => void;
  const copyReady = new Promise<void>((resolve) => { copySent = resolve; });
  const copyHeld = new Promise<void>((resolve) => { releaseCopy = resolve; });
  const rowsHeld = new Promise<void>((resolve) => { releaseRows = resolve; });
  let holdRows = false;
  let editorOpened = 0;
  let copyStatus: number | undefined;
  page.on("request", (call) => {
    if (call.url().endsWith("/commands/library.edit.open")) editorOpened++;
  });
  let bodyError: unknown;
  let cleanupFailures: string[] = [];
  const ownCopy = async () => (await command<{ definitions: { id: string }[] }>(request, "library.list")).definitions.some(({ id }) => id === "venue/spot.qxf");
  try {
    await openLibrary(page);
    const edit = page.getByRole("button", { name: "Modifier la définition de Test Spot 7", exact: true });
    await edit.click();
    await page.route("**/commands/library.list", async (route) => {
      if (holdRows) await rowsHeld;
      await route.continue();
    });
    // the confirmation of « Copie pour ce lieu » is held until the venue has changed: the copy is created by it, or not at all
    await page.route("**/commands/library.edit", async (route) => {
      if ((route.request().postDataJSON() as { dryRun?: boolean }).dryRun) return route.continue();
      copySent();
      await copyHeld;
      const response = await route.fetch();
      copyStatus = response.status();
      await route.fulfill({ response });
    });
    const editor = editorOf(page);
    await editor.getByRole("button", { name: "Vérifier avant d’enregistrer", exact: true }).click();
    await editor.getByRole("button", { name: "Copie pour ce lieu", exact: true }).click();
    await expect(editor.getByText("Dossier privé du lieu", { exact: true })).toBeVisible();
    expect(await ownCopy(), "the review writes nothing").toBe(false);
    const copyResponse = page.waitForResponse((response) => response.url().endsWith("/commands/library.edit") &&
      !(response.request().postDataJSON() as { dryRun?: boolean }).dryRun);
    copyResponse.catch(() => undefined);
    await editor.getByRole("button", { name: "Enregistrer la définition", exact: true }).click();
    await copyReady;
    holdRows = true;
    await command(request, "show.venue.set", { venue: other.venue });
    const warning = page.getByRole("dialog", { name: "Modifier la définition", exact: true });
    await expect(warning.getByRole("alert")).toContainText("Le show ou le lieu ouvert a changé.");
    releaseCopy();
    await copyResponse;
    expect(copyStatus).toBe(409);
    await warning.getByRole("button", { name: "Fermer", exact: true }).click();
    expect(editorOpened).toBe(1);
    await expect(editorOf(page)).toHaveCount(0);
    await expect(edit).toBeDisabled();
    releaseRows();
    await expect(edit).toBeEnabled();
    expect(await ownCopy()).toBe(false);
    await command(request, "show.venue.set", { venue: open.id });
    expect(await ownCopy(), "no copy was created in the original venue either").toBe(false);
  } catch (error) {
    bodyError = error;
  } finally {
    releaseRows();
    releaseCopy();
    // each step on its own: a failed one must not leave the extra show to the next tests
    const steps: [string, () => Promise<unknown>][] = [
      ["reopen the venue", () => command(request, "show.venue.set", { venue: open.id })],
      ["remove a copy", async () => { if (await ownCopy()) await command(request, "library.delete", { id: "venue/spot.qxf" }); }],
      ["remove the extra show", () => command(request, "show.delete", { id: other.id })],
    ];
    const failed: string[] = [];
    for (const [name, step] of steps) await step().catch((error: unknown) => { failed.push(`${name}: ${String(error)}`); });
    cleanupFailures = failed;
  }
  // the scenario's own failure first, with the cleanup steps that failed after it: neither hides the other
  const cleanupNote = cleanupFailures.length ? `cleanup steps that failed: ${cleanupFailures.join("; ")}` : "";
  if (bodyError) {
    const error = bodyError instanceof Error ? bodyError : new Error("the scenario failed", { cause: bodyError });
    if (cleanupNote) error.message += `\n${cleanupNote}`;
    throw error;
  }
  if (cleanupNote) throw new Error(cleanupNote);
});

test("blocks « Modifier pour tous » for a mode another venue uses, offers the copy there, and « Retour » leaves nothing", async ({ page, request }) => {
  const model = "Lyre partagée ailleurs";
  const filename = "test-editor-shared-elsewhere.qxf";
  const xml = `<FixtureDefinition><Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>Moving Head</Type>
    <Channel Name="Dimmer" Preset="IntensityDimmer"/>
    <Channel Name="Gobo"><Group Byte="0">Gobo</Group><Capability Min="0" Max="127">Open</Capability><Capability Min="128" Max="255">Dots</Capability></Channel>
    <Mode Name="Standard"><Channel Number="0">Dimmer</Channel><Channel Number="1">Gobo</Channel></Mode>
    </FixtureDefinition>`;
  const open = (await command<{ id: string; active: boolean }[]>(request, "venue.list")).find(({ active }) => active);
  if (!open) throw new Error("Expected an active venue");
  await command(request, "fixture.definition.add", { name: filename, xml });
  const other = await command<{ id: string; venue: string }>(request, "show.create", { name: "Show test autre lieu", venue: "new", open: false });
  const far = "definition-editor-far";
  let farPatched = false;
  let bodyError: unknown;
  const writes: string[] = [];
  page.on("request", (call) => {
    if (/\/commands\/library\.(?:duplicate|edit)$/.test(call.url()) && !(call.postDataJSON() as { dryRun?: boolean } | null)?.dryRun) writes.push(call.url());
  });
  try {
    await command(request, "show.venue.set", { venue: other.venue });
    await command(request, "venue.fixture.put", { fixture: { id: far, name: "Lyre test ailleurs", manufacturer, model, mode: "Standard", universe: 1, address: 501 } });
    farPatched = true;
    await command(request, "show.venue.set", { venue: open.id });
    await command(request, "venue.fixture.put", { fixture: { id: fixedId, name: "Lyre test ici", manufacturer, model, mode: "Standard", universe: 2, address: 221 } });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openLibrary(page);
    await page.getByRole("button", { name: `Modifier la définition de ${manufacturer} ${model}`, exact: true }).click();
    const editor = editorOf(page);
    await expect(editor.getByText("définition partagée", { exact: true })).toBeVisible();
    await editor.getByRole("tab", { name: "Modes" }).click();
    await editor.getByRole("button", { name: "Descendre Dimmer", exact: true }).click();
    await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
    await expect(editor.getByText("Autres lieux qui l’utilisent : 1.", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Modifier pour tous", exact: true }).click();
    const blockers = editor.locator(".qxf-save-blockers");
    await expect(blockers).toContainText("« Show test autre lieu »");
    await expect(blockers).toContainText("copie pour ce lieu");
    await expect(editor.getByRole("button", { name: "Enregistrer la définition" })).toBeDisabled();
    await snap(editor, "desktop-shared-blocked");
    await blockers.getByRole("button", { name: "Copie pour ce lieu", exact: true }).click();
    await expect(editor.getByText("Dossier privé du lieu", { exact: true })).toBeVisible();
    await snap(editor, "desktop-copy-review");
    await editor.getByRole("button", { name: "Revenir au brouillon", exact: true }).click();
    const library = await command<{ definitions: { id: string }[] }>(request, "library.list");
    expect(library.definitions.some(({ id }) => id === `venue/${filename}`)).toBe(false);
    expect(writes).toEqual([]);
  } catch (error) {
    bodyError = error;
  }
  // the other venue goes before the definition: a patched shared file could not be removed by the cleanup
  const failed: string[] = [];
  const step = async (name: string, work: () => Promise<unknown>) => { await work().catch((error: unknown) => { failed.push(`${name}: ${String(error)}`); }); };
  if (farPatched) {
    await step("open the other venue", () => command(request, "show.venue.set", { venue: other.venue }));
    await step("remove its fixture", () => command(request, "venue.fixture.delete", { id: far, force: true }));
  }
  await step("reopen the venue", () => command(request, "show.venue.set", { venue: open.id }));
  await step("remove the extra show", () => command(request, "show.delete", { id: other.id }));
  if (bodyError) throw bodyError instanceof Error ? bodyError : new Error("the scenario failed", { cause: bodyError });
  if (failed.length) throw new Error(`cleanup steps that failed: ${failed.join("; ")}`);
});
