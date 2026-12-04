import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { aimAt } from "../../src/plugins/light/venue/aim.js";
import type { SharedCalibrationSession } from "../../src/plugins/light/commands/shared-calibration.js";
import type { Point3 } from "../../src/plugins/light/venue/target-aim.js";
import { onceDialog } from "./dialogs.js";

const points = [
  { x: -2, y: 0, z: 0 }, { x: 2.5, y: 1, z: 0 }, { x: 0, y: 4, z: 0 },
  { x: -1, y: 1.5, z: 1.2 }, { x: 1, y: -1, z: 1.7 },
];
const origin = { x: 1, y: -1, z: 0.2 };
const rig = [
  { id: "survey-a", name: "Lyre A", position: { x: -3, y: 2, z: 4 }, yaw: 20 },
  { id: "survey-b", name: "Lyre B", position: { x: 2, y: 2, z: 3 }, yaw: -44 },
  { id: "survey-c", name: "Lyre C", position: { x: 1, y: -2, z: 3.5 }, yaw: 96 },
];
const fixtureIds = rig.map((head) => head.id);

test.afterEach(async ({ page }) => {
  await command(page.request, "calibration.shared.clear");
  for (const id of fixtureIds) await command(page.request, "venue.fixture.delete", { id });
});
const coordinates = (p: Point3) => ({ x: p.x - origin.x, y: p.z - origin.z, z: p.y - origin.y });
type Report = { session: SharedCalibrationSession | null };
type MarkReply = Report & { point: string };

async function setup(page: Page): Promise<void> {
  for (const [index, head] of rig.entries()) {
    await command(page.request, "venue.fixture.put", { fixture: {
      ...head, manufacturer: "Test", model: "Spot 7", mode: "Standard", address: 101 + index * 8, universe: 2, mount: "hung",
      position: { ...head.position, x: head.position.x + (index ? 0.3 : 0) },
      orientation: { yaw: head.yaw, pitch: -90, panOffset: 3, tiltOffset: 2, invertPan: index === 1, invertTilt: index === 2, swapPanTilt: index === 2 },
    } });
  }
  await command(page.request, "calibration.shared.clear");
}

async function directSurvey(page: Page, known: boolean, firstMark?: string): Promise<void> {
  for (const [index, point] of points.entries()) {
    const id = index === 0 && firstMark ? firstMark : (await command<MarkReply>(page.request, "calibration.shared.point", {
      label: `P${index + 1}`, xyz: known && index < 3 ? coordinates(point) : undefined,
    })).point;
    for (const head of rig) {
      const held = aimAt({ ...head, panOffset: 3, tiltOffset: 2, hung: true, panMax: 540, tiltMax: 270 }, point);
      if ("error" in held) throw new Error(held.error);
      await command(page.request, "position.set", { fixtures: [head.id], pan: held.pan, tilt: held.tilt });
      await command(page.request, "calibration.shared.sight", { fixture: head.id, point: id });
    }
  }
}

async function open(page: Page, lang: "fr" | "en"): Promise<Locator> {
  await page.addInitScript((value) => localStorage.setItem("lang", value), lang);
  await page.goto("/#token=ui-test-token");
  const venue = lang === "fr" ? "Lieu" : "Venue";
  await openPage(page, venue, true);
  const survey = page.locator(".survey-box");
  await survey.locator("summary").first().click();
  await expect(survey).toBeVisible();
  return survey;
}

async function fillCoordinates(container: Locator, values: Point3): Promise<void> {
  for (const [key, value] of Object.entries(values)) {
    await container.getByRole("textbox", { name: new RegExp(`^${key.toUpperCase()} ·`) }).fill(String(value).replace(".", ","));
  }
}

async function snapshot(locator: Locator, name: string): Promise<void> {
  const directory = process.env.UI_SURVEY_SCREENSHOTS;
  if (directory) await locator.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
}

