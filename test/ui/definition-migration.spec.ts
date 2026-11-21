import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { QxfDraft } from "../../src/plugins/light/venue/qxf-draft.js";

const manufacturer = "Test Migration";
const model = "Wash report";
const fixtureId = "qxf-migration-wash";
const neighborId = "qxf-migration-neighbor";
const lookId = "qxf-migration-look";
const faderId = "qxf-migration-fader";
const peerName = "Show de reprise";
const renamedPeer = "Show de reprise bis";
const xml = `<?xml version="1.0"?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
  <Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>Color Changer</Type>
  <Channel Name="Red"><Group Byte="0">Colour</Group><Colour>Red</Colour></Channel>
  <Channel Name="Green"><Group Byte="0">Colour</Group><Colour>Green</Colour></Channel>
  <Channel Name="Blue"><Group Byte="0">Colour</Group><Colour>Blue</Colour></Channel>
  <Channel Name="Amber"><Group Byte="0">Colour</Group><Colour>Amber</Colour></Channel>
  <Mode Name="Standard"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel><Channel Number="2">Blue</Channel></Mode>
</FixtureDefinition>`;

async function command<T = unknown>(request: APIRequestContext, name: string, data: unknown = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  if (!response.ok()) throw new Error(`${name}: ${response.status()} ${await response.text()}`);
  return ((await response.json()) as { result: T }).result;
}

const shows = (request: APIRequestContext) => command<{ id: string; active: boolean; name: string }[]>(request, "show.list");
const definitions = (request: APIRequestContext) =>
  command<{ definitions: { id: string; manufacturer: string }[] }>(request, "library.list");
const look = (request: APIRequestContext) =>
  command<{ channels: { targets: { fixture: string; offset: number }[]; steps: number[][] } }>(request, "look.get", { id: lookId });
const faders = (request: APIRequestContext) =>
  command<{ id: string; channels: { fixture: string; offset: number }[]; level: number }[]>(request, "fader.list");

async function seed(request: APIRequestContext, exitFade = 0, definition = xml): Promise<void> {
  const source = { kind: "import", base64: Buffer.from(definition).toString("base64") };
  const opened = await command<{ draft: QxfDraft; version: string }>(request, "library.edit.open", { source });
  const { token } = await command<{ token: string }>(request, "library.edit", { source, ...opened, dryRun: true });
  await command(request, "library.edit", { source, ...opened, token });
  await command(request, "venue.fixture.put", { fixture: { id: fixtureId, name: "Wash de test", manufacturer, model, mode: "Standard", universe: 1, address: 100 } });
  const { canvas } = await command<{ canvas: string }>(request, "look.get", { id: "checker" });
  await command(request, "look.put", { look: {
    id: lookId, name: "Bleu témoin", canvas, technique: { kind: "aucune" },
    timing: { every: { seconds: 1 }, exitFade },
    channels: { targets: [{ fixture: fixtureId, offset: 2 }], steps: [[73]] },
  } });
}

async function writeConcurrentNote(request: APIRequestContext, notes: string): Promise<void> {
  const entry = (await definitions(request)).definitions.find((row) => row.manufacturer === manufacturer);
  if (!entry) throw new Error("Test fixture definition missing");
  const source = { kind: "library", action: "edit", id: entry.id };
  const { draft, version } = await command<{ draft: QxfDraft; version: string }>(request, "library.edit.open", { source });
  const change = { source, version, draft: { ...draft, notes } };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...change, dryRun: true });
  await command(request, "library.edit", { ...change, token });
}

