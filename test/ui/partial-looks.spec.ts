import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { discardDraft, onceDialog } from "./dialogs.js";

/**
 * Partial looks (docs/specs/engine-effects-timing.md, « Looks partiels »; docs/specs/ui-dashboards.md): the template menu
 * of the Show page, the raw channels grid on several fixtures, the warnings, the badge, and the bytes the output carries.
 * Three synthetic gobo spots (test/fixtures/gobo-spot.qxf) on universe 2, addresses 100, 120 and 140.
 */
const SPOTS = [["pl-a", "Lyre Un", 100], ["pl-b", "Lyre Deux", 120], ["pl-c", "Lyre Trois", 140]] as const;
const UNIVERSE = 2;
const [PAN, TILT, WHEEL, GOBO, PRISM, DIM] = [0, 2, 4, 5, 6, 7];
const RED = { id: "pl-red", name: "PL Rouge", canvas: "pl-canvas", technique: { kind: "plat", color: "#ff0000" } };
const BLUE = { id: "pl-blue", name: "PL Bleu", canvas: "pl-canvas", technique: { kind: "plat", color: "#0000ff" } };
const raw = (id: string, name: string, channels: Record<number, number>, fixtures: readonly string[] = ["pl-a", "pl-b", "pl-c"]) => ({
  id, name, canvas: "pl-canvas", technique: { kind: "aucune" },
  channels: { targets: fixtures.flatMap((fixture) => Object.keys(channels).map((offset) => ({ fixture, offset: Number(offset) }))), steps: [fixtures.flatMap(() => Object.values(channels))] },
});
const owned: string[] = [];

async function bytes(request: APIRequestContext, fixture: string): Promise<{ pan: number; tilt: number; wheel: number; gobo: number; prism: number; dim: number }> {
  const at = SPOTS.find(([id]) => id === fixture)![2] - 1;
  await settle(120); // the output frame of the next tick: dmx.get reads what the engine last sent
  const { values } = await command<{ values: number[] }>(request, "dmx.get", { universe: UNIVERSE });
  return { pan: values[at + PAN]!, tilt: values[at + TILT]!, wheel: values[at + WHEEL]!, gobo: values[at + GOBO]!, prism: values[at + PRISM]!, dim: values[at + DIM]! };
}
const active = async (request: APIRequestContext): Promise<string[]> => ((await command<{ id: string; active: boolean }[]>(request, "look.list")).filter((l) => l.active).map((l) => l.id)).filter((id) => id.startsWith("pl-"));
function settle(ms = 150): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
/** The name field of a look editor: its label also holds the id, once there is one. */
const nameField = (editor: ReturnType<Page["locator"]>) => editor.getByRole("textbox", { name: /^Nom/ }).first();
async function put(request: APIRequestContext, look: { id: string; name: string; [key: string]: unknown }): Promise<void> {
  await command(request, "look.put", { look });
  owned.push(look.id);
}
async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}
async function openTemplate(page: Page, name: string): Promise<void> {
  await openPage(page, "Show");
  await page.getByRole("button", { name: "Autres modèles de look" }).click();
  await page.getByRole("menuitem", { name }).click();
}

test.beforeAll(async ({ request }) => {
  for (const [id, name, address] of SPOTS) await command(request, "venue.fixture.put", { fixture: { id, name, manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: UNIVERSE, address } });
  await command(request, "venue.canvas.put", { canvas: { id: "pl-canvas", name: "PL trois lyres", topology: "line", cells: 3, render: SPOTS.map(([id], index) => ({ from: index, to: index, targets: [{ fixture: id, head: -1 }] })) } });
  await command(request, "group.put", { group: { id: "pl-duo", name: "PL Duo", members: { fixtures: ["pl-a", "pl-b"], looks: [], groups: [] } } });
  await put(request, RED);
  await put(request, BLUE);
});

test.afterEach(async ({ request }) => {
  await command(request, "look.stopall");
  await command(request, "position.release", { fixtures: SPOTS.map(([id]) => id) });
  for (const id of ["pl-dca", "pl-excl"]) await command(request, "group.delete", { id, force: true }).catch(() => undefined); // a test's own DCA must not dose the next one
});

test.afterAll(async ({ request }) => {
  await command(request, "look.stopall");
  const known = new Set((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id));
  for (const id of new Set([...owned, ...[...known].filter((l) => l.startsWith("pl-") || l.startsWith("gobo-seul") || l.startsWith("gradateur-seul") || l.startsWith("deplacement-seul"))])) if (known.has(id)) await command(request, "look.delete", { id, force: true });
  for (const id of ["pl-excl", "pl-dca", "pl-duo"]) await command(request, "group.delete", { id, force: true }).catch(() => undefined);
  await command(request, "dashboard.delete", { id: "pl-board" }).catch(() => undefined);
  await command(request, "midi.mapping.delete", { id: "pl-note" }).catch(() => undefined);
  await command(request, "venue.canvas.delete", { id: "pl-canvas", force: true }).catch(() => undefined);
  for (const [id] of SPOTS) {
    const faders = await command<{ id: string; channels: { fixture: string }[] }[]>(request, "fader.list");
    for (const fader of faders.filter((f) => f.channels.some((c) => c.fixture === id))) await command(request, "fader.delete", { id: fader.id });
    await command(request, "venue.fixture.delete", { id });
  }
});