test("surveys a measured mark, records with the fine pad, previews on the plan, applies and reverts", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setup(page);
  const survey = await open(page, "fr");
  for (const head of rig) await survey.getByRole("checkbox", { name: head.name }).check();
  await survey.locator("summary").filter({ hasText: "Garder les décalages de tilt déjà calibrés" }).click();
  const fixed = survey.getByRole("group", { name: "Garder les décalages de tilt déjà calibrés" });
  for (const head of rig) await fixed.getByRole("checkbox", { name: head.name }).check();
  await fillCoordinates(survey, { x: origin.x, y: origin.z, z: origin.y });
  await snapshot(survey, "desktop-setup");
  await survey.getByRole("button", { name: "Commencer les visées" }).click();
  const newMark = survey.getByRole("button", { name: "Nouveau repère" });
  await expect(newMark).toBeFocused();
  await newMark.click();

  const mark = page.getByRole("dialog", { name: "Nouveau repère" });
  await expect(mark.getByRole("textbox", { name: "Nom du repère" })).toBeFocused();
  await mark.getByRole("checkbox", { name: "J’ai mesuré les coordonnées de ce repère" }).check();
  await mark.getByRole("button", { name: "Enregistrer le repère" }).click();
  await expect(mark.getByRole("textbox", { name: "X · droite (m)" })).toBeFocused();
  await fillCoordinates(mark, coordinates(points[0]));
  await mark.getByLabel("Plancher du repère").selectOption("room");
  await snapshot(mark, "desktop-mark");
  await mark.getByRole("button", { name: "Enregistrer le repère" }).click();
  await expect(mark).toBeHidden();
  await expect(survey.getByRole("button", { name: "Nouveau repère" })).toBeFocused();
  const started = (await command<Report>(page.request, "calibration.shared.get")).session;
  expect(started?.origin).toEqual(origin);
  expect(started?.points[0]?.xyz).toEqual(coordinates(points[0]));

  await survey.getByRole("button", { name: "Fine", exact: true }).click();
  await expect(survey.getByRole("button", { name: /^Fine ±/ })).toHaveAttribute("aria-pressed", "true");
  await survey.locator(".pad").press("ArrowRight");
  await survey.getByRole("button", { name: "Enregistrer la visée" }).click();
  await expect(survey.getByRole("button", { name: "Remplacer la visée" })).toBeVisible();
  await snapshot(survey.getByRole("region", { name: "Relever les visées" }), "desktop-capture");

  const id = started?.points[0]?.id;
  expect(id).toBeTruthy();
  await directSurvey(page, true, id);
  await expect(survey.getByRole("status").filter({ hasText: "15 visées relevées" })).toBeVisible();
  await survey.getByText("Mesures entre lyres et repères", { exact: true }).click();
  const relations = survey.locator(".survey-placements");
  await relations.getByRole("listitem").filter({ hasText: "Lyre B" }).getByRole("button", { name: "Ajouter une mesure" }).click();
  const offset = page.getByRole("dialog", { name: "Mesure de Lyre B" });
  await offset.getByLabel("Mesurer depuis").selectOption({ label: "P1" });
  await fillCoordinates(offset, { x: 4, y: 3, z: 2 });
  await offset.getByRole("button", { name: "Enregistrer la mesure" }).click();
  await expect(offset).toBeHidden();
  await relations.getByRole("listitem").filter({ hasText: "Lyre C" }).getByRole("button", { name: "Ajouter une mesure" }).click();
  const distance = page.getByRole("dialog", { name: "Mesure de Lyre C" });
  await distance.getByLabel("Mesurer depuis").selectOption({ label: "Lyre B" });
  await distance.getByLabel("Type de mesure").selectOption("distance");
  await distance.getByLabel("Mesure (m)").fill(String(Math.hypot(1, 4, 0.5)));
  await snapshot(distance, "desktop-distance");
  await distance.getByRole("button", { name: "Enregistrer la mesure" }).click();
  await expect(distance).toBeHidden();
  const placed = (await command<Report>(page.request, "calibration.shared.get")).session;
  expect(placed?.placements).toEqual([
    { fixture: rig[1].id, anchor: { kind: "point", id }, offset: { x: 4, y: 3, z: 2 } },
    { fixture: rig[2].id, anchor: { kind: "fixture", id: rig[1].id }, metres: Math.hypot(1, 4, 0.5) },
  ]);

  await survey.getByRole("button", { name: "Calculer les positions" }).click();
  await expect(survey.locator("[data-survey-ghost]")).toHaveCount(rig.length + points.length);
  const result = survey.locator(".survey-result");
  await expect(result.getByRole("rowheader", { name: "Lyre B" })).toBeVisible();
  await result.getByText("Écart par visée", { exact: true }).click();
  await expect(result.getByRole("button", { name: "Refaire cette visée" })).toHaveCount(rig.length * points.length);
  await result.getByText("Écart par visée", { exact: true }).click();
  await snapshot(result, "desktop-result");
  await page.setViewportSize({ width: 768, height: 1024 });
  await snapshot(result, "tablet-result");
  await page.setViewportSize({ width: 390, height: 844 });
  await snapshot(result.locator(".survey-plan"), "mobile-plan");
  await snapshot(result.locator(".survey-table-wrap"), "mobile-result");

  await expect(survey.getByRole("button", { name: "Appliquer au patch" })).toBeEnabled();
  await survey.getByRole("button", { name: "Appliquer au patch" }).click();
  await expect(survey.getByRole("status", { name: "", exact: true }).filter({ hasText: "Positions appliquées au patch." })).toBeVisible();
  const patched = (await command<{ id: string; position: Point3 }[]>(page.request, "venue.fixture.list")).find((head) => head.id === rig[1].id);
  expect(patched?.position).toEqual(rig[1].position);
  const other = await command<{ id: string }>(page.request, "show.create", { name: "Show voisin", venue: "current", open: false });
  try {
    const undo = survey.getByRole("button", { name: "Annuler l’application" });
    let warning = "";
    onceDialog(page, (dialog) => { warning = dialog.message(); void dialog.dismiss(); });
    await undo.click();
    await expect.poll(() => warning).toContain("Show voisin");
    await expect(undo).toBeEnabled();
    expect((await command<{ id: string; position: Point3 }[]>(page.request, "venue.fixture.list")).find((head) => head.id === rig[1].id)?.position).toEqual(rig[1].position);

    onceDialog(page, (dialog) => void dialog.accept());
    await undo.click();
    const notice = survey.getByRole("status").filter({ hasText: "Positions précédentes rétablies." });
    await expect(notice).toBeVisible();
    await snapshot(notice, "mobile-undo");
    const restored = (await command<{ id: string; position: Point3 }[]>(page.request, "venue.fixture.list")).find((head) => head.id === rig[1].id);
    expect(restored?.position.x).toBeCloseTo(rig[1].position.x + 0.3);
  } finally {
    await command(page.request, "show.delete", { id: other.id });
  }
});

