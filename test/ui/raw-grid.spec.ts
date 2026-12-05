import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { loginWithPin, openPage } from "./nav.js";
import { discardDraft } from "./dialogs.js";

/**
 * The grid of raw channels of the look editor (web/src/components/RawChannelsEditor.tsx; docs/specs/engine-effects-timing.md,
 * « Canaux bruts » and « Looks partiels »), as the interface review of the partial looks saw it. Synthetic fixtures only:
 * two gobo spots whose dimmer is « Dimmer » and one spot whose dimmer is « Dimmer 1 », on universe 2 from address 300.
 */
const FIXTURES = [
  ["rg-a", "Gobo Un", "Gobo Spot", 300],
  ["rg-b", "Gobo Deux", "Gobo Spot", 320],
  ["rg-c", "Spot 1", "Dimmer One Spot", 340],
  ["rg-e", "Niveaux", "Two Dimmer Spot", 380],
  ["rg-f", "Spot G1", "Gobo One Spot", 400],
  ["rg-g", "Barre Master", "Master Spot", 420],
] as const;
const owned: string[] = [];
const DIM = 7; // the dimmer's offset, in the two models
/** A raw-only look: no technique, one raw dimmer per fixture given, one value each. */
async function putDimmerLook(request: APIRequestContext, id: string, name: string, values: Record<string, number>): Promise<void> {
  const fixtures = Object.keys(values);
  await command(request, "look.put", { look: { id, name, canvas: "rg-canvas", technique: { kind: "aucune" }, channels: { targets: fixtures.map((fixture) => ({ fixture, offset: DIM })), steps: [fixtures.map((f) => values[f]!)] } } });
  owned.push(id);
}

/** The name field of a look editor: its label also holds the id, once there is one. */
const nameField = (editor: ReturnType<Page["locator"]>) => editor.getByRole("textbox", { name: /^Nom/ }).first();
async function openTemplate(page: Page, name: string): Promise<void> {
  await openPage(page, "Show");
  await page.getByRole("button", { name: "Autres modèles de look" }).click();
  await page.getByRole("menuitem", { name }).click();
}

test.beforeAll(async ({ request }) => {
  for (const [id, name, model, address] of FIXTURES) await command(request, "venue.fixture.put", { fixture: { id, name, manufacturer: "Test", model, mode: "Standard", universe: 2, address } });
  await command(request, "venue.canvas.put", { canvas: { id: "rg-canvas", name: "RG trois projecteurs", topology: "line", cells: FIXTURES.length, render: FIXTURES.map(([id], index) => ({ from: index, to: index, targets: [{ fixture: id, head: -1 }] })) } });
});
test.afterEach(async ({ request }) => {
  await command(request, "group.delete", { id: "rg-dca", force: true }).catch(() => undefined);
});
test.afterAll(async ({ request }) => {
  for (const id of owned) await command(request, "look.delete", { id, force: true }).catch(() => undefined);
  await command(request, "group.delete", { id: "rg-dca", force: true }).catch(() => undefined);
  await command(request, "venue.canvas.delete", { id: "rg-canvas", force: true }).catch(() => undefined);
  for (const [id] of FIXTURES) await command(request, "venue.fixture.delete", { id }).catch(() => undefined);
});