test.describe("the bytes of partial looks (scenarios a to e of the report, and what the last launched wins)", () => {
  test("a. a gobo look over a colour look: the colour and the dimmer stay, the arrest hands the gobo back", async ({ request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, raw("pl-gobo-b", "PL Gobo B", { [GOBO]: 30 }));
    await command(request, "look.go", { id: RED.id });
    const red = await bytes(request, "pl-a");
    expect([red.dim, red.gobo]).toEqual([255, 0]);
    expect(red.wheel).toBeGreaterThan(15); // the red slot
    await command(request, "look.go", { id: "pl-gobo-a" });
    expect(await bytes(request, "pl-a")).toEqual({ ...red, gobo: 20 });
    await command(request, "look.go", { id: "pl-gobo-b" });
    expect((await bytes(request, "pl-a")).gobo).toBe(30);
    await command(request, "look.stop", { id: "pl-gobo-b" });
    expect((await bytes(request, "pl-a")).gobo).toBe(20); // the one before takes it back
    await command(request, "look.stop", { id: "pl-gobo-a" });
    expect(await bytes(request, "pl-a")).toEqual(red); // the colour stays, the dimmer too
    await command(request, "look.stop", { id: RED.id });
    // alone: it writes its channel, nothing lights
    await command(request, "look.go", { id: "pl-gobo-a" });
    const alone = await bytes(request, "pl-a");
    expect([alone.gobo, alone.dim]).toEqual([20, 0]);
  });

  test("a. the later gobo wins even with the lower byte (the highest used to win)", async ({ request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, raw("pl-gobo-b", "PL Gobo B", { [GOBO]: 30 }));
    await command(request, "look.go", { id: "pl-gobo-b" });
    await command(request, "look.go", { id: "pl-gobo-a" });
    expect((await bytes(request, "pl-a")).gobo).toBe(20);
    await command(request, "look.stop", { id: "pl-gobo-b" });
    expect((await bytes(request, "pl-a")).gobo).toBe(20);
    await command(request, "look.stop", { id: "pl-gobo-a" });
    expect((await bytes(request, "pl-a")).gobo).toBe(0);
  });

  test("b. a gobo as a sub-look: the parent plays its colour and the gobo, its stop releases it", async ({ request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent", subLooks: [{ look: "pl-gobo-a", restart: "continue" }] });
    await command(request, "look.go", { id: "pl-parent" });
    const playing = await bytes(request, "pl-b");
    expect([playing.gobo, playing.dim]).toEqual([20, 255]);
    expect(await active(request)).toEqual(expect.arrayContaining(["pl-parent", "pl-gobo-a"]));
    await command(request, "look.stop", { id: "pl-parent" });
    expect(await bytes(request, "pl-b")).toMatchObject({ gobo: 0, dim: 0 });
    // launched by hand first, the sub-look is kept when the parent goes (the existing rule)
    await command(request, "look.go", { id: "pl-gobo-a" });
    await command(request, "look.go", { id: "pl-parent" });
    await command(request, "look.stop", { id: "pl-parent" });
    expect(await active(request)).toEqual(["pl-gobo-a"]);
    expect((await bytes(request, "pl-b")).gobo).toBe(20);
  });

  test("c. a dimmer look: 60 % over the colour, highest between dimmer looks, dosed by a DCA, gives the colour back", async ({ request }) => {
    await put(request, raw("pl-dim60", "PL Gradateur 60", { [DIM]: 153 }));
    await put(request, raw("pl-dim40", "PL Gradateur 40", { [DIM]: 102 }));
    await command(request, "look.go", { id: RED.id });
    expect((await bytes(request, "pl-a")).dim).toBe(255);
    await command(request, "look.go", { id: "pl-dim60" });
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 153, gobo: 0 }); // it replaces the painted dimmer
    await command(request, "look.go", { id: "pl-dim40" });
    expect((await bytes(request, "pl-a")).dim).toBe(153); // the highest between dimmer looks
    await command(request, "look.stop", { id: "pl-dim60" });
    expect((await bytes(request, "pl-a")).dim).toBe(102);
    await command(request, "look.go", { id: "pl-dim60" });
    await command(request, "group.put", { group: { id: "pl-dca", name: "PL DCA", members: { fixtures: ["pl-a"], looks: [], groups: [] }, master: { level: 0.5, mute: false } } });
    const dosed = await bytes(request, "pl-a");
    expect(dosed.dim).toBe(77); // 153 × 0.5
    expect((await bytes(request, "pl-b")).dim).toBe(153); // the DCA covers Lyre Un only
    await command(request, "group.delete", { id: "pl-dca", force: true });
    await command(request, "look.stop", { id: "pl-dim60" });
    await command(request, "look.stop", { id: "pl-dim40" });
    expect((await bytes(request, "pl-a")).dim).toBe(255); // the colour's dimmer is back
  });

  test("the grand master doses the raw dimmer on every fixture without dosing the gobo", async ({ request }) => {
    const { grandMaster } = await command<{ grandMaster: number }>(request, "show.settings");
    await put(request, raw("pl-master", "PL Grand master", { [DIM]: 153, [GOBO]: 20 }));
    try {
      await command(request, "grandmaster.set", { level: 1 });
      await command(request, "look.go", { id: "pl-master" });
      await expect.poll(() => bytes(request, "pl-a")).toMatchObject({ dim: 153, gobo: 20 });
      await command(request, "grandmaster.set", { level: 0.25 });
      for (const id of ["pl-a", "pl-b"]) {
        await expect.poll(() => bytes(request, id)).toMatchObject({ dim: 38, gobo: 20 });
      }
    } finally {
      await command(request, "grandmaster.set", { level: grandMaster });
    }
  });

  test("the raw dimmer releases through intermediate values before the painted level returns", async ({ request }) => {
    await put(request, { ...raw("pl-fading-dim", "PL Gradateur avec sortie", { [DIM]: 153 }), timing: { exitFade: 2 } });
    await command(request, "look.go", { id: RED.id });
    await command(request, "look.go", { id: "pl-fading-dim" });
    await expect.poll(async () => (await bytes(request, "pl-a")).dim).toBe(153);
    await command(request, "look.stop", { id: "pl-fading-dim" });
    await expect.poll(async () => {
      const { dim } = await bytes(request, "pl-a");
      return dim > 153 && dim < 255;
    }).toBe(true);
    await expect.poll(async () => (await bytes(request, "pl-a")).dim).toBe(255);
  });

  test("d. a movement look over colour and gobo: last launched wins, the stop gives the position back", async ({ request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    const move = (id: string, pan: number, tilt: number) => ({ id, name: id, canvas: "pl-canvas", technique: { kind: "aucune" }, move: { shape: "fixe", center: { pan, tilt } } });
    await put(request, move("pl-move-a", 0.25, 0.75));
    await put(request, move("pl-move-b", 0.75, 0.25));
    await command(request, "look.go", { id: RED.id });
    await command(request, "look.go", { id: "pl-gobo-a" });
    await command(request, "look.go", { id: "pl-move-a" });
    await expect.poll(async () => (await bytes(request, "pl-a")).pan, { timeout: 8000 }).toBeCloseTo(64, -1);
    await command(request, "look.go", { id: "pl-move-b" });
    await expect.poll(async () => (await bytes(request, "pl-a")).pan, { timeout: 8000 }).toBeCloseTo(191, -1);
    const there = await bytes(request, "pl-a");
    expect([there.dim, there.gobo]).toEqual([255, 20]); // colour and gobo untouched
    expect(there.wheel).toBeGreaterThan(15);
    await command(request, "look.stop", { id: "pl-move-b" });
    await expect.poll(async () => (await bytes(request, "pl-a")).pan, { timeout: 8000 }).toBeCloseTo(64, -1);
    // alone, a move leaves the lyre dark
    await command(request, "look.stopall");
    await command(request, "look.go", { id: "pl-move-a" });
    await settle(300);
    expect((await bytes(request, "pl-a")).dim).toBe(0);
  });

  test("e. the prism and the gobo of two looks: last launched wins; a colour look lit by another colour look still goes last", async ({ request }) => {
    await put(request, raw("pl-prism", "PL Prisme", { [PRISM]: 100 }));
    await put(request, raw("pl-prism2", "PL Prisme 2", { [PRISM]: 50 }));
    await command(request, "look.go", { id: "pl-prism" });
    await command(request, "look.go", { id: "pl-prism2" });
    expect((await bytes(request, "pl-a")).prism).toBe(50);
    await command(request, "look.stop", { id: "pl-prism2" });
    expect((await bytes(request, "pl-a")).prism).toBe(100);
    await command(request, "look.go", { id: RED.id });
    await command(request, "look.go", { id: BLUE.id });
    const blue = (await bytes(request, "pl-a")).wheel;
    await command(request, "look.stop", { id: BLUE.id });
    expect((await bytes(request, "pl-a")).wheel).not.toBe(blue); // the red is back
  });
});

test.describe("launching a partial look never releases a colour look (Show, dashboard, MIDI), except in an exclusive group", () => {
  test("from the Show page, a dashboard button and a MIDI note, the colour look keeps playing", async ({ page, request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, raw("pl-dim60", "PL Gradateur 60", { [DIM]: 153 }));
    await put(request, { id: "pl-move-c", name: "PL Mouvement", canvas: "pl-canvas", technique: { kind: "aucune" }, move: { shape: "fixe" } });
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: ["pl-dim60", "pl-move-c"].map((look, x) => ({ id: `pl-w${x}`, kind: "look", x, y: 0, w: 1, h: 1, target: look })) } });
    await command(request, "midi.mapping.put", { mapping: { id: "pl-note", label: "PL note", input: { type: "note", channel: 1, number: 61 }, mode: "trigger", threshold: 0, on: { command: "look.go", args: { id: "pl-gobo-a" } } } });
    await login(page);
    await command(request, "look.go", { id: RED.id });
    // the Show page
    await openPage(page, "Show");
    await page.locator('[data-look="pl-gobo-a"] button.look').click();
    await expect.poll(() => active(request)).toEqual(expect.arrayContaining(["pl-red", "pl-gobo-a"]));
    await command(request, "look.stop", { id: "pl-gobo-a" });
    // a dashboard button, on the Live page
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    await page.locator(".dgrid button.look", { hasText: "PL Gradateur 60" }).click();
    await expect.poll(() => active(request)).toEqual(expect.arrayContaining(["pl-red", "pl-dim60"]));
    await page.locator(".dgrid button.look", { hasText: "PL Mouvement" }).click();
    await expect.poll(() => active(request)).toEqual(expect.arrayContaining(["pl-red", "pl-dim60", "pl-move-c"]));
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 153 });
    // a MIDI note
    await command(request, "midi.in", { bytes: [0x90, 61, 100] });
    await expect.poll(() => active(request)).toEqual(expect.arrayContaining(["pl-red", "pl-dim60", "pl-move-c", "pl-gobo-a"]));
    expect((await bytes(request, "pl-a")).gobo).toBe(20);
  });

  test("in an exclusive group the colour look is released: the editor says so beforehand (D8)", async ({ page, request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await command(request, "group.put", { group: { id: "pl-excl", name: "PL Exclusif", exclusive: true, members: { fixtures: [], looks: [RED.id, "pl-gobo-a"], groups: [] } } });
    await command(request, "look.go", { id: RED.id });
    await command(request, "look.go", { id: "pl-gobo-a" });
    expect(await active(request)).toEqual(["pl-gobo-a"]); // the user put them in one group: the engine obeys
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gobo A" }).click();
    const warnings = page.locator(".look-editor .partial-warnings");
    await expect(warnings).toContainText("groupe exclusif « PL Exclusif »");
    await expect(warnings).toContainText("le lancer les relâcherait");
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
    await command(request, "group.put", { group: { id: "pl-excl", name: "PL Exclusif", exclusive: true, members: { fixtures: [], looks: [RED.id, BLUE.id], groups: [] } } });
    await page.getByRole("button", { name: "Modifier PL Gobo A" }).click();
    await expect(page.locator(".look-editor .partial-warnings")).toContainText("n'éclaire pas"); // out of the group: only the light warning is left
    await expect(page.locator(".look-editor .partial-warnings")).not.toContainText("exclusif");
  });

  test("an empty no-technique peer does not trigger the colour warning", async ({ page, request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, { id: "pl-empty", name: "PL Vide", canvas: "pl-canvas", technique: { kind: "aucune" } });
    await command(request, "group.put", { group: { id: "pl-excl", name: "PL Exclusif", exclusive: true, members: { looks: ["pl-empty", "pl-gobo-a"] } } });
    await login(page);
    await openPage(page, "Show");
    const loaded = Promise.all(["group.list", "look.list"].map((name) => page.waitForResponse((response) => response.url().endsWith(`/commands/${name}`))));
    await page.getByRole("button", { name: "Modifier PL Gobo A" }).click();
    await Promise.all((await loaded).map((response) => response.finished()));
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const warning = page.locator(".look-editor .partial-warnings");
    await expect(warning).toContainText("n'éclaire pas");
    await expect(warning).not.toContainText("groupe exclusif");
  });
});