test("shows a resumed relative survey on a phone without allowing a metric patch write", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await command(page.request, "calibration.shared.start", { fixtures: fixtureIds, reference: rig[0].id, fixedTilt: fixtureIds });
  await directSurvey(page, false);
  const survey = await open(page, "en");
  await expect(survey.getByRole("status").filter({ hasText: "15 sights recorded" })).toBeVisible();
  await survey.getByRole("button", { name: "New mark" }).click();
  await page.getByRole("dialog", { name: "New mark" }).getByRole("checkbox", { name: "I measured this mark’s coordinates" }).check();
  await snapshot(page.getByRole("dialog", { name: "New mark" }), "mobile-mark");
  await page.getByRole("dialog", { name: "New mark" }).getByRole("button", { name: "Close" }).click();
  await snapshot(survey.getByRole("region", { name: "Record sightings" }), "mobile-capture");
  await survey.getByRole("button", { name: "Calculate positions" }).click();
  await expect(survey.getByText("Preview in relative units.", { exact: false })).toBeVisible();
  await expect(survey.locator("[data-survey-ghost]")).toHaveCount(rig.length + points.length);
  await expect(survey.getByRole("columnheader", { name: "X / Y / Z (relative units)" })).toBeVisible();
  await expect(survey.getByRole("button", { name: "Apply to patch" })).toHaveCount(0);
  await snapshot(survey.locator(".survey-plan"), "mobile-relative-plan");
  await snapshot(survey.locator(".survey-table-wrap"), "mobile-relative");
});