test.describe("the raw channels grid, after the interface review", () => {
  test("1. the percentage comes first in a level cell: typing 60 gives 60 %, the byte follows labelled DMX", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check(); // the dimmer comes with it
    const cell = editor.locator(".raw-steps tbody td").nth(1);
    await cell.locator("input[type=number]").first().fill("60");
    const percent = editor.getByLabel("pas 1 · Gobo Un · Dimmer · en %", { exact: true });
    const byte = editor.getByLabel("pas 1 · Gobo Un · Dimmer", { exact: true });
    await expect(percent).toHaveValue("60");
    await expect(byte).toHaveValue("153");
    await expect(cell.getByText("DMX", { exact: true })).toBeVisible();
    expect((await percent.boundingBox())!.x).toBeLessThan((await byte.boundingBox())!.x);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("2. the dimmer is one function under « Dimmer » and « Dimmer 1 »; a choice by name says which fixture it leaves out", async ({ page, request }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await nameField(editor).fill("RG Gradateur seul");
    for (const name of ["Gobo Un", "Gobo Deux", "Spot 1"]) await editor.getByRole("checkbox", { name }).check();
    const channel = editor.getByLabel("canal", { exact: true });
    // by function: one choice for the three, listing the names the models give it
    await expect(channel.locator("option").first()).toHaveText("Gradateur · Dimmer, Dimmer 1 (3 sur 3)");
    // the template adds it as the fixtures are ticked: the three dimmers are one column, whatever their names
    await editor.getByLabel("pas 1 · Gradateur (3 projecteurs) · en %", { exact: true }).fill("60");
    await expect(editor.locator(".raw-column-fixtures")).toHaveText("Gobo Un, Gobo Deux, Spot 1");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    owned.push("rg-gradateur-seul");
    const saved = await command<{ channels: { targets: { fixture: string; offset: number }[]; steps: number[][] } }>(request, "look.get", { id: "rg-gradateur-seul" });
    expect(saved.channels).toEqual({ targets: FIXTURES.slice(0, 3).map(([fixture]) => ({ fixture, offset: DIM })), steps: [[153, 153, 153]] });
    // by name: « Dimmer » is not on Spot 1, and the editor says it has « Dimmer 1 » instead of leaving it ticked, unexplained
    await page.getByRole("button", { name: "Modifier RG Gradateur seul" }).click();
    for (const name of ["Gobo Un", "Gobo Deux", "Spot 1"]) await page.locator(".look-editor").getByRole("checkbox", { name }).check();
    await page.locator(".look-editor").getByLabel("canal", { exact: true }).selectOption("Dimmer");
    await expect(page.locator(".look-editor .raw-missing")).toHaveText("Spot 1 : pas de « Dimmer » (il a « Dimmer 1 »)");
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("3. a successful add says what was added and moves to the next channel, never « Déjà ajouté »", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    for (const name of ["Gobo Un", "Gobo Deux"]) await editor.getByRole("checkbox", { name }).check();
    const channel = editor.getByLabel("canal", { exact: true });
    await channel.selectOption("Prism");
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
    const hint = editor.locator(".raw-pick-hint");
    await expect(hint).toContainText("Ajouté : Prism (2 projecteurs)");
    await expect(hint).not.toContainText("Déjà ajouté");
    await expect(channel).toHaveValue("Zoom"); // the next channel, still to add (the optics come first in a gobo look)
    await expect(editor.getByRole("button", { name: "+ Ajouter le canal" })).toBeEnabled();
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("7. a gobo or dimmer template adds its channel as soon as the fixtures are ticked", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    await expect(editor.locator(".raw-steps")).toHaveCount(0);
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.getByLabel("pas 1 · Gobo Un · Gobo Wheel", { exact: true })).toBeVisible(); // no click on « Ajouter »
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).check();
    await expect(editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs)", { exact: true })).toBeVisible(); // the second fixture joins the column
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page);
    await openTemplate(page, "Gradateur seul");
    await editor.getByRole("checkbox", { name: "Spot 1" }).check();
    await expect(editor.getByLabel("pas 1 · Spot 1 · Dimmer 1", { exact: true })).toHaveValue("255"); // the dimmer, under the name its model gives it
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("4. a dimmer look names the DCA that doses the ticked fixtures, with its level, from the server's own rule", async ({ page, request }) => {
    await command(request, "group.put", { group: { id: "rg-dca", name: "RG Spots", members: { fixtures: ["rg-a", "rg-b"], looks: [], groups: [] }, master: { level: 0.5, mute: false } } });
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await expect(editor.locator(".raw-doses")).toHaveCount(0); // no dimmer yet
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.locator(".raw-doses")).toHaveText("Dosé par le DCA « RG Spots » (50 %)");
    await editor.getByRole("checkbox", { name: "Spot 1" }).check(); // a fixture the DCA does not hold: the sentence says who it doses
    await expect(editor.locator(".raw-doses")).toHaveText("Dosé par le DCA « RG Spots » (50 %) pour Gobo Un");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("7. the automatic add only follows newly ticked fixtures, leaves the chosen channel, and stops once its column is removed", async ({ page, request }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    const channel = editor.getByLabel("canal", { exact: true });
    const columns = editor.locator(".raw-steps thead th .raw-column-fixtures, .raw-steps thead th:has(button)");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.getByLabel("pas 1 · Gobo Un · Gobo Wheel", { exact: true })).toBeVisible();
    await expect(channel).toHaveValue("Prism"); // an automatic add moves on to the next channel while nothing was chosen by hand
    await channel.selectOption("Zoom");
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).check();
    await expect(editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs)", { exact: true })).toBeVisible();
    await expect(channel).toHaveValue("Zoom"); // the user's choice: an automatic add leaves it
    // unticking removes nothing, and ticking it again adds nothing twice
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).uncheck();
    await expect(editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs)", { exact: true })).toBeVisible();
    // the column removed by hand: no more automatic add, whoever is ticked
    await editor.getByRole("button", { name: /^Supprimer Gobo Wheel/ }).click();
    await expect(editor.locator(".raw-steps")).toHaveCount(0);
    await editor.getByRole("checkbox", { name: "Spot 1" }).check();
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).check();
    await expect(editor.locator(".raw-steps")).toHaveCount(0);
    await expect(columns).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    // an existing look reopened: ticking a fixture adds nothing
    await putDimmerLook(request, "rg-solo", "RG Solo", { "rg-a": 100 });
    await page.getByRole("button", { name: "Modifier RG Solo" }).click();
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).check();
    await expect(editor.locator(".raw-steps thead th:has(button)")).toHaveCount(1);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("4. the DCA line reads each dimmer once, and is left out (with a note) when the read fails", async ({ page, request }) => {
    await command(request, "group.put", { group: { id: "rg-dca", name: "RG Spots", members: { fixtures: ["rg-a", "rg-b"], looks: [], groups: [] }, master: { level: 0.5, mute: false } } });
    const reads: number[] = [];
    await page.route("**/commands/dmx.explain", (route) => {
      reads.push((route.request().postDataJSON() as { channel: number }).channel);
      return route.continue();
    });
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.locator(".raw-doses")).toHaveText("Dosé par le DCA « RG Spots » (50 %)");
    for (let again = 0; again < 2; again++) {
      await editor.getByRole("checkbox", { name: "Gobo Deux" }).check();
      await expect(editor.locator(".raw-doses")).toBeVisible();
      await editor.getByRole("checkbox", { name: "Gobo Deux" }).uncheck();
    }
    await expect.poll(() => reads.filter((channel) => channel === 307).length).toBe(1); // Gobo Un's dimmer, read once however often the look changes
    expect(reads.filter((channel) => channel === 327).length).toBe(1);
    // a failing read of one dimmer: the answers of the others are kept (« pour Gobo Un »), and no console noise
    await page.unroute("**/commands/dmx.explain");
    await page.route("**/commands/dmx.explain", (route) => (((route.request().postDataJSON() as { channel: number }).channel === 347)
      ? route.fulfill({ status: 500, json: { ok: false, error: "boom" } }) : route.continue()));
    const warnings: string[] = [];
    page.on("console", (message) => { if (message.type() === "warning") warnings.push(message.text()); });
    await editor.getByRole("checkbox", { name: "Spot 1" }).check();
    await expect(editor.locator(".raw-doses")).toHaveText("Dosé par le DCA « RG Spots » (50 %) pour Gobo Un, Gobo Deux"); // Gobo Deux stays in the look once unticked
    expect(warnings.filter((w) => w.includes("dmx.explain"))).toEqual([]);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("4. the DCA line is read again when a group changes", async ({ page, request }) => {
    await command(request, "group.put", { group: { id: "rg-dca", name: "RG Spots", members: { fixtures: ["rg-a"], looks: [], groups: [] }, master: { level: 0.5, mute: false } } });
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.locator(".raw-doses")).toHaveText("Dosé par le DCA « RG Spots » (50 %)");
    await command(request, "group.put", { group: { id: "rg-dca", name: "RG Spots", members: { fixtures: ["rg-a"], looks: [], groups: [] }, master: { level: 0.25, mute: false } } });
    await expect(editor.locator(".raw-doses")).toHaveText("Dosé par le DCA « RG Spots » (25 %)"); // no new tick, no reopening
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("2. a fixture with several unnamed intensity channels gets no automatic dimmer and is listed as left out", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Niveaux" }).check();
    await expect(editor.locator(".raw-steps")).toHaveCount(0);
    await expect(editor.locator(".raw-missing")).toContainText("Niveaux : plusieurs canaux d'intensité");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check(); // the others still get theirs
    await expect(editor.getByLabel("pas 1 · Gobo Un · Dimmer", { exact: true })).toBeVisible();
    await expect(editor.getByLabel("pas 1 · Niveaux · Niveau A", { exact: true })).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("5. removing a column that is not the template's does not stop the automatic add", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await editor.getByRole("checkbox", { name: "Niveaux" }).check();
    await editor.getByLabel("canal", { exact: true }).selectOption("Niveau A");
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
    await editor.getByRole("button", { name: /^Supprimer Niveaux · Niveau A/ }).click(); // an intensity column, but not the dimmer the template adds
    await expect(editor.getByLabel("pas 1 · Gobo Un · Dimmer", { exact: true })).toBeVisible();
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).check(); // its dimmer comes too: the two merge into one column
    await expect(editor.getByLabel("pas 1 · Dimmer (2 projecteurs)", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("5. the status region is always there and holds the lists, instead of being the list", async ({ page, request }) => {
    await command(request, "group.put", { group: { id: "rg-dca", name: "RG Spots", members: { fixtures: ["rg-a"], looks: [], groups: [] }, master: { level: 0.5, mute: false } } });
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await expect(editor.locator(".raw-channels div[role=status]")).toHaveCount(1); // there before anything is announced in it
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.locator(".raw-channels div[role=status] ul.raw-doses")).toHaveCount(1);
    await expect(editor.locator("ul.raw-doses[role]")).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("6. a fixture named like a replacement pattern is shown as it is named", async ({ page, request }) => {
    await command(request, "venue.fixture.put", { fixture: { id: "rg-d", name: "Sp$&t", manufacturer: "Test", model: "Dimmer One Spot", mode: "Standard", universe: 2, address: 360 } });
    try {
      await loginWithPin(page);
      await openTemplate(page, "Gradateur seul");
      const editor = page.locator(".look-editor");
      for (const name of ["Gobo Un", "Sp$&t"]) await editor.getByRole("checkbox", { name }).check();
      await editor.getByLabel("canal", { exact: true }).selectOption("Dimmer");
      await expect(editor.locator(".raw-missing")).toHaveText("Sp$&t : pas de « Dimmer » (il a « Dimmer 1 »)");
      await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    } finally {
      await command(request, "venue.fixture.delete", { id: "rg-d" });
    }
  });

  test("8. the « DMX » label is at least 12 px", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    const size = await editor.locator(".raw-byte-label").first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(size).toBeGreaterThanOrEqual(12);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("1. the gobo template resolves the wheel of each newly ticked fixture by its own name", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await editor.getByRole("checkbox", { name: "Spot G1" }).check(); // its wheel is « Gobo 1 », not « Gobo Wheel »
    await expect(editor.getByLabel("pas 1 · Gobo Un · Gobo Wheel", { exact: true })).toBeVisible();
    await expect(editor.getByLabel("pas 1 · Spot G1 · Gobo 1", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("2. a DCA answer about another fixture is not shown for this one", async ({ page }) => {
    await page.route("**/commands/dmx.explain", (route) => route.fulfill({ json: { ok: true, result: { fixture: { id: "somebody-else" }, intensity: { dcas: [{ id: "x", name: "Wrong", effective: 0.5 }] } } } }));
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.getByLabel("pas 1 · Gobo Un · Dimmer", { exact: true })).toBeVisible();
    await expect(editor.locator(".raw-doses")).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("3. a template column removed after « Aucun » still stops the automatic add, known by its targets", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.getByLabel("pas 1 · Gobo Un · Gobo Wheel", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Aucun", exact: true }).click();
    await editor.getByRole("button", { name: /^Supprimer Gobo Un · Gobo Wheel/ }).click();
    await editor.getByRole("checkbox", { name: "Gobo Deux" }).check();
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await expect(editor.locator(".raw-pick-hint")).toContainText("2 projecteurs sur 2 ont ce canal"); // the ticks are taken into account...
    await expect(editor.locator(".raw-pick-hint")).not.toContainText("Ajouté"); // ...and nothing was added by them
    await expect(editor.locator(".raw-steps")).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("4. the label and the next channel follow the dimmer the server designates, the master", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Barre Master" }).check(); // « Dimmer 1 » comes first, « Master » carries the light
    await expect(editor.getByLabel("pas 1 · Barre Master · Master", { exact: true })).toBeVisible();
    await expect(editor.locator(".raw-pick-hint")).toContainText("Ajouté : Master (1 projecteur)");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("5. a gobo look lists the optics first, « 3 sur 5 » for the fixtures, a number only for a duplicated name", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    const options = editor.getByLabel("canal", { exact: true }).locator("option");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    // one fixture: the plain names (no channel number: none of them is a duplicate), the beam's channels before pan and tilt
    expect((await options.allTextContents()).slice(0, 4)).toEqual(["Gobo Wheel", "Prism", "Zoom", "Pan"]);
    expect((await options.allTextContents()).some((text) => /^\d+\. /.test(text))).toBe(false);
    await editor.getByRole("checkbox", { name: "Spot 1" }).check();
    await expect(options.first()).toHaveText("Gobo Wheel (2 sur 2)");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).uncheck();
    await expect(options.first()).toHaveText("Gobo Wheel");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("6. the ≠ mark sits in the column header, not between the byte and the percentage", async ({ page, request }) => {
    await putDimmerLook(request, "rg-mixed", "RG Valeurs différentes", { "rg-a": 100, "rg-b": 200 });
    await loginWithPin(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier RG Valeurs différentes" }).click();
    const editor = page.locator(".look-editor");
    const perFixture = editor.getByRole("checkbox", { name: "Une valeur par projecteur" });
    await expect(perFixture).toBeChecked(); // the values differ: split from the start
    await perFixture.uncheck(); // one column again, the values still differ
    const header = editor.locator(".raw-steps thead th").nth(1);
    await expect(header).toContainText("Dimmer (2 projecteurs)");
    await expect(header.locator(".raw-mixed")).toHaveText("≠");
    await expect(editor.locator(".raw-steps tbody .raw-mixed")).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });
});
