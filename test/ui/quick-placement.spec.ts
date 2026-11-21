import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SharedCalibrationSession } from "../../src/plugins/light/commands/shared-calibration.js";
import { aimAt } from "../../src/plugins/light/venue/aim.js";
import type { PatchedFixture } from "../../src/plugins/light/venue/venue.js";

const heads = [
  { id: "quick-a", name: "Lyre rapide A", position: { x: -3, y: 2, z: 4 }, yaw: 20 },
  { id: "quick-b", name: "Lyre rapide B", position: { x: 2, y: 2, z: 3 }, yaw: -44 },
  { id: "quick-c", name: "Lyre rapide C", position: { x: 1, y: -2, z: 3.5 }, yaw: 96 },
];
const stage = { id: "quick-stage", name: "Scène test", type: "stage", polygon: [[-4, 0], [4, 0], [4, 4], [-4, 4]], floorHeight: 0 };
const riser = { id: "quick-riser", name: "Estrade test", type: "riser", polygon: [[-2, 1], [0, 1], [0, 3], [-2, 3]], floorHeight: 0.5, aim: { height: 0.7 } };
const marks = [
  { zone: stage.id, anchor: "corner-0", point: { x: -4, y: 0, z: 0 } },
  { zone: stage.id, anchor: "corner-1", point: { x: 4, y: 0, z: 0 } },
  { zone: stage.id, anchor: "corner-2", point: { x: 4, y: 4, z: 0 } },
  { zone: riser.id, anchor: "aim", point: { x: -1, y: 2, z: 1.2 } },
  { zone: riser.id, anchor: "centre", height: 0.9, point: { x: -1, y: 2, z: 1.4 } },
];

async function command<T = unknown>(page: Page, name: string, args: unknown = {}): Promise<T> {
  const reply = await page.request.post(`/api/plugins/light/commands/${name}`, {
    headers: { authorization: "Bearer ui-test-token" }, data: args,
  });
  expect(reply.ok(), (await reply.text()).slice(0, 1000)).toBe(true);
  return ((await reply.json()) as { result: T }).result;
}

async function patched(page: Page, id: string): Promise<PatchedFixture | undefined> {
  return (await command<PatchedFixture[]>(page, "venue.fixture.list")).find((fixture) => fixture.id === id);
}

async function screenshot(locator: Locator, name: string): Promise<void> {
  const directory = process.env.UI_QUICK_SCREENSHOTS;
  if (directory) await locator.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
}