test.describe("the editor: templates, several fixtures, percentages, names", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("Gobo / optique seul: a group, the channel by its name, the slot by its name, saved and played beside a colour", async ({ page, request }) => {
    await login(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    await expect(editor.getByLabel("Technique")).toHaveValue("aucune");
    await expect(nameField(editor)).toHaveValue("Gobo seul");
    await nameField(editor).fill("PL Gobo seul");
    await expect(editor.getByRole("checkbox", { name: /^Canaux bruts/ })).toBeChecked();
    await expect(editor.locator(".partial-banner")).toContainText("Lancez-le avec un look couleur ou gradateur");
    await expect(editor.locator(".raw-pick-hint")).toContainText("Cochez les projecteurs");
    // a group: its fixtures are ticked, the others are not
    await editor.getByLabel("Groupe de projecteurs").selectOption({ label: "PL Duo (2)" });
    await expect(editor.getByRole("checkbox", { name: "Lyre Un" })).toBeChecked();
    await expect(editor.getByRole("checkbox", { name: "Lyre Deux" })).toBeChecked();
    await expect(editor.getByRole("checkbox", { name: "Lyre Trois" })).not.toBeChecked();
    // the gobo wheel comes with the fixtures, by its name, and the next channel is offered
    await expect(editor.locator(".raw-pick-hint")).toContainText("Ajouté : Gobo Wheel (2 projecteurs)");
    await expect(editor.getByLabel("canal", { exact: true })).toHaveValue("Prism"); // the automatic add moves on while nothing was chosen by hand
    await expect(editor.locator(".raw-pick-hint")).toContainText("2 projecteurs sur 2 ont ce canal");
    const cell = editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs)", { exact: true });
    await expect(cell).toHaveValue("0"); // D1: the open slot, never 255 (« Shake »)
    await expect(editor.locator(".raw-column-fixtures")).toHaveText("Lyre Un, Lyre Deux");
    // the slot by its name; the byte is visible and editable beside it
    await editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs) · fonction").selectOption({ label: "Star (20–29)" });
    await expect(cell).toHaveValue("20");
    await cell.fill("25");
    await expect(editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs) · fonction")).toHaveValue("2");
    await cell.fill("20");
    // nothing here paints or writes a dimmer: the editor says it
    await expect(editor.locator(".partial-warnings")).toContainText("Ce look n'éclaire pas : lancez-le avec un look couleur ou gradateur.");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = await command<{ technique: { kind: string }; channels: { targets: object[]; steps: number[][] } }>(request, "look.get", { id: "pl-gobo-seul" });
    owned.push("pl-gobo-seul");
    expect(saved.technique.kind).toBe("aucune");
    expect(saved.channels).toEqual({ targets: [{ fixture: "pl-a", offset: GOBO }, { fixture: "pl-b", offset: GOBO }], steps: [[20, 20]] });
    // the badge on its card, and it plays beside a colour look
    const row = page.locator('[data-look="pl-gobo-seul"]');
    await expect(row.locator(".look-kind-pill")).toContainText("+ gobo");
    await command(request, "look.go", { id: RED.id });
    await row.locator("button.look").click();
    await expect.poll(async () => (await bytes(request, "pl-a")).gobo).toBe(20);
    expect(await bytes(request, "pl-b")).toMatchObject({ gobo: 20, dim: 255 });
    expect(await bytes(request, "pl-c")).toMatchObject({ gobo: 0, dim: 255 }); // not in the group
    expect(await active(request)).toEqual(expect.arrayContaining(["pl-red", "pl-gobo-seul"]));
  });

  test("Gradateur seul: every fixture at once, 100 % to start, typed in per cent, the byte beside it, dosed by a DCA", async ({ page, request }) => {
    await login(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await nameField(editor).fill("PL Gradateur seul");
    for (const [, name] of SPOTS) await editor.getByRole("checkbox", { name }).check();
    await expect(editor.getByLabel("pas 1 · Dimmer (3 projecteurs)", { exact: true })).toBeVisible(); // the template's channel comes with the fixtures
    const byte = editor.getByLabel("pas 1 · Dimmer (3 projecteurs)", { exact: true });
    const percent = editor.getByLabel("pas 1 · Dimmer (3 projecteurs) · en %", { exact: true });
    await expect(byte).toHaveValue("255"); // D1: a dimmer starts at full
    await expect(percent).toHaveValue("100");
    await percent.fill("60");
    await expect(byte).toHaveValue("153");
    await byte.fill("128");
    await expect(percent).toHaveValue("50");
    await percent.fill("60");
    await expect(editor.locator(".partial-warnings")).toHaveCount(0); // it writes a dimmer: it lights, nothing to warn
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    owned.push("pl-gradateur-seul");
    const saved = await command<{ channels: { targets: { fixture: string; offset: number }[]; steps: number[][] } }>(request, "look.get", { id: "pl-gradateur-seul" });
    expect(saved.channels.targets).toEqual(SPOTS.map(([fixture]) => ({ fixture, offset: DIM })));
    expect(saved.channels.steps).toEqual([[153, 153, 153]]);
    await expect(page.locator('[data-look="pl-gradateur-seul"] .look-kind-pill')).toContainText("+ gradateur");
    await command(request, "look.go", { id: RED.id });
    await command(request, "look.go", { id: "pl-gradateur-seul" });
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 153 });
    await command(request, "group.put", { group: { id: "pl-dca", name: "PL DCA", members: { fixtures: ["pl-c"], looks: [], groups: [] }, master: { level: 0.5, mute: false } } });
    expect(await bytes(request, "pl-c")).toMatchObject({ dim: 77 });
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 153 });
  });

  test("Déplacement seul: the centre by default, or where the heads are now", async ({ page, request }) => {
    await login(page);
    await openTemplate(page, "Déplacement seul");
    const editor = page.locator(".look-editor");
    await expect(editor.getByLabel("Technique")).toHaveValue("aucune");
    await expect(editor.getByRole("checkbox", { name: /^Mouvement/ })).toBeChecked();
    await expect(editor.getByRole("radio", { name: "Centre" })).toBeChecked();
    await nameField(editor).fill("PL Mouvement centre");
    await editor.locator("label.field", { hasText: /^Canevas/ }).locator("select").selectOption("pl-canvas");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    owned.push("pl-mouvement-centre");
    const centre = await command<{ technique: { kind: string }; move: { at: { path: { stops: { axes: object }[] } } } }>(request, "look.get", { id: "pl-mouvement-centre" });
    expect(centre.technique.kind).toBe("aucune");
    expect(centre.move.at.path.stops).toEqual([{ axes: { common: { pan: 0.5, tilt: 0.5 } } }]);
    await expect(page.locator('[data-look="pl-mouvement-centre"] .look-kind-pill')).toContainText("+ déplacement");
    // two heads are moved by hand: « position actuelle » takes them where they are
    await command(request, "position.set", { fixtures: ["pl-a"], pan: 0.25, tilt: 0.75 });
    await command(request, "position.set", { fixtures: ["pl-b"], pan: 0.75, tilt: 0.25 });
    await expect.poll(async () => (await command<{ id: string; sent: { pan: number } | null }[]>(request, "position.list", { fixtures: ["pl-a"] }))[0]?.sent?.pan, { timeout: 8000 }).toBeCloseTo(0.25, 1);
    await expect.poll(async () => (await command<{ id: string; sent: { pan: number } | null }[]>(request, "position.list", { fixtures: ["pl-b"] }))[0]?.sent?.pan, { timeout: 8000 }).toBeCloseTo(0.75, 1);
    await openTemplate(page, "Déplacement seul");
    const second = page.locator(".look-editor");
    await nameField(second).fill("PL Mouvement ici");
    await second.locator("label.field", { hasText: /^Canevas/ }).locator("select").selectOption("pl-canvas");
    // on a slow link the positions come after the choice: nothing is saved before them
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/commands/position.list", async (route) => {
      await held;
      await route.fallback();
    });
    await second.getByRole("radio", { name: "Position actuelle des lyres" }).check();
    await expect(second.getByRole("radio", { name: "Position actuelle des lyres" })).toBeChecked();
    await expect(second.getByRole("button", { name: "Enregistrer", exact: true })).toBeDisabled();
    answer();
    await second.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(second).toHaveCount(0);
    owned.push("pl-mouvement-ici");
    const here = await command<{ move: { at: { path: { stops: { axes: { common?: object; fixtures: Record<string, { pan: number; tilt: number }> } }[] } } } }>(request, "look.get", { id: "pl-mouvement-ici" });
    const fixtures = here.move.at.path.stops[0]!.axes.fixtures;
    expect(Object.keys(fixtures).sort()).toEqual(["pl-a", "pl-b", "pl-c"]);
    expect(fixtures["pl-a"]!.pan).toBeCloseTo(0.25, 1);
    expect(fixtures["pl-a"]!.tilt).toBeCloseTo(0.75, 1);
    expect(fixtures["pl-b"]!.pan).toBeCloseTo(0.75, 1);
    // played alone later (the hand released), the heads go back to where they were taken
    await command(request, "position.release", { fixtures: ["pl-a", "pl-b"] });
    await command(request, "look.go", { id: RED.id });
    await command(request, "look.go", { id: "pl-mouvement-ici" });
    await expect.poll(async () => (await bytes(request, "pl-a")).pan, { timeout: 8000 }).toBeCloseTo(64, -1);
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 255 });
  });

  test("a late current-position response cannot replace the center", async ({ page, request }) => {
    await login(page);
    const initial = page.waitForResponse((response) => response.url().endsWith("/commands/position.list"));
    await openTemplate(page, "Déplacement seul");
    await (await initial).finished();
    const editor = page.locator(".look-editor");
    await nameField(editor).fill("PL Centre après requête");
    await editor.locator("label.field", { hasText: /^Canevas/ }).locator("select").selectOption("pl-canvas");

    const url = "**/commands/position.list";
    let notifyArrival!: () => void;
    let releaseResponse!: () => void;
    const arrived = new Promise<void>((resolve) => { notifyArrival = resolve; });
    const release = new Promise<void>((resolve) => { releaseResponse = resolve; });
    await page.route(url, async (route) => {
      notifyArrival();
      await release;
      await route.fulfill({ json: { result: SPOTS.map(([id]) => ({ id, sent: { pan: 0.25, tilt: 0.75 } })) } });
    }, { times: 1 });
    try {
      await editor.getByRole("radio", { name: "Position actuelle des lyres" }).check();
      await arrived;
      await editor.getByRole("radio", { name: "Centre", exact: true }).check();
      const response = page.waitForResponse((res) => res.url().endsWith("/commands/position.list"));
      releaseResponse();
      await (await response).finished();
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    } finally {
      releaseResponse();
    }

    await expect(editor.getByRole("radio", { name: "Centre", exact: true })).toBeChecked();
    owned.push("pl-centre-apres-requete");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = await command<{ move: { at: { path: { stops: unknown[] } } } }>(request, "look.get", { id: "pl-centre-apres-requete" });
    expect(saved.move.at.path.stops).toEqual([{ axes: { common: { pan: 0.5, tilt: 0.5 } } }]);
  });

  test("a stop added while the positions are read is kept, after the current one", async ({ page, request }) => {
    await login(page);
    const initial = page.waitForResponse((response) => response.url().endsWith("/commands/position.list"));
    await openTemplate(page, "Déplacement seul");
    await (await initial).finished();
    const editor = page.locator(".look-editor");
    await nameField(editor).fill("PL Arrêt pendant lecture");
    await editor.locator("label.field", { hasText: /^Canevas/ }).locator("select").selectOption("pl-canvas");

    let releaseResponse!: () => void;
    const release = new Promise<void>((resolve) => { releaseResponse = resolve; });
    await page.route("**/commands/position.list", async (route) => {
      await release;
      await route.fulfill({ json: { result: SPOTS.map(([id]) => ({ id, sent: { pan: 0.25, tilt: 0.75 } })) } });
    });
    const add = editor.getByRole("button", { name: "+ Arrêt au pad X/Y" });
    await editor.getByRole("radio", { name: "Position actuelle des lyres" }).check();
    await add.click();
    releaseResponse();
    await expect(editor.getByRole("button", { name: "Enregistrer", exact: true })).toBeEnabled();

    owned.push("pl-arret-pendant-lecture");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = await command<{ move: { at: { path: { stops: { axes: { fixtures?: object } }[] } } } }>(request, "look.get", { id: "pl-arret-pendant-lecture" });
    const [first, ...added] = saved.move.at.path.stops;
    expect(Object.keys(first!.axes.fixtures ?? {}).sort()).toEqual(["pl-a", "pl-b", "pl-c"]);
    expect(added).toHaveLength(1);
  });

  test("Look couleur stays the default of « + Nouveau look »", async ({ page }) => {
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "+ Nouveau look" }).click();
    const editor = page.locator(".look-editor");
    await expect(editor.getByLabel("Technique")).toHaveValue("plat");
    await expect(editor.locator(".partial-banner")).toHaveCount(0);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await page.getByRole("button", { name: "Autres modèles de look" }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Look couleur", "Gobo / optique seul", "Gradateur seul", "Déplacement seul"]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Autres modèles de look" })).toBeFocused();
  });

  test("a dimmer-only look warns that it lights the fixture alone, and « Rester éteint » keeps the lyre off", async ({ page, request }) => {
    await put(request, raw("pl-dim-blanc", "PL Gradateur blanc", { [DIM]: 153 }));
    await command(request, "look.go", { id: "pl-dim-blanc" });
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 153 }); // alone: lit at its level
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gradateur blanc" }).click();
    const editor = page.locator(".look-editor");
    const option = editor.locator("fieldset.dimmer-alone");
    const warning = option.locator(".dimmer-alone-warning");
    await expect(warning).toBeVisible();
    await expect(warning).toHaveText("⚠ Sans look couleur, ce look allume le projecteur seul (une lyre à roue montre la case où est sa roue)");
    await expect(option.getByRole("radio", { name: "Allumer sans couleur" })).toBeChecked();
    // a colour added to the look: it no longer sets the dimmer alone, the warning goes
    await editor.getByLabel("Technique").selectOption("plat");
    await expect(warning).toHaveCount(0);
    await editor.getByLabel("Technique").selectOption("aucune");
    await expect(warning).toBeVisible();
    // the other value: no white to warn about, and the output follows once saved
    await option.getByRole("radio", { name: "Rester éteint" }).check();
    await expect(warning).toHaveCount(0);
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect((await command<{ dimmerAlone?: string }>(request, "look.get", { id: "pl-dim-blanc" })).dimmerAlone).toBe("dark");
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 0 }); // still playing: off without a colour
    await command(request, "look.go", { id: RED.id });
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 153 }); // a colour look lights it at its level
    await command(request, "look.stop", { id: RED.id });
    expect(await bytes(request, "pl-a")).toMatchObject({ dim: 0 });
  });

  test("a partial look setting the dimmer and a gobo, no colour, offers the option and warns too", async ({ page, request }) => {
    await put(request, raw("pl-dim-gobo-white", "PL Gobo et gradateur", { [DIM]: 153, [GOBO]: 20 }));
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gobo et gradateur" }).click();
    const option = page.locator(".look-editor fieldset.dimmer-alone");
    await expect(option.getByRole("radio", { name: "Allumer sans couleur" })).toBeChecked();
    await expect(option.locator(".dimmer-alone-warning")).toBeVisible();
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("a look setting a lyre's dimmer and another fixture's colour still offers the option", async ({ page, request }) => {
    await command(request, "venue.fixture.put", { fixture: { id: "pl-bar", name: "PL Barre", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: UNIVERSE, address: 300 } });
    try {
      await put(request, { id: "pl-mixte", name: "PL Mixte", canvas: "pl-canvas", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "pl-a", offset: DIM }, { fixture: "pl-bar", offset: 3 }], steps: [[153, 200]] } });
      await login(page);
      await openPage(page, "Show");
      await page.getByRole("button", { name: "Modifier PL Mixte" }).click();
      const option = page.locator(".look-editor fieldset.dimmer-alone");
      await expect(option.getByRole("radio", { name: "Allumer sans couleur" })).toBeChecked();
      await expect(option.locator(".dimmer-alone-warning")).toBeVisible();
      await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
    } finally {
      await command(request, "look.delete", { id: "pl-mixte", force: true }).catch(() => undefined);
      await command(request, "venue.fixture.delete", { id: "pl-bar" }).catch(() => undefined);
    }
  });

  test("« Rester éteint » stays visible on a look that also writes a gobo, so it can be undone", async ({ page, request }) => {
    await put(request, { ...raw("pl-dim-gobo", "PL Gradateur gobo", { [DIM]: 153, [GOBO]: 20 }), dimmerAlone: "dark" });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gradateur gobo" }).click();
    const option = page.locator(".look-editor fieldset.dimmer-alone");
    await expect(option.getByRole("radio", { name: "Rester éteint" })).toBeChecked();
    await expect(option.locator(".dimmer-alone-warning")).toHaveCount(0);
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("« Rester éteint » stays visible on a colour look that carries it", async ({ page, request }) => {
    await put(request, { ...RED, id: "pl-red-dark", name: "PL Rouge éteint", dimmerAlone: "dark" });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Rouge éteint" }).click();
    const option = page.locator(".look-editor fieldset.dimmer-alone");
    await expect(option.getByRole("radio", { name: "Rester éteint" })).toBeChecked();
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("the radios of the dimmer-only option stay put when the warning comes and goes", async ({ page, request }) => {
    await put(request, raw("pl-dim-place", "PL Gradateur place", { [DIM]: 153 }));
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gradateur place" }).click();
    const option = page.locator(".look-editor fieldset.dimmer-alone");
    const white = option.getByRole("radio", { name: "Allumer sans couleur" });
    const dark = option.getByRole("radio", { name: "Rester éteint" });
    await expect(option.locator(".dimmer-alone-warning")).toBeVisible();
    const before = [(await white.boundingBox())!.y, (await dark.boundingBox())!.y];
    await dark.check();
    await expect(option.locator(".dimmer-alone-warning")).toHaveCount(0);
    expect([(await white.boundingBox())!.y, (await dark.boundingBox())!.y]).toEqual(before);
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("the « Gradateur seul » template warns as soon as its dimmer is added", async ({ page }) => {
    await login(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await expect(editor.locator(".dimmer-alone-warning")).toHaveCount(0); // no channel yet: nothing lights
    await editor.getByRole("checkbox", { name: "Lyre Un" }).check();
    await expect(editor.locator(".dimmer-alone-warning")).toHaveText("⚠ Sans look couleur, ce look allume le projecteur seul (une lyre à roue montre la case où est sa roue)");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("mixed channels: one value per column, a fixture without the channel is told", async ({ page }) => {
    await login(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Lyre Un" }).check(); // the gobo wheel comes with it
    await expect(editor.locator(".raw-pick-hint")).toContainText("Ajouté : Gobo Wheel (1 projecteur)"); // not « déjà ajouté »: it moved on to the next channel
    await expect(editor.locator(".raw-pick-hint")).not.toContainText("Déjà ajouté");
    await editor.getByLabel("canal", { exact: true }).selectOption({ label: "Gobo Wheel" });
    await expect(editor.locator(".raw-pick-hint")).toContainText("Déjà ajouté"); // chosen again by hand, it is
    await expect(editor.getByRole("button", { name: "+ Ajouter le canal" })).toBeDisabled();
    await editor.getByRole("checkbox", { name: "Lyre Deux" }).check();
    await expect(editor.locator(".raw-pick-hint")).toContainText("Ajouté : Gobo Wheel (1 projecteur)"); // Lyre Deux is new: its gobo wheel joins the column
    await expect(editor.getByLabel("pas 1 · Gobo Wheel (2 projecteurs)", { exact: true })).toHaveValue("0");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });
});

test.describe("a value per fixture", () => {
  test("a look whose lyres differ shows each value; equal ones share a column that can be split", async ({ page, request }) => {
    await put(request, { ...raw("pl-gobo-diff", "PL Gobo différent", { [GOBO]: 20 }, ["pl-a", "pl-b"]), channels: { targets: [{ fixture: "pl-a", offset: GOBO }, { fixture: "pl-b", offset: GOBO }], steps: [[20, 30]] } });
    await put(request, raw("pl-gobo-same", "PL Gobo commun", { [GOBO]: 20 }, ["pl-a", "pl-b"]));
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gobo différent" }).click();
    const editor = page.locator(".look-editor");
    const one = editor.getByLabel("pas 1 · Lyre Un · Gobo Wheel", { exact: true });
    const two = editor.getByLabel("pas 1 · Lyre Deux · Gobo Wheel", { exact: true });
    await expect(one).toHaveValue("20");
    await expect(two).toHaveValue("30"); // never hidden behind a single « ≠ » column
    await one.fill("25");
    await expect(two).toHaveValue("30");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page); // the draft changed: asked first
    await page.getByRole("button", { name: "Modifier PL Gobo commun" }).click();
    const shared = page.locator(".look-editor").getByLabel("pas 1 · Gobo Wheel (2 projecteurs)", { exact: true });
    await expect(shared).toHaveValue("20");
    await page.locator(".look-editor").getByRole("checkbox", { name: "Une valeur par projecteur" }).check();
    await page.locator(".look-editor").getByLabel("pas 1 · Lyre Un · Gobo Wheel", { exact: true }).fill("10");
    await expect(page.locator(".look-editor").getByLabel("pas 1 · Lyre Deux · Gobo Wheel", { exact: true })).toHaveValue("20");
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("typing key by key never merges two lyres whose values meet on the way", async ({ page, request }) => {
    await put(request, { ...raw("pl-dim-typing", "PL Gradateurs", { [DIM]: 153 }, ["pl-a", "pl-b"]), channels: { targets: [{ fixture: "pl-a", offset: DIM }, { fixture: "pl-b", offset: DIM }], steps: [[153, 13]] } }); // 60 % and 5 %
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Gradateurs" }).click();
    const editor = page.locator(".look-editor");
    const percentOne = editor.getByLabel("pas 1 · Lyre Un · Dimmer · en %", { exact: true });
    const percentTwo = editor.getByLabel("pas 1 · Lyre Deux · Dimmer · en %", { exact: true });
    await expect(percentTwo).toHaveValue("5");
    await percentOne.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("50", { delay: 60 }); // « 5 » meets Lyre Deux's 5 %
    await expect(percentOne).toHaveValue("50");
    await expect(percentOne).toBeFocused();
    await expect(percentTwo).toHaveValue("5"); // never overwritten
    // the same on the byte field: 153 → « 1 », « 13 » (Lyre Deux's byte), « 130 »
    const byteOne = editor.getByLabel("pas 1 · Lyre Un · Dimmer", { exact: true });
    await byteOne.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("130", { delay: 60 });
    await expect(byteOne).toHaveValue("130");
    await expect(byteOne).toBeFocused();
    await expect(editor.getByLabel("pas 1 · Lyre Deux · Dimmer", { exact: true })).toHaveValue("13");
    // only the user's own choice merges them again
    await editor.getByRole("checkbox", { name: "Une valeur par projecteur" }).uncheck();
    await expect(editor.getByLabel("pas 1 · Dimmer (2 projecteurs)", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("a lyre added with another value keeps its own column, through the typing", async ({ page, request }) => {
    await put(request, { ...raw("pl-dim-add", "PL Ajout", { [DIM]: 64 }, ["pl-a"]) });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Ajout" }).click();
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Lyre Deux" }).check();
    await editor.getByLabel("canal", { exact: true }).selectOption({ label: "Dimmer" });
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
    const one = editor.getByLabel("pas 1 · Lyre Un · Dimmer", { exact: true });
    const two = editor.getByLabel("pas 1 · Lyre Deux · Dimmer", { exact: true });
    await expect(one).toHaveValue("64");
    await expect(two).toHaveValue("255"); // a new fixture starts at full: its value is not hidden behind the first one's
    await two.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("64", { delay: 60 }); // the values meet
    await expect(two).toHaveValue("64");
    await expect(two).toBeFocused();
    await one.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("10", { delay: 60 });
    await expect(two).toHaveValue("64"); // still its own column
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("adding another channel leaves the columns the user merged merged", async ({ page, request }) => {
    await put(request, { ...raw("pl-dim-merge", "PL Fusion", { [DIM]: 153 }, ["pl-a", "pl-b"]), channels: { targets: [{ fixture: "pl-a", offset: DIM }, { fixture: "pl-b", offset: DIM }], steps: [[64, 255]] } });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Fusion" }).click();
    const editor = page.locator(".look-editor");
    const split = editor.getByRole("checkbox", { name: "Une valeur par projecteur" });
    await expect(split).toBeChecked(); // the values differ: one column each when opened
    await split.uncheck();
    const shared = editor.getByLabel("pas 1 · Dimmer (2 projecteurs)", { exact: true });
    await expect(shared).toBeVisible();
    // a gobo for the first lyre only
    await editor.getByRole("checkbox", { name: "Lyre Un" }).check();
    await editor.getByLabel("canal", { exact: true }).selectOption({ label: "Gobo Wheel" });
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
    await expect(editor.getByLabel("pas 1 · Lyre Un · Gobo Wheel", { exact: true })).toBeVisible();
    await expect(split).not.toBeChecked();
    await expect(shared).toBeVisible(); // still merged
    // a common value drives both lyres
    await shared.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("100", { delay: 60 });
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = await command<{ channels: { targets: { fixture: string; offset: number }[]; steps: number[][] } }>(request, "look.get", { id: "pl-dim-merge" });
    const at = (fixture: string, offset: number) => saved.channels.steps[0]![saved.channels.targets.findIndex((t) => t.fixture === fixture && t.offset === offset)];
    expect([at("pl-a", DIM), at("pl-b", DIM)]).toEqual([100, 100]);
  });

  test("a fixture with twin channel names joining does not split the dimmers merged by hand", async ({ page, request }) => {
    const dimmer = { offset: DIM, name: "Dimmer", attribute: "intensity" };
    await page.route("**/commands/venue.fixture.channels", (route) => route.fulfill({ json: { ok: true, result: [
      { id: "pl-a", name: "Lyre Un", channels: [dimmer] },
      { id: "pl-b", name: "Lyre Deux", channels: [dimmer] },
      { id: "pl-c", name: "Lyre Trois", channels: [{ offset: 0, name: "Gobo Wheel", attribute: "other" }, { offset: 1, name: "Dimmer", attribute: "intensity" }, { offset: 2, name: "Dimmer", attribute: "intensity" }] },
    ] } }));
    await put(request, { ...raw("pl-dim-twin", "PL Jumeaux", { [DIM]: 153 }, ["pl-a", "pl-b"]), channels: { targets: [{ fixture: "pl-a", offset: DIM }, { fixture: "pl-b", offset: DIM }], steps: [[64, 255]] } });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Jumeaux" }).click();
    const editor = page.locator(".look-editor");
    const split = editor.getByRole("checkbox", { name: "Une valeur par projecteur" });
    await expect(split).toBeChecked();
    await split.uncheck();
    await editor.getByRole("checkbox", { name: "Lyre Trois" }).check();
    await editor.getByLabel("canal", { exact: true }).selectOption({ label: "Gobo Wheel" });
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
    await expect(editor.getByLabel("pas 1 · Lyre Trois · Gobo Wheel", { exact: true })).toBeVisible();
    await expect(split).not.toBeChecked();
    await expect(editor.getByLabel("pas 1 · 8. Dimmer (2 projecteurs)", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });

  test("the badge of the Show list is at least 12 px", async ({ page, request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await login(page);
    await openPage(page, "Show");
    const size = await page.locator('[data-look="pl-gobo-a"] .look-kind-pill').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(size).toBeGreaterThanOrEqual(12);
  });
});

test.describe("sub-looks: the partial looks are proposed with their badge", () => {
  test("the picker offers a partial look with its badge, the parent plays it", async ({ page, request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent" });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    const editor = page.locator(".look-editor");
    const section = editor.locator(".sub-look-editor");
    await section.getByRole("button", { name: /Ajouter un sous-look/ }).click();
    const search = section.getByRole("searchbox", { name: "Rechercher un sous-look" });
    await search.fill("gobo");
    await expect(section.locator(".search-list")).toContainText("PL Gobo A");
    await expect(section.locator(".search-list")).toContainText("gobo"); // its badge
    await section.locator(".search-list").getByRole("button", { name: /PL Gobo A/ }).click();
    await expect(section.locator(".look-kind-pill")).toContainText("+ gobo");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await command(request, "look.go", { id: "pl-parent" });
    expect(await bytes(request, "pl-c")).toMatchObject({ gobo: 20, dim: 255 });
    await command(request, "look.stop", { id: "pl-parent" });
    expect(await bytes(request, "pl-c")).toMatchObject({ gobo: 0, dim: 0 });
  });
});

test.describe("the badge on the Live buttons", () => {
  test("a dashboard button carries the badge of its partial look", async ({ page, request }) => {
    await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
    await put(request, raw("pl-dim60", "PL Gradateur 60", { [DIM]: 153 }));
    await put(request, raw("pl-mix", "PL Mélange", { [GOBO]: 20, [DIM]: 100 }));
    await put(request, { id: "pl-move-c", name: "PL Mouvement", canvas: "pl-canvas", technique: { kind: "aucune" }, move: { shape: "fixe" } });
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: [RED.id, "pl-gobo-a", "pl-dim60", "pl-move-c", "pl-mix"].map((look, x) => ({ id: `pl-w${x}`, kind: "look", x, y: 0, w: 1, h: 1, target: look })) } });
    await login(page);
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    const pill = (name: string) => page.locator(".dgrid button.look", { hasText: name }).locator(".look-kind-pill");
    await expect(pill("PL Gobo A")).toContainText("+ gobo");
    await expect(pill("PL Gradateur 60")).toContainText("+ gradateur");
    await expect(pill("PL Mouvement")).toContainText("+ déplacement");
    await expect(pill("PL Mélange")).toContainText("+ partiel");
    await expect(page.locator(".dgrid button.look", { hasText: "PL Rouge" }).locator(".look-kind-pill")).toHaveCount(0);
  });
});

test.describe("D10: the new movement look of the sub-looks leaves no orphan", () => {
  test("closing the parent without saving deletes the movement look made from it; saving keeps it linked", async ({ page, request }) => {
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent" });
    await login(page);
    await openPage(page, "Show");
    const before = (await command<{ id: string }[]>(request, "look.list")).map((l) => l.id);
    const makeChild = async (name: string) => {
      const editor = page.locator(".look-editor").first();
      await editor.getByRole("button", { name: "Nouveau look de mouvement" }).click();
      const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
      await nameField(child).fill(name);
      await child.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(child).toHaveCount(0);
      await expect(editor.locator(".sub-look-entries")).toContainText(name);
    };
    // 1. closed without saving: the look made from it is deleted with it
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    await makeChild("PL Enfant perdu");
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).toContain("pl-enfant-perdu"); // saved at once, as before
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page); // the link to the child is a change of the draft: asked first
    await expect(page.locator(".look-editor")).toHaveCount(0);
    await expect.poll(async () => (await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).toEqual(before);
    // A refused deletion keeps the editor open and the same child is retried on close.
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    await makeChild("PL Enfant à réessayer");
    owned.push("pl-enfant-a-reessayer");
    await page.route("**/commands/look.delete", (route) => route.fulfill({ status: 409, json: { error: "Suppression temporairement refusée" } }), { times: 1 });
    const retryEditor = page.locator(".look-editor");
    await retryEditor.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page);
    await expect(retryEditor.getByRole("alert")).toContainText("Suppression temporairement refusée");
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).toContain("pl-enfant-a-reessayer");
    await retryEditor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(retryEditor).toHaveCount(0);
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).not.toContain("pl-enfant-a-reessayer");

    // 2. saved: the child stays, linked
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    await makeChild("PL Enfant gardé");
    await page.locator(".look-editor").getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.locator(".look-editor")).toHaveCount(0);
    owned.push("pl-enfant-garde");
    const parent = await command<{ subLooks: { look: string }[] }>(request, "look.get", { id: "pl-parent" });
    expect(parent.subLooks.map((l) => l.look)).toEqual(["pl-enfant-garde"]);
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).toContain("pl-enfant-garde");
    // 3. made, unlinked, saved: no orphan either
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    await makeChild("PL Enfant retiré");
    await page.locator(".look-editor").first().getByRole("button", { name: /^Retirer PL Enfant retiré/ }).click();
    await page.locator(".look-editor").getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.locator(".look-editor")).toHaveCount(0);
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).not.toContain("pl-enfant-retire");

    // Restoring an existing version also discards the parent draft and its newly made child.
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    await makeChild("PL Enfant restauration");
    owned.push("pl-enfant-restauration");
    const versions = page.locator(".look-editor .versions");
    await versions.getByText("Versions précédentes", { exact: true }).click();
    onceDialog(page, (dialog) => void dialog.accept());
    await versions.getByRole("button", { name: "Restaurer", exact: true }).first().click();
    await expect(page.locator(".look-editor")).toHaveCount(0);
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).not.toContain("pl-enfant-restauration");
  });
});

test.describe("D10: a deletion refused for good", () => {
  test("Fermer says the movement look stays, then leaves anyway", async ({ page, request }) => {
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent" });
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    const editor = page.locator(".look-editor").first();
    await editor.getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await nameField(child).fill("PL Enfant tenace");
    await child.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(child).toHaveCount(0);
    owned.push("pl-enfant-tenace");
    await page.route("**/commands/look.delete", (route) => route.fulfill({ status: 409, json: { error: "Suppression refusée" } }));
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page); // asked once: the second « Fermer » below leaves without asking again
    await expect(editor.getByRole("alert")).toContainText("reste dans le Show");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(page.locator(".look-editor")).toHaveCount(0);
    await page.unroute("**/commands/look.delete");
    expect((await command<{ id: string }[]>(request, "look.list")).map((l) => l.id)).toContain("pl-enfant-tenace");
  });
});

test.describe("D10: a restoration followed by a refused cleanup", () => {
  test("the stale draft can no longer be saved over the restored look, Fermer still leaves", async ({ page, request }) => {
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent" });
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent", technique: { kind: "plat", color: "#00ff00" } }); // a version to restore
    await login(page);
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    const editor = page.locator(".look-editor").first();
    await editor.getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await nameField(child).fill("PL Enfant restauré");
    await child.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(child).toHaveCount(0);
    owned.push("pl-enfant-restaure");
    await page.route("**/commands/look.delete", (route) => route.fulfill({ status: 409, json: { error: "Suppression refusée" } }));
    const versions = editor.locator(".versions");
    await versions.getByText("Versions précédentes", { exact: true }).click();
    onceDialog(page, (dialog) => void dialog.accept());
    await versions.getByRole("button", { name: "Restaurer", exact: true }).first().click();
    await expect(editor.getByRole("alert")).toContainText("reste dans le Show");
    // the restoration is done: the old draft must not be saved over it
    await expect(editor.getByRole("button", { name: "Enregistrer", exact: true })).toBeDisabled();
    await expect(editor.getByRole("button", { name: "Enregistrer et lancer", exact: true })).toBeDisabled();
    await expect(editor.getByRole("button", { name: "Dupliquer", exact: true })).toBeDisabled();
    const restored = await command<{ technique: { color: string }; subLooks?: unknown }>(request, "look.get", { id: "pl-parent" });
    expect(restored.technique.color).toBe("#ff0000");
    expect(restored.subLooks).toBeUndefined();
    // the way out stays
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(page.locator(".look-editor")).toHaveCount(0);
    await page.unroute("**/commands/look.delete");
  });
});

test.describe("touch and keyboard", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("every control of the template flow is at least 44 px to the finger", async ({ page }) => {
    await login(page);
    await openPage(page, "Show");
    const small = async (locators: ReturnType<Page["locator"]>[]) => {
      const out: string[] = [];
      for (const locator of locators) for (const box of await locator.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40), w: r.width, h: r.height }; }))) if (box.h < 43.5 || box.w < 43.5) out.push(`${box.name} ${Math.round(box.w)}×${Math.round(box.h)}`);
      return out;
    };
    await page.getByRole("button", { name: "Autres modèles de look" }).click();
    expect(await small([page.getByRole("button", { name: "Autres modèles de look" }), page.getByRole("menuitem")])).toEqual([]);
    await page.getByRole("menuitem", { name: "Gradateur seul" }).click();
    const editor = page.locator(".look-editor");
    await expect(editor.locator(".raw-fixture").first()).toBeVisible(); // « Tous » before the list arrives ticks nothing
    await editor.getByRole("button", { name: "Tous", exact: true }).click();
    await expect(editor.locator(".dimmer-alone label")).toHaveCount(2); // the dimmer-only option, under a finger too
    expect(await small([
      editor.locator(".dimmer-alone label"),
      editor.getByLabel("Groupe de projecteurs"), editor.getByRole("button", { name: "Tous", exact: true }), editor.getByRole("button", { name: "Aucun", exact: true }),
      editor.locator(".raw-fixture"), editor.getByLabel("canal", { exact: true }), editor.getByRole("button", { name: "+ Ajouter le canal" }),
      editor.locator(".raw-steps input[type=number]"), editor.locator(".raw-steps button"), editor.getByRole("button", { name: "+ Ajouter un pas" }),
    ])).toEqual([]);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page);

    await openTemplate(page, "Déplacement seul");
    const startChoices = editor.locator(".move-start label");
    await expect(startChoices).toHaveCount(2);
    expect(await small([startChoices])).toEqual([]);
    await startChoices.filter({ hasText: "Position actuelle des lyres" }).tap();
    await startChoices.filter({ hasText: "Centre" }).tap();
    await expect(editor.getByRole("radio", { name: "Centre", exact: true })).toBeChecked();
    await editor.getByRole("button", { name: "Fermer", exact: true }).tap();

    await openTemplate(page, "Gobo / optique seul");
    await editor.getByRole("checkbox", { name: "Lyre Un" }).check();
    const goboSlot = editor.getByLabel("pas 1 · Lyre Un · Gobo Wheel · fonction", { exact: true });
    await expect(goboSlot).toBeVisible();
    expect(await small([goboSlot])).toEqual([]);
    await goboSlot.selectOption({ label: "Star (20–29)" });
    await expect(editor.getByLabel("pas 1 · Lyre Un · Gobo Wheel", { exact: true })).toHaveValue("20");
    await editor.getByRole("button", { name: "Fermer", exact: true }).tap();
  });

  test("the keyboard stays in the editor window, and in the one over it", async ({ page, request }) => {
    await put(request, { ...RED, id: "pl-parent", name: "PL Parent" });
    await login(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.getByRole("dialog", { name: "Gradateur seul" });
    const inside = (dialog: ReturnType<Page["locator"]>) => dialog.evaluate((el) => el.contains(document.activeElement));
    // forward from the last control: back inside; many presses either way never leave the window
    await editor.getByRole("button", { name: "Fermer", exact: true }).focus();
    await page.keyboard.press("Tab");
    expect(await inside(editor)).toBe(true);
    for (let i = 0; i < 60; i++) await page.keyboard.press("Tab");
    expect(await inside(editor)).toBe(true);
    for (let i = 0; i < 60; i++) await page.keyboard.press("Shift+Tab");
    expect(await inside(editor)).toBe(true);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    // the editor over an editor (the movement look of the sub-looks): the keys stay in the top one
    await page.getByRole("button", { name: "Modifier PL Parent" }).click();
    await page.locator(".look-editor").first().getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await expect(child).toBeVisible();
    for (let i = 0; i < 40; i++) await page.keyboard.press("Tab");
    expect(await inside(child)).toBe(true);
    for (let i = 0; i < 40; i++) await page.keyboard.press("Shift+Tab");
    expect(await inside(child)).toBe(true);
    await child.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(child).toHaveCount(0);
    await page.locator(".look-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  });
});

test("Tab wraps in the look editor opened from the Live widget menu", async ({ page, request }) => {
  await put(request, raw("pl-gobo-a", "PL Gobo A", { [GOBO]: 20 }));
  await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: [{ id: "pl-w0", kind: "look", x: 0, y: 0, w: 1, h: 1, target: "pl-gobo-a" }] } });
  await login(page);
  await openPage(page, "Live");
  await page.getByRole("button", { name: /PL Tableau/ }).click();
  await page.locator(".dgrid button.look", { hasText: "PL Gobo A" }).click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
  const dialog = page.getByRole("dialog", { name: "PL Gobo A" });
  await expect(dialog.locator(".look-editor")).toBeVisible();
  const controls = dialog.locator(":is(input, select, textarea, button, summary, [href], [tabindex]):not(:disabled, [tabindex='-1'])").filter({ visible: true });
  const first = controls.first();
  const last = controls.last();
  await last.focus();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  // untouched, Escape closes it (docs/specs/ui-dashboards.md, « Fermeture et brouillon »)
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test.describe("a readable preview: the canvas of the ticked fixtures, and the warning of a look that lights nothing", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  for (const [template, name] of [["Gobo / optique seul", "gobo"], ["Gradateur seul", "gradateur"]] as const) {
    test(`${name}: ticking fixtures moves the look to the canvas that drives them, never a canvas without them`, async ({ page }) => {
      await login(page);
      await openTemplate(page, template);
      const editor = page.locator(".look-editor");
      await editor.getByLabel("Groupe de projecteurs").selectOption({ label: "PL Duo (2)" });
      await expect(editor.getByRole("checkbox", { name: "Lyre Un" })).toBeChecked();
      await expect(editor.locator("label.field", { hasText: /^Canevas/ }).locator("select")).toHaveValue("pl-canvas");
    });
  }

  test("a group cannot be chosen before the fixtures are read, so that choosing it ticks them", async ({ page }) => {
    await login(page);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/commands/venue.fixture.channels", async (route) => {
      await held;
      await route.continue().catch(() => undefined);
    });
    const groups = page.waitForResponse((res) => res.url().endsWith("/commands/group.list"));
    await openTemplate(page, "Gradateur seul");
    await (await groups).finished();
    const editor = page.locator(".look-editor");
    const group = editor.getByLabel("Groupe de projecteurs");
    await expect(group.locator("option", { hasText: "PL Duo (2)" })).toHaveCount(1);
    await expect(group).toBeDisabled();
    answer();
    await group.selectOption({ label: "PL Duo (2)" });
    await expect(editor.getByRole("checkbox", { name: "Lyre Un" })).toBeChecked();
  });

  test("the preview before launch warns that a gobo look lights nothing, and stays quiet for a dimmer look", async ({ page, request }) => {
    await put(request, raw("pl-peek-gobo", "PL Peek Gobo", { [GOBO]: 20 }));
    await put(request, raw("pl-peek-dim", "PL Peek Gradateur", { [DIM]: 153 }));
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: ["pl-peek-gobo", "pl-peek-dim"].map((look, x) => ({ id: `pl-w${x}`, kind: "look", x, y: 0, w: 1, h: 1, target: look })) } });
    await login(page);
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    await page.getByRole("button", { name: "Voir avant de lancer" }).click();
    await page.locator(".dgrid button.look", { hasText: "PL Peek Gobo" }).click();
    const sheet = page.getByRole("dialog", { name: /Aperçu avant lancement : PL Peek Gobo/ });
    await expect(sheet.getByRole("status")).toContainText("Ce look n'éclaire pas");
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await page.locator(".dgrid button.look", { hasText: "PL Peek Gradateur" }).click();
    const dim = page.getByRole("dialog", { name: /Aperçu avant lancement : PL Peek Gradateur/ });
    await expect(dim.locator(".look-peek")).toBeVisible();
    await expect(dim.getByText("Ce look n'éclaire pas")).toHaveCount(0);
    await page.keyboard.press("Escape");
  });
});

