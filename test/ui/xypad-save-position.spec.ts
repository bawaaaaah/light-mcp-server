import type { Locator, Page } from "@playwright/test";
import { pressYes } from "./dialogs.js";
import { expect, pauseClock, test } from "./fixtures.js";
import { OFF_CENTRE, afterResize, openFixturePanel, openPage } from "./nav.js";

/**
 * « Enregistrer la position » under an XY pad (docs/specs/venue-fixtures-stage.md, « Positions nommées », Interface): the
 * pad's heads saved where they are as a named pan/tilt position by `position.preset.save`, under a free name offered
 * (« Position N »), the heads of the pad only (its group; a pad without a group, every head it drives; the panel's pad,
 * its head). A name already taken asks before replacing (its other heads keep their values) or offers another name; a
 * point is never replaced. A role without `show:write` sees the button greyed on the Live. Everything made here is put
 * back at the end (other specs count heads, groups and positions).
 */

type Fixture = { id: string; name: string; manufacturer: string; model: string; mode: string; universe: number; address: number };
type Dashboard = { id: string; widgets: { id: string; kind: string; x: number; y: number; w: number; h: number; target?: string; label?: string }[] };
type PanTilt = { pan: number; tilt: number };
type Listed = { id: string; name: string; kind: string; values: Record<string, PanTilt> };
type Head = { id: string; sent: PanTilt | null; manual: PanTilt | null };