test("filters the moving heads by both axes and follows patch changes", async ({ page }) => {
  await setup(page);
  const survey = await open(page, "fr");
  const selected = survey.getByRole("checkbox", { name: rig[1].name });
  await expect(selected).toBeVisible();
  const fixture = "survey-pan-only";
  const name = "Projecteur pan seul";
  await command(page.request, "fixture.definition.add", { name: `${fixture}.qxf`, xml: `
    <FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
      <Manufacturer>Test</Manufacturer><Model>Pan only</Model><Type>Scanner</Type>
      <Channel Name="Pan" Preset="PositionPan"/>
      <Mode Name="Standard"><Channel Number="0">Pan</Channel></Mode>
    </FixtureDefinition>
  ` });
  try {
    await command(page.request, "venue.fixture.put", { fixture: { id: fixture, name, manufacturer: "Test", model: "Pan only", mode: "Standard", address: 125, universe: 2 } });
    const patch = await command<{ id: string; movable?: boolean }[]>(page.request, "venue.fixture.list");
    expect(patch.find((item) => item.id === fixture)?.movable).toBe(true);
    await expect(page.locator("#venue-patch").getByText(name, { exact: true })).toBeVisible();
    await expect(survey.getByRole("checkbox", { name })).toHaveCount(0);
    await command(page.request, "venue.fixture.presence", { fixtures: [rig[1].id], present: false });
    await expect(selected).toHaveCount(0);
    await snapshot(survey, "desktop-eligible-heads");
    await command(page.request, "venue.fixture.presence", { fixtures: [rig[1].id], present: true });
    await expect(selected).toBeVisible();
  } finally {
    await command(page.request, "venue.fixture.presence", { fixtures: [rig[1].id], present: true });
    await command(page.request, "venue.fixture.delete", { id: fixture });
    await command(page.request, "library.delete", { id: `shared/${fixture}.qxf` });
  }
});

test("keeps sighting controls disabled across a queued pad write and a pending release", async ({ page }) => {
  await setup(page);
  await command(page.request, "calibration.shared.start", { fixtures: fixtureIds, reference: rig[0].id });
  await command(page.request, "calibration.shared.point", { label: "P1" });
  await command(page.request, "position.set", { fixtures: [rig[0].id], pan: 0.5, tilt: 0.5 });
  const survey = await open(page, "fr");
  const record = survey.getByRole("button", { name: "Enregistrer la visée" });
  const choose = survey.getByLabel("Lyre à piloter");
  const release = survey.getByRole("button", { name: "Rendre la main", exact: true });
  await expect(record).toBeEnabled();

  let releaseWrite!: () => void;
  let releaseMotion!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const motionGate = new Promise<void>((resolve) => { releaseMotion = resolve; });
  await page.route("**/api/plugins/light/commands/position.set", async (route) => {
    await writeGate;
    await route.continue();
  });
  await page.route("**/api/plugins/light/commands/position.releaseTop", async (route) => {
    await motionGate;
    await route.continue();
  });
  try {
    const wrote = page.waitForRequest("**/api/plugins/light/commands/position.set");
    await survey.locator(".pad").press("ArrowRight");
    await wrote;
    await expect(choose).toBeDisabled();
    await release.click();
    const releasing = page.waitForRequest("**/api/plugins/light/commands/position.releaseTop");
    releaseWrite();
    await releasing;
    await expect(choose).toBeDisabled();
    await expect(record).toBeDisabled();
    await snapshot(survey.locator(".survey-sighting"), "desktop-release-pending");
    const released = page.waitForResponse("**/api/plugins/light/commands/position.releaseTop");
    releaseMotion();
    await released;
    await expect(choose).toBeEnabled();
    await expect(record).toBeDisabled();
  } finally {
    releaseWrite();
    releaseMotion();
  }
});

test("refuses a survey with a sight taken on the wrong object and offers to take it again", async ({ page }) => {
  await setup(page);
  await command(page.request, "calibration.shared.start", { fixtures: fixtureIds, reference: rig[0].id, fixedTilt: fixtureIds });
  await directSurvey(page, false);
  const session = (await command<Report>(page.request, "calibration.shared.get")).session!;
  // the first head is neither inverted nor swapped: what the pad is given is what the sight records
  const wrong = session.points[1]!;
  const held = wrong.sights.find((sight) => sight.fixture === rig[0].id)!;
  await command(page.request, "position.set", { fixtures: [rig[0].id], pan: Math.abs(held.pan - 100 / 540), tilt: held.tilt + 70 / 270 });
  await command(page.request, "calibration.shared.sight", { fixture: rig[0].id, point: wrong.id });
  const survey = await open(page, "fr");
  await survey.getByRole("button", { name: "Calculer les positions" }).click();
  const failure = survey.locator(".survey-failure");
  await expect(failure.getByRole("alert")).toContainText("Calcul refusé");
  await expect(failure).toContainText("Reprenez d’abord ces visées");
  await expect(failure.getByRole("listitem").filter({ hasText: "Lyre A" })).toContainText("P2");
  await expect(survey.locator("[data-survey-ghost]")).toHaveCount(0);
  await failure.getByRole("button", { name: "Refaire cette visée" }).first().click();
  await expect(survey.getByRole("combobox", { name: "Lyre à piloter" })).toBeFocused();
});