test.describe("a partial look launched alone with nothing that lights its fixtures: a message and a « éteint » mark", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("the Show list marks the look dark until a colour look covers it, and says so at the launch", async ({ page, request }) => {
    await put(request, raw("pl-dark-gobo", "PL Gobo éteint", { [GOBO]: 20 }));
    await put(request, raw("pl-dark-dim", "PL Gradateur clair", { [DIM]: 153 }));
    await login(page);
    await openPage(page, "Show");
    const row = page.locator('[data-look="pl-dark-gobo"]');
    await expect(row.locator(".look-kind-pill[data-dark]")).toContainText("éteint");
    await expect(page.locator('[data-look="pl-dark-dim"] .look-kind-pill[data-dark]')).toHaveCount(0); // a dimmer lights by itself
    await row.locator("button.look").click();
    // information, in a status line of its own, not in the red error
    const note = page.locator(".launch-note");
    await expect(note).toHaveText("« PL Gobo éteint » n'éclaire pas seul : lancez un look couleur");
    await expect(page.locator("span.error")).toHaveCount(0);
    await command(request, "look.stopall");
    // a colour look on the same fixtures lights them: the mark goes, and so does the message
    await command(request, "look.go", { id: RED.id });
    await expect(row.locator(".look-kind-pill[data-dark]")).toHaveCount(0);
    await page.reload();
    await openPage(page, "Show");
    await row.locator("button.look").click();
    await expect(row.locator("button.look.on")).toHaveCount(1);
    await expect(page.locator(".launch-note")).toHaveText(""); // lit by the colour look: nothing to say
    await command(request, "look.stopall");
    await expect(row.locator(".look-kind-pill[data-dark]")).toContainText("éteint");
  });

  test("a Live button carries the mark and says it at the launch", async ({ page, request }) => {
    await put(request, raw("pl-dark-live", "PL Gobo Live", { [GOBO]: 20 }));
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: [{ id: "pl-w0", kind: "look", x: 0, y: 0, w: 1, h: 1, target: "pl-dark-live" }] } });
    await login(page);
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    const button = page.locator(".dgrid button.look", { hasText: "PL Gobo Live" });
    await expect(button.locator(".look-kind-pill[data-dark]")).toContainText("éteint"); // read, even where the cell has no room to show it
    await button.click();
    await expect(page.locator(".live-status")).toContainText("n'éclaire pas seul : lancez un look couleur");
    await expect(page.locator(".live-status .error")).toHaveCount(0);
  });
});