const GROUP = "xysave-duo";
const WIDGET = "xysave-widget";

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()} (${m.location().url})`);
  });
  return errors;
}

async function login(page: Page, user = "regisseur", pin = "1234"): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(user);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/** A command as the desk (the master token): the set-up of a test, never what the page under test does. */
async function desk<T = unknown>(page: Page, name: string, args: unknown = {}): Promise<T> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  const body = (await res.json()) as { result: T; error?: unknown };
  if (!res.ok()) throw new Error(`${name}: ${JSON.stringify(body)}`);
  return body.result;
}

const listed = (page: Page) => desk<Listed[]>(page, "position.preset.list");
const heads = (page: Page) => desk<Head[]>(page, "position.list");
const sentOf = async (page: Page, id: string) => (await heads(page)).find((h) => h.id === id)?.sent ?? null;

/**
 * Three moving heads (« Lyre », « Lyre B », « Lyre C »), a group of the first two, and an XY widget on that group at
 * the bottom of the first dashboard; `body` runs on the Live; all of it, and the positions made, put back after.
 */
async function withPad(page: Page, body: (cell: Locator) => Promise<void>, target: string | null = GROUP, fourth = false): Promise<void> {
  const { moveFade } = await desk<{ moveFade?: unknown }>(page, "show.settings");
  await desk(page, "show.settings.set", { moveFade: { seconds: 0.1 } });
  const spot = (await desk<Fixture[]>(page, "venue.fixture.list")).find((f) => f.id === "spot")!;
  const before = new Set((await listed(page)).map((p) => p.id));
  await desk(page, "venue.fixture.put", { fixture: { ...spot, id: "spot-b", name: "Lyre B", address: 20 } });
  await desk(page, "venue.fixture.put", { fixture: { ...spot, id: "spot-c", name: "Lyre C", address: 40 } });
  if (fourth) await desk(page, "venue.fixture.put", { fixture: { ...spot, id: "spot-d", name: "Lyre D", address: 60 } });
  await desk(page, "group.put", { group: { id: GROUP, name: "Duo XY", members: { fixtures: ["spot", "spot-b"], groups: [], looks: [] } } });
  const dash = (await desk<Dashboard[]>(page, "dashboard.list"))[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  await desk(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: WIDGET, kind: "xy", x: 0, y: bottom, w: 3, h: 4, ...(target ? { target } : {}) }] } });
  try {
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    const cell = page.locator(`[data-widget="${WIDGET}"]`);
    await cell.scrollIntoViewIfNeeded();
    await expect(cell.getByTestId("xy-sent-dot")).toHaveCount(target ? 2 : fourth ? 4 : 3);
    await body(cell);
  } finally {
    await desk(page, "dashboard.put", { dashboard: dash });
    // the page leaves the pad before its group goes (it would ask for a group that is no more)
    await page.reload().catch(() => undefined);
    for (const p of await listed(page)) if (!before.has(p.id)) await desk(page, "position.preset.delete", { id: p.id, force: true });
    await desk(page, "position.home", {});
    await desk(page, "group.delete", { id: GROUP, force: true });
    for (const id of ["spot-b", "spot-c", ...(fourth ? ["spot-d"] : [])]) await desk(page, "venue.fixture.delete", { id, force: true });
    await desk(page, "venue.fixture.put", { fixture: spot });
    await desk(page, "show.settings.set", { moveFade: moveFade ?? null });
  }
}

/** A tap on the pad at (x across, y down) as fractions of its frame: pan = x, tilt = 1 − y. */
async function tapPad(page: Page, cell: Locator, x: number, y: number): Promise<void> {
  const pad = cell.locator(".pad");
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

/** Whether the whole of a text field is selected (typed over at once). */
const selectedWhole = (input: Locator) => input.evaluate((el) => (el as HTMLInputElement).selectionStart === 0 && (el as HTMLInputElement).selectionEnd === (el as HTMLInputElement).value.length);

/** The window opened by « Enregistrer la position ». */
const saveWindow = (page: Page) => page.getByRole("dialog").filter({ has: page.getByRole("form", { name: "Enregistrer la position" }) });

test("a pad's position saved under the name offered, listed at once, recalled to the same pan and tilt, its group only", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async (cell) => {
    // one position already there: the name offered counts it (« Position 2 », never « Position 1 » again)
    await desk(page, "position.preset.put", { position: { id: "xysave-seed", name: "Contre XY", values: { spot: { pan: 0.2, tilt: 0.2 } } } });
    const count = (await listed(page)).length;
    await tapPad(page, cell, 0.7, 0.3);
    await expect.poll(async () => Math.round(((await sentOf(page, "spot-b"))?.pan ?? 0) * 10)).toBe(7);
    const cBefore = await sentOf(page, "spot-c");
    await page.screenshot({ path: "test-results/xysave-pad-1280.png" });
    await cell.getByRole("button", { name: "Enregistrer la position" }).click();
    const dialog = saveWindow(page);
    const name = dialog.getByRole("textbox", { name: "Nom" });
    await expect(name).toHaveValue(`Position ${count + 1}`);
    await expect(name).toBeFocused();
    await expect.poll(() => selectedWhole(name), { message: "the name offered, selected" }).toBe(true);
    await expect(dialog).toHaveAttribute("aria-label", "Enregistrer la position : « Duo XY »");
    await expect(dialog.getByTestId("pad-save-heads")).toHaveText("Le groupe « Duo XY » : Lyre, Lyre B");
    await page.screenshot({ path: "test-results/xysave-window-1280.png" });
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText(`Position « Position ${count + 1} » enregistrée`);
    await expect(dialog).toHaveCount(0);
    const saved = (await listed(page)).find((p) => p.name === `Position ${count + 1}`)!;
    // the pad's group only: « Lyre C », which the pad does not drive, is not in it
    expect(Object.keys(saved.values).sort()).toEqual(["spot", "spot-b"]);
    // where the pad was let go (70 % across, 30 % down)
    for (const id of ["spot", "spot-b"]) expect(saved.values[id]).toEqual({ pan: expect.closeTo(0.7, 2), tilt: expect.closeTo(0.7, 2) });
    const sent = (await heads(page)).filter((h) => h.id !== "spot-c");
    for (const h of sent) {
      expect(saved.values[h.id]!.pan).toBeCloseTo(h.sent!.pan, 2);
      expect(saved.values[h.id]!.tilt).toBeCloseTo(h.sent!.tilt, 2);
    }
    expect(await sentOf(page, "spot-c")).toEqual(cBefore);
    // listed at once on the Show page
    await openPage(page, "Show");
    await expect(page.locator(`.position-row[data-position="${saved.id}"]`)).toContainText(`Position ${count + 1}`);
    await openPage(page, "Live");
    // the heads elsewhere, then the position recalled: the same pan and tilt again
    await cell.scrollIntoViewIfNeeded();
    await tapPad(page, cell, 0.2, 0.8);
    await expect.poll(async () => Math.round(((await sentOf(page, "spot"))?.pan ?? 0) * 10)).toBe(2);
    await desk(page, "position.preset.go", { id: saved.id });
    for (const id of ["spot", "spot-b"]) {
      await expect.poll(async () => (await sentOf(page, id))?.pan ?? 0, { timeout: 5000 }).toBeCloseTo(saved.values[id]!.pan, 2);
      await expect.poll(async () => (await sentOf(page, id))?.tilt ?? 0, { timeout: 5000 }).toBeCloseTo(saved.values[id]!.tilt, 2);
    }
    await desk(page, "position.releaseTop", { fixtures: ["spot", "spot-b"] });
  });
  expect(errors).toEqual([]);
});

test("a pad without a group saves every head it drives", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(
    page,
    async (cell) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const lists = "**/commands/position.preset.list";
      await page.route(lists, async (route) => { await held; await route.continue().catch(() => undefined); });
      try {
        await page.reload(); // the list is still on its way when the name is typed
        await expect(cell.getByTestId("xy-sent-dot")).toHaveCount(3);
        await tapPad(page, cell, 0.4, 0.6);
        await expect.poll(async () => Math.round(((await sentOf(page, "spot-c"))?.pan ?? 0) * 10)).toBe(4);
        await cell.getByRole("button", { name: "Enregistrer la position" }).click();
        const dialog = saveWindow(page);
        await expect(dialog.getByTestId("pad-save-heads")).toHaveText("Toutes les lyres du pad : Lyre, Lyre B, Lyre C");
        await expect(dialog).toHaveAttribute("aria-label", "Enregistrer la position : Lyre, Lyre B, Lyre C");
        const save = dialog.getByRole("button", { name: "Enregistrer", exact: true });
        await expect(save).toBeDisabled();
        const name = dialog.getByRole("textbox", { name: "Nom" });
        await name.fill("Tout XY");
        release();
        await expect(save).toBeEnabled();
        await expect(name).toHaveValue("Tout XY");
        await save.click();
      } finally {
        release();
        await page.unroute(lists);
      }
      await expect(page.getByTestId("lock-toast")).toHaveText("Position « Tout XY » enregistrée");
      const saved = (await listed(page)).find((p) => p.name === "Tout XY")!;
      expect(Object.keys(saved.values).sort()).toEqual(["spot", "spot-b", "spot-c"]);
    },
    null,
  );
});

test("a name already taken asks before replacing for the pad's heads, or offers another; a point is never replaced", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async (cell) => {
    await desk(page, "position.preset.put", { position: { id: "xysave-face", name: "Face XY", values: { spot: { pan: 0.1, tilt: 0.1 }, "spot-c": { pan: 0.9, tilt: 0.9 } } } });
    await desk(page, "position.preset.save", { name: "Point XY", point: { x: 0, y: 2, z: 1 } });
    await tapPad(page, cell, 0.7, 0.3);
    await expect.poll(async () => Math.round(((await sentOf(page, "spot-b"))?.pan ?? 0) * 10)).toBe(7);
    const button = cell.getByRole("button", { name: "Enregistrer la position" });
    await button.click();
    const dialog = saveWindow(page);
    const name = dialog.getByRole("textbox", { name: "Nom" });
    await expect(name).toHaveValue(/^Position \d+$/);
    const offered = await name.inputValue();
    // a point carries the name: said in the window, nothing asked, nothing saved
    await name.fill("point xy");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(dialog.getByRole("alert")).toHaveText("« Point XY » est un point de la scène : il ne se remplace pas par des pan/tilt. Choisir un autre nom.");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name, "back on the name, after the press on « Enregistrer »").toBeFocused();
    await expect.poll(() => selectedWhole(name)).toBe(true);
    await name.press("End");
    await name.type(" ");
    await expect(name, "typing clears it").not.toHaveAttribute("aria-invalid");
    // the same name written otherwise: asked; « Annuler » offers another name, nothing changes
    await name.fill("  face xy ");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    const ask = page.locator(".ask-confirm");
    await expect(ask).toContainText("Une position « Face XY » existe déjà.");
    await page.screenshot({ path: "test-results/xysave-exists-1280.png" });
    await ask.getByRole("button", { name: "Annuler" }).click();
    await expect(ask).toHaveCount(0);
    await expect(name).toHaveValue(offered);
    await expect(dialog.getByRole("alert")).toHaveText("« Face XY » existe déjà : un autre nom est proposé.");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toBeFocused();
    await expect.poll(() => selectedWhole(name), { message: "the name offered, selected" }).toBe(true);
    expect((await listed(page)).find((p) => p.id === "xysave-face")!.values).toEqual({ spot: { pan: 0.1, tilt: 0.1 }, "spot-c": { pan: 0.9, tilt: 0.9 } });
    // asked again, replaced: the pad's heads take the new values, « Lyre C » keeps its own; no second position
    await name.fill("Face XY");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await pressYes(ask.getByRole("button", { name: "Remplacer" }));
    await expect(page.getByTestId("lock-toast")).toHaveText("Position « Face XY » remplacée");
    const all = await listed(page);
    expect(all.filter((p) => p.name === "Face XY")).toHaveLength(1);
    const face = all.find((p) => p.id === "xysave-face")!;
    expect(Object.keys(face.values).sort()).toEqual(["spot", "spot-b", "spot-c"]);
    expect(face.values["spot-c"]).toEqual({ pan: 0.9, tilt: 0.9 });
    expect(face.values.spot!.pan).toBeCloseTo(0.7, 1);
    expect(face.values["spot-b"]!.tilt).toBeCloseTo(0.7, 1);
  });
  expect(errors).toEqual([]);
});

test("the head's panel saves its head only; a read-only account sees the Live button greyed", async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async () => {
    const spot = (await desk<(Fixture & { position?: object })[]>(page, "venue.fixture.list")).find((f) => f.id === "spot")!;
    await desk(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 4 }, mount: "hung" } });
    await openPage(page, "Lieu");
    const body = page.locator('.stage-plan g.fixture[data-fixture="spot"] > g').first();
    await openFixturePanel(page, body, OFF_CENTRE);
    const panel = page.locator(".fixture-panel");
    await expect(panel).toBeVisible();
    await tapPad(page, panel.locator(".xy").first(), 0.3, 0.5);
    await expect.poll(async () => Math.round(((await sentOf(page, "spot"))?.pan ?? 0) * 10)).toBe(3);
    await panel.locator(".xy").first().scrollIntoViewIfNeeded();
    await panel.locator(".xy").first().getByRole("button", { name: "Enregistrer la position" }).click();
    const dialog = saveWindow(page);
    await expect(dialog.getByTestId("pad-save-heads")).toHaveText("La lyre « Lyre »");
    await dialog.getByRole("textbox", { name: "Nom" }).fill("Seule XY");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Position « Seule XY » enregistrée");
    // listed at once in the panel's own picker, already on screen (no page opened again)
    await expect(panel.getByRole("region", { name: "Rappeler une position" })).toContainText("Seule XY");
    await panel.locator(".xy").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/xysave-panel-1280.png" });
    await page.setViewportSize({ width: 375, height: 812 });
    await afterResize(page);
    await page.waitForTimeout(400); // the drawer's slide, if the narrow layout shows it for a moment
    await panel.locator(".xy-actions").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/xysave-panel-375.png" });
    await page.setViewportSize({ width: 1280, height: 900 });
    expect(Object.keys((await listed(page)).find((p) => p.name === "Seule XY")!.values)).toEqual(["spot"]);
    // read-only, in a browser of its own: the Live's pad shows the button, greyed with the reason
    const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 1280, height: 900 }, locale: "fr-FR" });
    try {
      const reader = await context.newPage();
      await login(reader, "lecture", "1357");
      const cell = reader.locator(`[data-widget="${WIDGET}"]`);
      await cell.scrollIntoViewIfNeeded();
      const button = cell.getByRole("button", { name: "Enregistrer la position" });
      await expect(button).toBeDisabled();
      await expect(button).toHaveAttribute("title", "droit requis");
    } finally {
      await context.close();
    }
  });
});

test("replacing takes only the pad's heads held by hand: not one following a look's shape, frozen hard, or recalled to it (P3)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(
    page,
    async (cell) => {
      const all = ["spot", "spot-b", "spot-c", "spot-d"];
      const stored = Object.fromEntries(all.map((id) => [id, { pan: 0.1, tilt: 0.1 }]));
      await desk(page, "position.preset.put", { position: { id: "xysave-face", name: "Face XY", values: stored } });
      // a look whose circle moves « Lyre B »
      await desk(page, "venue.canvas.put", { canvas: { id: "xysave-canvas", name: "Lyre B seule", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot-b", head: -1 }] }] } });
      await desk(page, "look.put", { look: { id: "xysave-circle", name: "Cercle XY", canvas: "xysave-canvas", technique: { kind: "aucune" }, move: { shape: "cercle", center: { pan: 0.5, tilt: 0.5 }, size: { pan: 0.2, tilt: 0.2 } } } });
      try {
        // nothing held by hand yet: refused, said, nothing asked
        await cell.getByRole("button", { name: "Enregistrer la position" }).click();
        const dialog = saveWindow(page);
        const name = dialog.getByRole("textbox", { name: "Nom" });
        await name.fill("Face XY");
        await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(dialog.getByRole("alert")).toHaveText("Aucune lyre de ce pad n'est tenue à la main : seules les lyres placées au pad remplacent les valeurs de « Face XY ». Les placer au pad, ou choisir un autre nom.");
        await expect(name).toHaveAttribute("aria-invalid", "true");
        await expect(dialog).toHaveAttribute("aria-label", "Enregistrer la position : 4 lyres");
        await expect(page.locator(".ask-confirm")).toHaveCount(0);
        await dialog.getByRole("button", { name: "Fermer" }).click();
        // every head at the pad, then: B handed back to its look's circle, C frozen hard while still held by hand (it keeps `manual`, the lock masks it), D recalled to « Face XY »
        await tapPad(page, cell, 0.7, 0.3);
        await expect.poll(async () => (await heads(page)).filter((h) => all.includes(h.id) && h.manual?.pan === 0.7).length).toBe(4);
        await desk(page, "position.releaseTop", { fixtures: ["spot-b"] });
        await desk(page, "look.go", { id: "xysave-circle" });
        await desk(page, "motion.freeze", { fixtures: ["spot-c"], level: "hard" });
        await desk(page, "position.preset.go", { id: "xysave-face", fixtures: ["spot-d"] });
        await expect.poll(async () => (await desk<{ id: string; recalled?: string }[]>(page, "position.list")).find((h) => h.id === "spot-d")?.recalled).toBe("xysave-face");
        await expect.poll(async () => (await heads(page)).find((h) => h.id === "spot-b")?.manual ?? null).toBe(null);
        expect((await heads(page)).find((h) => h.id === "spot-c")?.manual, "C still held by hand under the lock").not.toBe(null);
        await cell.getByRole("button", { name: "Enregistrer la position" }).click();
        await name.fill("Face XY");
        await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
        const ask = page.locator(".ask-confirm");
        // the question names the heads really replaced, those kept, and that it is recalled now
        await expect(ask).toContainText("Remplacer ses valeurs pour les lyres tenues à la main : Lyre ?");
        await expect(ask).toContainText("Pas tenues à la main, elles gardent leur valeur : Lyre B, Lyre C, Lyre D.");
        await expect(ask).toContainText("Elle est rappelée en ce moment : Lyre D.");
        await page.screenshot({ path: "test-results/xysave-replace-held-1280.png" });
        await pressYes(ask.getByRole("button", { name: "Remplacer" }));
        await expect(page.getByTestId("lock-toast")).toHaveText("Position « Face XY » remplacée");
        const face = (await listed(page)).find((p) => p.id === "xysave-face")!;
        expect(face.values.spot).toEqual({ pan: expect.closeTo(0.7, 2), tilt: expect.closeTo(0.7, 2) });
        for (const id of ["spot-b", "spot-c", "spot-d"]) expect(face.values[id], id).toEqual({ pan: 0.1, tilt: 0.1 });
      } finally {
        await desk(page, "motion.unfreeze", { fixtures: ["spot-c"] });
        await desk(page, "look.stopall");
        await desk(page, "look.delete", { id: "xysave-circle", force: true });
        await desk(page, "venue.canvas.delete", { id: "xysave-canvas", force: true });
      }
    },
    null,
    true,
  );
  expect(errors).toEqual([]);
});

test("a head handed back while the question is open is left out of the replacement, and said (heldOnly)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async (cell) => {
    await desk(page, "position.preset.put", { position: { id: "xysave-duo-pos", name: "Duo pos XY", values: { spot: { pan: 0.1, tilt: 0.1 }, "spot-b": { pan: 0.1, tilt: 0.1 } } } });
    await tapPad(page, cell, 0.7, 0.3);
    await expect.poll(async () => (await heads(page)).filter((h) => ["spot", "spot-b"].includes(h.id) && h.manual?.pan === 0.7).length).toBe(2);
    await cell.getByRole("button", { name: "Enregistrer la position" }).click();
    const dialog = saveWindow(page);
    await dialog.getByRole("textbox", { name: "Nom" }).fill("Duo pos XY");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    const ask = page.locator(".ask-confirm");
    await expect(ask).toContainText("Remplacer ses valeurs pour les lyres tenues à la main : Lyre, Lyre B ?");
    // someone hands « Lyre B » back meanwhile
    await desk(page, "position.releaseTop", { fixtures: ["spot-b"] });
    await expect.poll(async () => (await heads(page)).find((h) => h.id === "spot-b")?.manual ?? null).toBe(null);
    await pressYes(ask.getByRole("button", { name: "Remplacer" }));
    await expect(page.getByTestId("lock-toast")).toHaveText("Position « Duo pos XY » remplacée · plus tenues à la main au moment d'enregistrer, gardent leur valeur : Lyre B");
    const saved = (await listed(page)).find((p) => p.id === "xysave-duo-pos")!;
    expect(saved.values.spot).toEqual({ pan: expect.closeTo(0.7, 2), tilt: expect.closeTo(0.7, 2) });
    expect(saved.values["spot-b"]).toEqual({ pan: 0.1, tilt: 0.1 });
  });
});

test("replacing sends no name: a position renamed meanwhile keeps its new name, one deleted meanwhile is not made again", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async (cell) => {
    const values = { spot: { pan: 0.1, tilt: 0.1 }, "spot-b": { pan: 0.1, tilt: 0.1 } };
    await desk(page, "position.preset.put", { position: { id: "xysave-moving", name: "Mouvante XY", values } });
    await tapPad(page, cell, 0.7, 0.3);
    await expect.poll(async () => (await heads(page)).filter((h) => ["spot", "spot-b"].includes(h.id) && h.manual?.pan === 0.7).length).toBe(2);
    const ask = page.locator(".ask-confirm");
    const askReplace = async () => {
      await cell.getByRole("button", { name: "Enregistrer la position" }).click();
      const saving = saveWindow(page);
      await saving.getByRole("textbox", { name: "Nom" }).fill("Mouvante XY");
      await saving.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(ask).toContainText("Une position « Mouvante XY » existe déjà.");
      return saving;
    };
    // renamed while the question is open: replaced, under its new name
    await askReplace();
    await desk(page, "position.preset.put", { position: { id: "xysave-moving", name: "Renommée XY", values } });
    await pressYes(ask.getByRole("button", { name: "Remplacer" }));
    await expect(page.getByTestId("lock-toast")).toHaveText("Position « Renommée XY » remplacée");
    const renamed = (await listed(page)).find((p) => p.id === "xysave-moving")!;
    expect(renamed.name).toBe("Renommée XY");
    expect(renamed.values.spot).toEqual({ pan: expect.closeTo(0.7, 2), tilt: expect.closeTo(0.7, 2) });
    // the old name back, then deleted while the question is open: refused, said, nothing made again
    await openPage(page, "Show");
    const row = page.locator('.position-row[data-position="xysave-moving"]');
    await expect(row).toContainText("Renommée XY");
    await desk(page, "position.preset.put", { position: { id: "xysave-moving", name: "Mouvante XY", values } });
    await expect(row).toContainText("Mouvante XY"); // the shared positions list has heard the rename
    await openPage(page, "Live");
    const dialog = await askReplace();
    await desk(page, "position.preset.delete", { id: "xysave-moving", force: true });
    await pressYes(ask.getByRole("button", { name: "Remplacer" }));
    await expect(dialog.getByRole("alert")).toHaveText("Cette position n'existe plus.");
    expect((await listed(page)).filter((p) => p.id === "xysave-moving" || p.name === "Mouvante XY")).toEqual([]);
  });
});

test("a pad still sending saves nothing and says so; once its write has landed, the position is where it was let go", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  await login(page);
  await withPad(page, async (cell) => {
    // the pad's write held until the refusal has been checked: the save, asked meanwhile, gives up after its second of waiting
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/commands/position.set", async (route) => {
      await held;
      await route.continue().catch(() => undefined); // the page may have moved on (the test over)
    });
    try {
      const before = (await listed(page)).length;
      await tapPad(page, cell, 0.7, 0.3);
      await cell.getByRole("button", { name: "Enregistrer la position" }).click();
      const dialog = saveWindow(page);
      await dialog.getByRole("textbox", { name: "Nom" }).fill("Attente XY");
      await pauseClock(page);
      await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "Fermer" }), "« Fermer » waits for the save under way").toBeDisabled();
      await page.clock.runFor(1000);
      await expect(dialog.getByRole("alert")).toHaveText("Le pad envoie encore, réessayez.", { timeout: 2000 });
      await expect(dialog.getByRole("button", { name: "Fermer" }), "free again once answered").toBeEnabled();
      expect((await listed(page)).length, "nothing saved").toBe(before);
      await page.clock.resume();
      release();
      await expect.poll(async () => Math.round(((await sentOf(page, "spot-b"))?.pan ?? 0) * 10)).toBe(7);
      await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(page.getByTestId("lock-toast")).toHaveText("Position « Attente XY » enregistrée");
      const saved = (await listed(page)).find((p) => p.name === "Attente XY")!;
      for (const id of ["spot", "spot-b"]) expect(saved.values[id]).toEqual({ pan: expect.closeTo(0.7, 2), tilt: expect.closeTo(0.7, 2) });
    } finally {
      release();
      await page.unroute("**/commands/position.set");
    }
  });
});

test("a zone aim still on its way counts as the pad sending: nothing saved until it has landed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  const zone = { id: "xysave-zone", name: "Estrade XY", type: "riser", polygon: [[-3, 2], [-1, 2], [-1, 4], [-3, 4]], floorHeight: 0, aim: { height: 1.5, color: "#22c55e" } };
  const placed = (await desk<Fixture[]>(page, "venue.fixture.list")).find((f) => f.id === "spot")!;
  await desk(page, "venue.fixture.put", { fixture: { ...placed, position: { x: 0, y: 1, z: 5 }, mount: "hung" } });
  await desk(page, "stage.zone.put", { zone });
  try {
    await withPad(page, async (cell) => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/commands/position.aim", async (route) => {
        await held;
        await route.continue().catch(() => undefined); // the page may have moved on (the test over)
      });
      try {
        const before = (await listed(page)).length;
        await cell.getByTestId("xy-zone-chips").getByRole("button", { name: "Estrade XY" }).click();
        await cell.getByRole("button", { name: "Enregistrer la position" }).click();
        const dialog = saveWindow(page);
        await dialog.getByRole("textbox", { name: "Nom" }).fill("Zone XY");
        await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(dialog.getByRole("alert")).toHaveText("Le pad envoie encore, réessayez.", { timeout: 2000 });
        expect((await listed(page)).length, "nothing saved").toBe(before);
      } finally {
        release();
        await page.unroute("**/commands/position.aim");
      }
    });
  } finally {
    await desk(page, "stage.zone.delete", { id: zone.id, force: true });
    await desk(page, "venue.fixture.put", { fixture: placed });
  }
});

test("while the dashboard is arranged, neither a click nor Enter on the button opens the window", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async (cell) => {
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const button = cell.getByRole("button", { name: "Enregistrer la position" });
    await expect(button, "not disabled: the widget is still selected and moved").toBeEnabled();
    // the arranged grid lays its own layer over the cells: the click is sent to the button itself
    await button.dispatchEvent("click");
    await button.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    await expect(page.getByRole("form", { name: "Enregistrer la position" })).toHaveCount(0);
  });
});

test("a save the server refuses is said in the window, which stays open with the name", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  await withPad(page, async (cell) => {
    await page.route("**/commands/position.preset.save", (route) => route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "Refusé par le serveur (essai)" }) }));
    try {
      await tapPad(page, cell, 0.6, 0.4);
      await cell.getByRole("button", { name: "Enregistrer la position" }).click();
      const dialog = saveWindow(page);
      await dialog.getByRole("textbox", { name: "Nom" }).fill("Refus XY");
      await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(dialog.getByRole("alert")).toHaveText("Refusé par le serveur (essai)");
      await expect(dialog.getByRole("textbox", { name: "Nom" })).toHaveValue("Refus XY");
      await expect(dialog, "still open").toBeVisible();
    } finally {
      await page.unroute("**/commands/position.preset.save");
    }
  });
});

test("on a phone the button and the window are finger-sized and nothing spills sideways", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await login(page);
  await withPad(page, async (cell) => {
    const button = cell.getByRole("button", { name: "Enregistrer la position" });
    await button.scrollIntoViewIfNeeded();
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    expect(await button.evaluate((b) => b.scrollWidth <= b.clientWidth + 1)).toBe(true);
    await page.screenshot({ path: "test-results/xysave-pad-375.png" });
    await button.click();
    const dialog = saveWindow(page);
    await expect(dialog.getByRole("textbox", { name: "Nom" })).toHaveValue(/^Position \d+$/);
    for (const control of await dialog.locator("button, input").all()) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
    await page.screenshot({ path: "test-results/xysave-window-375.png" });
    await dialog.getByRole("textbox", { name: "Nom" }).press("Escape");
    await expect(dialog).toHaveCount(0);
    // in English: the button, the window and the heads saved in its words, still finger-sized
    await page.evaluate(() => localStorage.setItem("lang", "en"));
    try {
      await page.reload();
      const english = page.locator(`[data-widget="${WIDGET}"]`).getByRole("button", { name: "Save the position" });
      await english.scrollIntoViewIfNeeded();
      expect((await english.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await english.click();
      const window = page.getByRole("dialog").filter({ has: page.getByRole("form", { name: "Save the position" }) });
      await expect(window.getByRole("textbox", { name: "Name" })).toHaveValue(/^Position \d+$/);
      await expect(window.getByTestId("pad-save-heads")).toHaveText("The group “Duo XY”: Lyre, Lyre B");
      await page.screenshot({ path: "test-results/xysave-window-375-en.png" });
      await window.getByRole("textbox", { name: "Name" }).press("Escape");
    } finally {
      await page.evaluate(() => localStorage.removeItem("lang"));
    }
  });
});

test("a right or middle press on the pad moves no head: only the main button aims", async ({ page }) => {
  await login(page);
  await openPage(page, "Live");
  await withPad(page, async (cell) => {
    const writes: string[] = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/commands/position.set")) writes.push(r.postData() ?? "");
    });
    const pad = cell.locator(".pad");
    const box = (await pad.boundingBox())!;
    const at = { x: box.width * 0.8, y: box.height * 0.2 };
    await pad.click({ button: "right", position: at });
    await page.keyboard.press("Escape"); // the widget's menu, where the right press opens one
    await pad.click({ button: "middle", position: at });
    // long enough for a write the press would have sent: the pad's throttle is far shorter
    await page.waitForTimeout(500);
    expect(writes).toEqual([]);
    // the control of the above: the same press with the main button is sent, and seen
    await pad.click({ position: at });
    await expect.poll(() => writes.length).toBeGreaterThan(0);
  });
});