test("quick placement records drawn landmarks, checks a stage width, applies and reverts approximate positions", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const shows = await command<{ id: string; active: boolean }[]>(page, "show.list");
  const previous = shows.find((show) => show.active);
  if (!previous) throw new Error("No show is open");
  const isolated = await command<{ id: string }>(page, "show.create", { name: "Installation rapide", venue: "new" });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  try {
    await command(page, "stage.zone.put", { zone: stage });
    await command(page, "stage.zone.put", { zone: riser });
    for (const [index, head] of heads.entries()) {
      await command(page, "venue.fixture.put", { fixture: {
        id: head.id, name: head.name, manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 101 + index * 8,
        mount: "hung", position: index ? { ...head.position, x: head.position.x + 0.25 } : undefined,
        orientation: { yaw: head.yaw, pitch: -90, panOffset: 3, tiltOffset: 2 },
      } });
    }
    await page.goto("/#token=ui-test-token");
    await page.getByRole("button", { name: "Lieu", exact: true }).click();
    const survey = page.locator(".survey-box");
    await survey.locator("summary").first().click();
    await survey.getByRole("button", { name: "Installation rapide (sans mètre)" }).click();
    for (const head of heads) await survey.getByRole("checkbox", { name: head.name, exact: true }).check();

    const placement = survey.getByRole("region", { name: "Poser les lyres à l’œil" });
    const first = placement.locator(".survey-head-settings > details").first();
    const firstOnPlan = placement.locator('g[data-fixture="quick-a"] .bar-outline');
    await expect(first).toContainText("À placer");
    const start = survey.getByRole("button", { name: "Commencer les visées" });
    await expect(start).toBeDisabled();
    await firstOnPlan.scrollIntoViewIfNeeded();
    const box = await firstOnPlan.boundingBox();
    if (!box) throw new Error("Unplaced head has no bounds");
    const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x - 30, from.y - 70, { steps: 6 });
    await page.mouse.up();
    await expect(start).toBeEnabled();
    await first.locator("summary").click();
    await first.getByLabel("Montage").selectOption("");
    await first.getByLabel("X · droite (m)").fill("-2,8");
    await first.getByLabel("Y · haut (m)").fill("4");
    await first.getByLabel("Z · fond (m)").fill("2");
    await first.getByLabel("Au sol ± (m)").fill("0,8");
    await first.getByLabel("Cap ± (°)").fill("18");
    await screenshot(placement, "desktop-setup");
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST") return;
      const name = new URL(request.url()).pathname.split("/").at(-1);
      if (name === "venue.fixture.put" || name === "calibration.shared.start") writes.push(name);
    });
    await start.click();
    const newMark = survey.getByRole("button", { name: "Nouveau repère" });
    await expect(newMark).toBeFocused();
    expect(writes).toEqual(["calibration.shared.start"]);
    expect((await patched(page, heads[0]!.id))?.mount).toBeUndefined();
    expect((await patched(page, heads[1]!.id))?.mount).toBe("hung");
    expect((await patched(page, heads[0]!.id))?.position?.uncertainty).toEqual({ xy: 0.8, z: 0.5, angleDeg: 18 });
    const initial = await command<{ session: SharedCalibrationSession }>(page, "calibration.shared.get");
    expect(initial.session.priorSigma?.["quick-a"]).toEqual({ xy: 0.8, z: 0.5, yaw: 18 });

    await newMark.click();
    const mark = page.getByRole("dialog", { name: "Nouveau repère" });
    await mark.getByLabel("Zone de référence").selectOption(stage.id);
    await mark.getByLabel("Point visé").selectOption(marks[0]!.anchor);
    await expect(mark.getByText("Le plan donne un point de départ à ± 0,3 m.", { exact: false })).toBeVisible();
    await screenshot(mark, "desktop-mark");
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot(mark, "phone-mark");
    await page.setViewportSize({ width: 1280, height: 900 });
    await mark.getByRole("button", { name: "Enregistrer le repère" }).click();
    await expect(mark).toBeHidden();
    const session = (await command<{ session: SharedCalibrationSession }>(page, "calibration.shared.get")).session;
    expect(session.points[0]?.known).toEqual({ zone: stage.id, anchor: marks[0]!.anchor });

    await survey.getByLabel("Lyre à piloter").selectOption(heads[0]!.id);
    for (const [index, { point, ...known }] of marks.entries()) {
      const id = index === 0 ? session.points[0]?.id : (await command<{ point: string }>(page, "calibration.shared.point", { label: `Repère ${index + 1}`, known })).point;
      for (const head of heads) {
        const sight = aimAt({ ...head, panOffset: 3, tiltOffset: 2, hung: true, panMax: 540, tiltMax: 270 }, point);
        if ("error" in sight) throw new Error(sight.error);
        await command(page, "position.set", { fixtures: [head.id], ...sight });
        if (index === 0 && head === heads[0]) {
          await survey.getByRole("button", { name: "Enregistrer la visée" }).click();
          await expect(survey.getByRole("button", { name: "Remplacer la visée" })).toBeVisible();
        } else {
          await command(page, "calibration.shared.sight", { fixture: head.id, point: id });
        }
      }
    }
    await expect(survey.getByRole("status").filter({ hasText: "15 visées relevées" })).toBeVisible();
    const scale = survey.getByRole("combobox", { name: "Échelle", exact: true });
    const solve = survey.getByRole("button", { name: "Calculer les positions" });
    await expect(scale).toHaveValue("width");
    await expect(solve).toBeDisabled();
    await scale.selectOption("drawnWidth");
    await survey.getByLabel("Zone de référence").selectOption(stage.id);
    await expect(survey.getByText("8 ± 0,42 m", { exact: false })).toBeVisible();
    await expect(solve).toBeEnabled();
    await scale.selectOption("width");
    await survey.getByLabel("Largeur (m)", { exact: true }).fill("8");
    await solve.click();
    const result = survey.locator(".survey-result");
    await expect(result).toBeVisible({ timeout: 10_000 });
    await expect(result.locator("[data-survey-uncertainty]")).toHaveCount(heads.length);
    await expect(result.getByRole("columnheader", { name: "Marge en hauteur" })).toBeVisible();
    await screenshot(result, "desktop-result");
    await page.setViewportSize({ width: 768, height: 1024 });
    await screenshot(result, "tablet-result");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(result.locator(".survey-table-wrap")).toBeVisible();
    await screenshot(result.locator(".survey-plan"), "phone-plan");
    await screenshot(result.locator(".survey-table-wrap"), "phone-bands");
    await result.getByRole("button", { name: "Appliquer au patch" }).click();
    await expect(result.getByRole("status").filter({ hasText: "Positions appliquées au patch." })).toBeVisible();
    for (const head of heads) expect((await patched(page, head.id))?.position?.uncertainty?.xy).toBeGreaterThan(0);

    await survey.getByRole("button", { name: "Précadrer sur le repère" }).click();
    const sightFeedback = survey.getByRole("status").filter({ hasText: "Écart estimé ±" });
    await expect(sightFeedback).toBeVisible();
    await screenshot(sightFeedback, "phone-mark-aim");

    const stagePlan = page.locator("#venue-stage > .stage-plan");
    await expect(stagePlan.locator("[data-position-uncertainty]")).toHaveCount(heads.length);
    await stagePlan.getByRole("checkbox", { name: "Viser avec les lyres (clic sur le plan)", exact: true }).check();
    await stagePlan.locator(`g.zone[data-zone="${riser.id}"] > polygon`).first().click({ position: { x: 10, y: 10 } });
    await expect(stagePlan.getByRole("status").filter({ hasText: "Écart estimé ±" })).toBeVisible();
    await expect.poll(async () => (await command<{ id: string; aimed?: string }[]>(page, "position.list")).find((head) => head.id === heads[0]!.id)?.aimed).toBe(riser.id);
    await screenshot(stagePlan, "phone-aim");
    await survey.getByRole("button", { name: "Annuler l’application" }).click();
    await expect(survey.getByRole("status").filter({ hasText: "Positions précédentes rétablies." })).toBeVisible();
    expect((await patched(page, heads[0]!.id))?.position?.uncertainty?.xy).toBe(0.8);
    expect((await patched(page, heads[1]!.id))?.position?.uncertainty).toBeUndefined();
    await page.setViewportSize({ width: 1280, height: 900 });
    const polygon = async () => (await command<(typeof stage)[]>(page, "stage.zone.list")).find((zone) => zone.id === stage.id)?.polygon;
    const setMeasuredWidth = async () => {
      await scale.selectOption("width");
      await survey.getByRole("textbox", { name: "Largeur (m)", exact: true }).fill("10");
      await solve.click();
      await expect(result.getByRole("heading", { name: "Mettre le plan à l’échelle" })).toBeVisible();
    };
    await setMeasuredWidth();
    await expect(result.locator(".survey-resize-metrics")).toContainText("8 m");
    await expect(result.locator(".survey-resize-metrics")).toContainText("10 m");
    await expect(result.locator(".survey-resize-metrics")).toContainText("×1,25");
    await expect(result.locator("[data-previous-zone]")).toHaveCount(2);
    expect(await polygon()).toEqual(stage.polygon);
    await screenshot(result.locator(".survey-plan"), "desktop-resize-preview");

    const review = result.getByRole("button", { name: "Vérifier le redimensionnement…" });
    const dialog = page.getByRole("dialog", { name: "Mettre le plan à l’échelle" });
    await review.click();
    await expect(dialog).toContainText(stage.name);
    await expect(dialog).toContainText(riser.name);
    await expect(dialog).toContainText(heads[0]!.name);
    await screenshot(dialog, "desktop-resize-confirm");
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot(dialog, "phone-resize-confirm");
    await dialog.getByRole("button", { name: "Fermer", exact: true }).click();
    expect(await polygon()).toEqual(stage.polygon);

    await result.getByRole("button", { name: "Garder le plan et recalculer" }).click();
    await expect(scale).toHaveValue("drawnWidth");
    await expect(result.getByRole("button", { name: "Appliquer au patch" })).toBeEnabled();
    expect(await polygon()).toEqual(stage.polygon);

    await page.setViewportSize({ width: 1280, height: 900 });
    await setMeasuredWidth();
    await review.click();
    await dialog.getByRole("button", { name: "Appliquer et redimensionner le plan" }).click();
    await expect(dialog).toBeHidden();
    await expect(survey.getByRole("status").filter({ hasText: "Positions appliquées au patch." })).toBeVisible();
    expect(await polygon()).toEqual([[-5, -0.5], [5, -0.5], [5, 4.5], [-5, 4.5]]);
    await expect(stagePlan.locator("[data-position-uncertainty]")).toHaveCount(heads.length);
    await page.setViewportSize({ width: 1280, height: 1100 });
    await screenshot(stagePlan.locator(".plan-scroll"), "desktop-resized-plan");
    await survey.getByRole("button", { name: "Annuler l’application" }).click();
    await expect(survey.getByRole("status").filter({ hasText: "Positions précédentes rétablies." })).toBeVisible();
    expect(await polygon()).toEqual(stage.polygon);
    expect(pageErrors).toEqual([]);
  } finally {
    try {
      await page.goto("about:blank");
      await command(page, "calibration.shared.clear");
      for (const head of heads) if (await patched(page, head.id)) await command(page, "venue.fixture.delete", { id: head.id });
      const zones = await command<{ id: string }[]>(page, "stage.zone.list");
      for (const zone of zones) await command(page, "stage.zone.delete", { id: zone.id, force: true });
    } finally {
      await command(page, "show.open", { id: previous.id });
      await command(page, "show.delete", { id: isolated.id });
    }
  }
});