/** The WCAG contrast of a pill's text over what is behind it: its own background, else the first opaque one up the tree. */
async function pillContrast(pill: ReturnType<Page["locator"]>): Promise<number> {
  return pill.evaluate((el) => {
    const parse = (css: string): number[] => (css.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = ([r, g, b]: number[]): number => {
      const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
    };
    let behind: number[] | undefined;
    for (let node: Element | null = el; node && !behind; node = node.parentElement) {
      const c = parse(getComputedStyle(node).backgroundColor);
      if (c.length >= 3 && (c.length === 3 || c[3]! > 0.99)) behind = c;
    }
    const a = luminance(parse(getComputedStyle(el).color));
    const back = luminance(behind ?? [0, 0, 0]);
    return (Math.max(a, back) + 0.05) / (Math.min(a, back) + 0.05);
  });
}

test.describe("the badge of a partial look: « + type », explained without a hover, readable on a playing button", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("the plus is short text in a button and its explanation is the button's description; the pill reads on a playing button", async ({ page, request }) => {
    await put(request, raw("pl-pill-gobo", "PL Pastille Gobo", { [GOBO]: 20 }));
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: [{ id: "pl-w0", kind: "look", x: 0, y: 0, w: 1, h: 1, target: "pl-pill-gobo" }] } });
    await login(page);
    await openPage(page, "Show");
    const row = page.locator('[data-look="pl-pill-gobo"]');
    await expect(row.locator(".look-kind-pill")).toContainText("+ gobo");
    const listButton = row.locator("button.look");
    await expect(listButton.locator(".look-kind-pill")).not.toHaveAttribute("role", /.*/); // no role, no label of its own in a button
    await expect(listButton.locator(".look-kind-pill")).not.toHaveAttribute("aria-label", /.*/);
    await expect(listButton).toHaveAccessibleDescription(/s'ajoute à un autre look/); // no hover needed, said once
    expect(await listButton.evaluate((el) => (el.getAttribute("aria-describedby") ?? "").split(" ").length)).toBe(1);
    await expect.poll(() => pillContrast(row.locator(".look-kind-pill"))).toBeGreaterThanOrEqual(4.5); // at rest
    await command(request, "look.go", { id: "pl-pill-gobo" });
    await expect(row.locator("button.look.on")).toHaveCount(1);
    await expect.poll(() => pillContrast(row.locator(".look-kind-pill"))).toBeGreaterThanOrEqual(4.5); // playing: green behind
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    const live = page.locator(".dgrid button.look.on", { hasText: "PL Pastille Gobo" });
    await expect(live.locator(".look-kind-pill")).toContainText("+ gobo");
    await expect(live).toHaveAccessibleDescription(/s'ajoute à un autre look/);
    await expect.poll(() => pillContrast(live.locator(".look-kind-pill"))).toBeGreaterThanOrEqual(4.5);
  });
});