async function openEditor(page: Page, width: number, height: number): Promise<Locator> {
  await page.setViewportSize({ width, height });
  await page.goto("/#token=ui-test-token");
  await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
  await page.getByRole("searchbox").fill(model);
  await page.getByRole("button", { name: `Actions sur ${manufacturer} ${model}`, exact: true }).click();
  await page.getByRole("button", { name: "Modifier la définition…", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
  await editor.getByRole("tab", { name: "Modes" }).click();
  return editor;
}

async function snap(target: Locator, name: string): Promise<void> {
  const folder = process.env.UI_T39_MIGRATION_SCREENSHOTS;
  if (folder) await target.screenshot({ path: `${folder}/${name}.png`, animations: "disabled" });
}

test.afterEach(async ({ request }) => {
  const open = (await shows(request)).find((row) => row.active);
  if (open?.name === peerName || open?.name === renamedPeer) await command(request, "show.open", { id: "default" });
  for (const show of await shows(request)) if (show.name === peerName || show.name === renamedPeer) await command(request, "show.delete", { id: show.id });
  const looks = await command<{ id: string }[]>(request, "look.list");
  if (looks.some(({ id }) => id === lookId)) await command(request, "look.delete", { id: lookId });
  if ((await faders(request)).some(({ id }) => id === faderId)) await command(request, "fader.delete", { id: faderId });
  const fixtures = await command<{ id: string }[]>(request, "venue.fixture.list");
  for (const id of [fixtureId, neighborId]) if (fixtures.some((row) => row.id === id)) await command(request, "venue.fixture.delete", { id });
  const library = await definitions(request);
  for (const row of library.definitions.filter((item) => item.manufacturer === manufacturer)) await command(request, "library.delete", { id: row.id, force: true });
});

test("reviews separate DMX overlap and shared show confirmations, saves and restores references", async ({ page, request }) => {
  await seed(request);
  await command(request, "venue.fixture.put", { fixture: { id: neighborId, name: "Voisin de test", manufacturer: "Generic", model: "Generic", mode: "1 Channel", universe: 1, address: 103 } });
  const current = (await shows(request)).find(({ active }) => active)!;
  const peer = await command<{ id: string }>(request, "show.create", { name: peerName, from: current.id, open: false });
  await command(request, "fader.put", { fader: { id: faderId, name: "Fader témoin", channels: [{ fixture: fixtureId, offset: 2 }], level: 0.1 } });
  const editor = await openEditor(page, 1440, 1000);
  await editor.getByRole("button", { name: "Monter Blue", exact: true }).click();
  await editor.getByRole("button", { name: "Monter Blue", exact: true }).click();
  await editor.getByRole("button", { name: "Ajouter au mode", exact: true }).click();
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  const report = editor.getByRole("region", { name: "Report DMX", exact: true });
  await expect(report).toContainText("Wash de test");
  await expect(report).toContainText("U1 · 100–102 → U1 · 100–103");
  await report.getByText("Positions des canaux (3)", { exact: true }).click();
  await expect(report).toContainText("Blue · 3 → 1");
  await report.getByText(`${peerName} (1)`, { exact: true }).click();
  await expect(report).toContainText("Bleu témoin · Look · Wash de test · Blue · 3 → 1");
  const force = report.getByRole("checkbox", { name: "Confirmer les chevauchements DMX affichés" });
  const shared = report.getByRole("checkbox", { name: "Appliquer le report à ces shows" });
  await expect(force).not.toBeChecked();
  await expect(shared).not.toBeChecked();
  await snap(editor, "desktop-shared-overlap");
  const save = editor.getByRole("button", { name: "Enregistrer la définition", exact: true });
  await expect(save).toBeDisabled();
  await shared.check();
  await editor.getByRole("button", { name: "Recalculer l’aperçu DMX" }).click();
  await expect(save).toBeDisabled();
  await expect(shared).toBeChecked();
  await force.check();
  await command(request, "show.rename", { id: peer.id, name: renamedPeer });
  await editor.getByRole("button", { name: "Recalculer l’aperçu DMX" }).click();
  await expect(report).toContainText(renamedPeer);
  await expect(force).not.toBeChecked();
  await expect(shared).not.toBeChecked();
  await expect(save).toBeDisabled();
  await force.check();
  await shared.check();
  await command(request, "fader.level", { id: faderId, level: 0.37 });
  await editor.getByRole("button", { name: "Recalculer l’aperçu DMX" }).click();
  await expect(force).not.toBeChecked();
  await expect(shared).not.toBeChecked();
  await expect(save).toBeDisabled();
  await force.check();
  await shared.check();
  await editor.getByRole("button", { name: "Recalculer l’aperçu DMX" }).click();
  await expect(save).toBeEnabled();
  expect((await look(request)).channels.targets[0]?.offset).toEqual(2);
  await save.click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  expect((await look(request)).channels).toEqual({ targets: [{ fixture: fixtureId, offset: 0 }], steps: [[73]] });
  expect((await faders(request)).find(({ id }) => id === faderId)).toMatchObject({ channels: [{ fixture: fixtureId, offset: 0 }], level: 0.37 });

  await editor.getByRole("button", { name: "Annuler l’enregistrement…" }).click();
  const restore = editor.getByRole("button", { name: "Restaurer cette version", exact: true });
  await expect(restore).toBeDisabled();
  await expect(editor.getByText("Fichiers dans cette version", { exact: true })).toBeVisible();
  await expect(force).toHaveCount(0);
  await shared.check();
  await editor.getByRole("button", { name: "Recalculer l’aperçu DMX" }).click();
  await expect(editor.getByRole("heading", { name: "Aperçu de la restauration" })).toBeFocused();
  await restore.click();
  await expect(editor.getByRole("status").filter({ hasText: "Version restaurée." })).toBeVisible();
  expect((await look(request)).channels.targets[0]?.offset).toEqual(2);
  expect((await faders(request)).find(({ id }) => id === faderId)).toMatchObject({ channels: [{ fixture: fixtureId, offset: 2 }], level: 0.37 });
  await command(request, "show.open", { id: peer.id });
  try { expect((await look(request)).channels).toEqual({ targets: [{ fixture: fixtureId, offset: 2 }], steps: [[73]] }); }
  finally { await command(request, "show.open", { id: current.id }); }
});

test("maps a renamed mode and keeps the draft when the restoration source changes", async ({ page, request }) => {
  await seed(request);
  const editor = await openEditor(page, 820, 1180);
  await editor.getByRole("textbox", { name: "Nom du mode", exact: true }).fill("Scène");
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  const mapping = editor.getByRole("combobox", { name: "Mode de remplacement pour Standard" });
  await expect(mapping).toHaveValue("");
  await expect(editor.getByRole("button", { name: "Enregistrer la définition" })).toBeDisabled();
  await snap(editor, "tablet-mode-mapping");
  await mapping.selectOption("Scène");
  await editor.getByRole("button", { name: "Recalculer l’aperçu DMX" }).click();
  await expect(editor.getByRole("region", { name: "Report DMX" })).toContainText("Standard → Scène");
  await editor.getByRole("button", { name: "Enregistrer la définition" }).click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  await editor.getByRole("tab", { name: "Identité" }).click();
  const notes = editor.getByRole("textbox", { name: "Notes", exact: true });
  await notes.fill("Brouillon local");
  const undo = editor.getByRole("button", { name: "Annuler l’enregistrement…" });
  const inverseMapping = editor.getByRole("combobox", { name: "Mode de remplacement pour Scène" });
  const recalculate = editor.getByRole("button", { name: "Recalculer l’aperçu DMX" });
  const restore = editor.getByRole("button", { name: "Restaurer cette version", exact: true });
  const reload = editor.getByRole("button", { name: "Rouvrir la définition" });
  await writeConcurrentNote(request, "Note avant le premier aperçu");
  page.once("dialog", async (dialog) => { await dialog.accept(); });
  await undo.click();
  await expect(editor.getByRole("alert")).toContainText("La définition d’origine a changé.");
  await expect(inverseMapping).toHaveCount(0);
  await expect(restore).toHaveCount(0);
  await expect(undo).toBeDisabled();
  await expect(notes).toHaveValue("Brouillon local");
  page.once("dialog", async (dialog) => { await dialog.accept(); });
  await reload.click();
  await expect(notes).toHaveValue("Note avant le premier aperçu");
  await notes.fill("Brouillon local");
  page.once("dialog", async (dialog) => { await dialog.accept(); });
  await undo.click();
  await inverseMapping.selectOption("Standard");
  await writeConcurrentNote(request, "Note de l’autre session");
  await recalculate.click();
  await expect(editor.getByRole("alert")).toContainText("La définition d’origine a changé.");
  await expect(restore).toBeDisabled();
  await snap(editor, "tablet-stale-restore-source");
  await editor.getByRole("button", { name: "Revenir au brouillon" }).click();
  await expect(notes).toHaveValue("Brouillon local");
  await expect(undo).toBeDisabled();
  page.once("dialog", async (dialog) => { await dialog.dismiss(); });
  await reload.click();
  await expect(notes).toHaveValue("Brouillon local");
  page.once("dialog", async (dialog) => { await dialog.accept(); });
  await reload.click();
  await expect(notes).toHaveValue("Note de l’autre session");
  await undo.click();
  await inverseMapping.selectOption("Standard");
  await recalculate.click();
  await restore.click();
  await expect(editor.getByRole("status").filter({ hasText: "Version restaurée." })).toBeVisible();
  const fixtures = await command<{ id: string; mode: string }[]>(request, "venue.fixture.list");
  expect(fixtures.find(({ id }) => id === fixtureId)?.mode).toBe("Standard");
});

test("hides shared confirmation while an outgoing fade would lose a channel", async ({ page, request }) => {
  await seed(request, 30);
  const current = (await shows(request)).find(({ active }) => active)!;
  await command(request, "show.create", { name: peerName, open: false, venue: "current" });
  await command(request, "look.go", { id: lookId });
  await command(request, "look.stop", { id: lookId });
  const { canvas } = await command<{ canvas: string }>(request, "look.get", { id: lookId });
  await command(request, "look.put", { look: { id: lookId, name: "Bleu témoin", canvas, technique: { kind: "aucune" } } });
  const editor = await openEditor(page, 390, 844);
  await editor.getByRole("button", { name: "Retirer Blue", exact: true }).click();
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  const report = editor.getByRole("region", { name: "Report DMX" });
  await expect(report.getByRole("heading", { name: "Shows qui partagent le lieu" })).toBeVisible();
  await expect(report.getByRole("checkbox", { name: "Appliquer le report à ces shows" })).toHaveCount(0);
  const refusal = editor.getByRole("alert").filter({ hasText: "Enregistrement bloqué" });
  await expect(refusal).toContainText("Le look en lecture « Bleu témoin » perdrait le canal");
  await expect(editor.getByRole("button", { name: "Enregistrer la définition" })).toBeDisabled();
  await refusal.scrollIntoViewIfNeeded();
  await snap(editor, "phone-outgoing-fade");
  expect((await shows(request)).find(({ active }) => active)?.id).toBe(current.id);
});

test("confirms stored losses independently of sharing and restores a lost raw look column", async ({ page, request }) => {
  await seed(request);
  const current = (await shows(request)).find(({ active }) => active)!;
  await command(request, "show.create", { name: peerName, from: current.id, open: false });
  const editor = await openEditor(page, 390, 844);
  await editor.getByRole("button", { name: "Retirer Blue", exact: true }).click();
  await editor.getByRole("button", { name: "Vérifier avant d’enregistrer" }).click();
  const report = editor.getByRole("region", { name: "Report DMX" });
  const refusal = editor.getByRole("alert").filter({ hasText: "Enregistrement bloqué" });
  await expect(refusal).toContainText("Confirmez les pertes");
  const peerReport = report.locator("details").filter({ hasText: `${peerName} (1)` });
  await peerReport.locator("summary").click();
  await expect(peerReport.getByRole("listitem").filter({ hasText: "Bleu témoin" }).getByText("3 → Retiré", { exact: true })).toBeVisible();
  await expect(report.getByRole("heading", { name: "Shows qui partagent le lieu" })).toBeVisible();
  await expect(editor.getByRole("checkbox", { name: "Confirmer les chevauchements DMX affichés" })).toHaveCount(0);
  const losses = report.getByRole("checkbox", { name: "Confirmer la suppression des références DMX affichées" });
  const shared = report.getByRole("checkbox", { name: "Appliquer le report à ces shows" });
  await expect(losses).not.toBeChecked();
  await expect(shared).not.toBeChecked();
  await expect(editor.getByRole("button", { name: "Enregistrer la définition" })).toBeDisabled();
  const exceeded = await editor.locator(".qxf-editor-body").evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(exceeded).toBe(false);
  await refusal.scrollIntoViewIfNeeded();
  await snap(editor, "phone-lost-reference");
  const recalculate = editor.getByRole("button", { name: "Recalculer l’aperçu DMX" });
  const save = editor.getByRole("button", { name: "Enregistrer la définition", exact: true });
  await losses.check();
  await recalculate.click();
  await expect(save).toBeDisabled();
  await shared.check();
  await recalculate.click();
  await save.click();
  await expect(editor.getByRole("status").filter({ hasText: "Définition enregistrée." })).toBeVisible();
  expect((await look(request)).channels).toBeUndefined();
  await editor.getByRole("button", { name: "Annuler l’enregistrement…" }).click();
  await expect(losses).toHaveCount(0);
  await shared.check();
  await recalculate.click();
  await editor.getByRole("button", { name: "Restaurer cette version", exact: true }).click();
  await expect(editor.getByRole("status").filter({ hasText: "Version restaurée." })).toBeVisible();
  expect((await look(request)).channels).toEqual({ targets: [{ fixture: fixtureId, offset: 2 }], steps: [[73]] });
});

test("labels a blocked restoration when the fixture has changed mode since a reference loss", async ({ page, request }) => {
  const alternate = '<Mode Name="Ambre"><Channel Number="0">Red</Channel><Channel Number="1">Green</Channel><Channel Number="2">Amber</Channel></Mode>';
  await seed(request, 0, xml.replace("</FixtureDefinition>", alternate + "</FixtureDefinition>"));
  const file = (await definitions(request)).definitions.find(row => row.manufacturer === manufacturer)!;
  const source = { kind: "library", action: "edit", id: file.id };
  const { version, draft } = await command<{ version: string; draft: QxfDraft }>(request, "library.edit.open", { source });
  for (const mode of draft.modes) mode.channels.pop();
  const args = { source, version, draft, confirmLosses: true };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...args, dryRun: true });
  await command(request, "library.edit", { ...args, token });
  await command(request, "venue.fixture.mode", { id: fixtureId, mode: "Ambre" });
  const editor = await openEditor(page, 390, 844);
  await editor.getByRole("tab", { name: "Versions", exact: true }).click();
  await editor.getByRole("button", { name: "Vérifier la restauration", exact: true }).first().click();
  const refusal = editor.getByRole("alert").filter({ hasText: "Conflit de migration" });
  await expect(refusal.getByText("Restauration bloquée", { exact: true })).toBeVisible();
  await expect(refusal).toContainText(`Wash de test (${fixtureId})`);
  await expect(editor.getByRole("button", { name: "Restaurer cette version", exact: true })).toBeDisabled();
  await refusal.scrollIntoViewIfNeeded();
  await snap(editor, "phone-blocked-restore");
});