test.describe("the Show list: a partial look says what it writes, not a technique, a cadence and an order it does not have", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("« Lyre Un · Gobo Wheel », and a dash in the columns that do not apply; a colour look keeps its columns", async ({ page, request }) => {
    await put(request, raw("pl-cols-one", "PL Colonnes une", { [GOBO]: 20 }, ["pl-a"]));
    await put(request, raw("pl-cols-all", "PL Colonnes trois", { [GOBO]: 20 }));
    await put(request, { id: "pl-cols-move", name: "PL Colonnes mouvement", canvas: "pl-canvas", technique: { kind: "aucune" }, move: { shape: "fixe" } });
    await login(page);
    await openPage(page, "Show");
    const cells = async (id: string) => (await page.locator(`[data-look="${id}"] td`).allInnerTexts()).slice(1, 5).map((text) => text.trim());
    await expect.poll(() => cells("pl-cols-one")).toEqual(["Lyre Un · Gobo Wheel", "—", "—", "—"]);
    expect((await cells("pl-cols-all"))[0]).toBe("Lyre Un, Lyre Deux +1 · Gobo Wheel");
    expect(await cells("pl-cols-move")).toEqual(["— · ↻ fixe", "—", "—", "—"]);
    const red = await cells(RED.id);
    expect(red[0]).toBe("plat");
    expect(red.slice(1)).not.toContain("—");
    expect((await cells("pl-cols-one")).join(" ")).not.toMatch(/aucune|claque|boucle/);
  });
});

test.describe("a one-cell Live button, and the canvas choice of the editor", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("in a 1x1 cell the pill, its dark state and the other marks stay inside the button, at 12 px or more", async ({ page, request }) => {
    await put(request, { id: "pl-narrow-dim", name: "PL Un gobo à nom très long", canvas: "pl-canvas", technique: { kind: "aucune" }, move: { shape: "fixe" } }); // « + déplacement », the longest badge, and dark
    await put(request, raw("pl-narrow-mix", "PL Mélange étroit", { [GOBO]: 20, [DIM]: 100 }));
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: ["pl-narrow-dim", "pl-narrow-mix"].map((look, x) => ({ id: `pl-w${x}`, kind: "look", x, y: 0, w: 1, h: 1, target: look })) } });
    await login(page);
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    for (const name of ["PL Un gobo à nom très long", "PL Mélange étroit"]) {
      const button = page.locator(".dgrid button.look", { hasText: name });
      const inside = await button.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll(".sub-look-marks, .sub-look-marks > *")].map((m) => {
          const r = m.getBoundingClientRect();
          const style = getComputedStyle(m);
          // what a box holds must not spill out of it: cut inside (overflow hidden), or whole
          const spills = m.scrollWidth > m.clientWidth + 1 && style.overflowX !== "hidden";
          return { right: r.right <= box.right + 0.5, bottom: r.bottom <= box.bottom + 0.5, spills, size: parseFloat(style.fontSize) };
        });
      });
      expect(inside.length).toBeGreaterThan(0);
      for (const m of inside) expect(m).toMatchObject({ right: true, bottom: true, spills: false });
      for (const m of inside) expect(m.size).toBeGreaterThanOrEqual(12);
    }
  });

  test("the editor adapts the canvas to the ticked fixtures until the user picks one", async ({ page }) => {
    await login(page);
    await openTemplate(page, "Gobo / optique seul");
    const editor = page.locator(".look-editor");
    const canvas = editor.locator("label.field", { hasText: /^Canevas/ }).locator("select");
    await editor.getByLabel("Groupe de projecteurs").selectOption({ label: "PL Duo (2)" });
    await expect(canvas).toHaveValue("pl-canvas"); // not picked by hand yet: adapted
    await canvas.selectOption("qlc"); // the user's own choice
    await editor.getByRole("checkbox", { name: "Lyre Trois" }).check();
    await expect(editor.locator(".raw-column-fixtures").first()).toContainText("Lyre Trois");
    await expect(canvas).toHaveValue("qlc"); // left alone from now on
  });
});

test.describe("the launch note: stale, dangling or hiding something", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("Show: the note of a launch goes when the look is stopped", async ({ page, request }) => {
    await put(request, raw("pl-stale", "PL Note périmée", { [GOBO]: 20 }));
    await login(page);
    await openPage(page, "Show");
    const row = page.locator('[data-look="pl-stale"]');
    await row.locator("button.look").click();
    await expect(page.locator(".launch-note")).toContainText("n'éclaire pas seul");
    await row.locator("button.look").click(); // stopped
    await expect(page.locator(".launch-note")).toHaveText("");
  });

  test("Live: a button describes its badge only when the badge is there; « Annuler » stays beside a note", async ({ page, request }) => {
    await put(request, raw("pl-aria", "PL Aria", { [GOBO]: 20 }));
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: [{ id: "pl-w0", kind: "look", x: 0, y: 0, w: 1, h: 1, target: "pl-aria" }, { id: "pl-w1", kind: "label", label: "PL Étiquette", x: 1, y: 0, w: 2, h: 1 }] } });
    await login(page);
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    const dangling = () => page.evaluate(() => [...document.querySelectorAll("[aria-describedby]")].filter((el) => (el.getAttribute("aria-describedby") ?? "").split(" ").some((id) => !document.getElementById(id))).length);
    expect(await dangling()).toBe(0);
    // arranging: the marks are not shown, so the description must not point at nothing
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await expect(page.locator(".dgrid button.look .sub-look-marks")).toHaveCount(0);
    expect(await dangling()).toBe(0);
    await page.reload();
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    // the note, then a removal: both are said and « Annuler » is not hidden by the note
    await page.locator(".dgrid button.look", { hasText: "PL Aria" }).click();
    await expect(page.locator(".live-status")).toContainText("n'éclaire pas seul");
    await page.locator(".dgrid .cell", { hasText: "PL Étiquette" }).click({ button: "right" });
    await page.getByRole("button", { name: "Retirer du dashboard" }).click();
    const status = page.locator(".live-status[role=status]");
    await expect(status).toContainText("n'éclaire pas seul");
    await expect(status).toContainText("Widget retiré");
    await expect(status.getByRole("button", { name: "Annuler" })).toBeVisible();
  });

  test("a dark pill shows a short visible sign even in a one-cell button", async ({ page, request }) => {
    await put(request, raw("pl-sign", "PL Signe", { [GOBO]: 20 }));
    await command(request, "dashboard.put", { dashboard: { id: "pl-board", name: "PL Tableau", widgets: [{ id: "pl-w0", kind: "look", x: 0, y: 0, w: 1, h: 1, target: "pl-sign" }] } });
    await login(page);
    await openPage(page, "Live");
    await page.getByRole("button", { name: /PL Tableau/ }).click();
    await expect(page.locator(".dgrid button.look .look-kind-pill .dark-sign")).toBeVisible();
  });
});

test.describe("the Show list follows the patch, and the look menu's note does not outlive its launch", () => {
  test.use({ viewport: { width: 1280, height: 1000 } });

  test("a lyre renamed by another client shows in what a partial look writes", async ({ page, request }) => {
    await put(request, raw("pl-renamed", "PL Renommée", { [GOBO]: 20 }, ["pl-a"]));
    await login(page);
    await openPage(page, "Show");
    const row = page.locator('[data-look="pl-renamed"]');
    await expect(row).toContainText("Lyre Un · Gobo Wheel");
    const lyre = (name: string) => ({ fixture: { id: "pl-a", name, manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: UNIVERSE, address: 100 } });
    await command(request, "venue.fixture.put", lyre("Lyre Renommée"));
    await expect(row).toContainText("Lyre Renommée · Gobo Wheel");
    await command(request, "venue.fixture.put", lyre("Lyre Un"));
  });

  test("the launch menu says the note, and a stop clears it", async ({ page, request }) => {
    await put(request, raw("pl-menu-note", "PL Menu note", { [GOBO]: 20 }));
    await login(page);
    await openPage(page, "Show");
    await page.locator('[data-look="pl-menu-note"] button.look').click({ button: "right" });
    await page.getByRole("button", { name: /^▶ Lancer/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "n'éclaire pas seul" }).first()).toBeVisible();
    await page.getByRole("button", { name: /^■ Arrêt/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "n'éclaire pas seul" })).toHaveCount(0);
  });
});
