import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { firstFreeAddress } from "../../web/src/patch-space.js";
import { pressYes } from "./dialogs.js";
import { openPage } from "./nav.js";

/**
 * Interface review of the Lieu, Import and Fichiers pages: an appareil never replaces another, the address proposed is a free
 * one, messages in view, real buttons for files, 44 px under a finger, one built-in confirmation, a reserved page said as such.
 * What a test changes in the shared server it puts back in a `finally`, after reading the state before the first change.
 */
const PIN_USERS: Record<string, string> = { "1234": "regisseur", "9999": "admin", "5678": "benevole", "1357": "lecture" };

async function login(page: Page, pin = "1234"): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(PIN_USERS[pin]!);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}
const go = (page: Page, name: string) => openPage(page, name, true);

async function api<T = unknown>(page: Page, name: string, args: unknown = {}): Promise<T> {
  return page.evaluate(
    async ([n, a]) => {
      const res = await fetch(`/api/plugins/light/commands/${n}`, { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify(a) });
      return ((await res.json()) as { result: unknown }).result;
    },
    [name, args] as const,
  ) as Promise<T>;
}
type Listed = { id: string; name: string; universe: number; address: number; channels?: number };
const fixtures = (page: Page) => api<Listed[]>(page, "venue.fixture.list");

/** The « Ajouter un appareil » column. */
const adding = (page: Page) => page.locator("section", { has: page.getByRole("heading", { name: "Ajouter un appareil" }) });
async function chooseMode(page: Page): Promise<void> {
  const form = adding(page);
  await form.getByRole("searchbox", { name: "Rechercher", exact: true }).fill("Mode Par");
  await form.getByRole("combobox", { name: "Définition" }).selectOption("Test|Mode Par");
  await form.getByRole("region", { name: "Mode", exact: true }).getByRole("button", { name: /^6 Channel/ }).click();
}

test("B1: patching an appareil named like an existing one never replaces it", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  expect(before.find((f) => f.id === "spot")?.name).toBe("Lyre");
  try {
    await chooseMode(page);
    await adding(page).getByRole("textbox", { name: "Nom de l’appareil" }).fill("Spot");
    await adding(page).getByRole("button", { name: "Patcher", exact: true }).click();
    await expect.poll(async () => (await fixtures(page)).length).toBe(before.length + 1);
    const after = await fixtures(page);
    expect(after.find((f) => f.id === "spot")?.name).toBe("Lyre");
    expect(after.find((f) => f.id === "spot-2")?.name).toBe("Spot");
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id });
  }
});

test("I1: the address proposed is the first free one, an overlap is said and asked again", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await chooseMode(page);
    const address = adding(page).getByRole("spinbutton", { name: "Adresse DMX" });
    const free = firstFreeAddress(before, 1, 6)!;
    expect(free).toBeGreaterThan(1);
    await expect(address).toHaveValue(String(free));
    await expect(adding(page).locator(".add-fixture-clash")).toHaveCount(0);
    await address.fill("1");
    await expect(adding(page).locator(".add-fixture-clash")).toContainText("Bar 0");
    await adding(page).getByRole("textbox", { name: "Nom de l’appareil" }).fill("Recouvre");
    const patch = adding(page).getByRole("button", { name: "Patcher", exact: true });
    await patch.click();
    const ask = page.getByRole("dialog", { name: /Cet appareil prendrait U1\.1–6/ });
    await expect(ask).toContainText("Bar 0");
    await ask.getByRole("button", { name: "Annuler" }).click();
    await expect(ask).toHaveCount(0);
    expect((await fixtures(page)).length).toBe(before.length);
    await patch.click();
    await pressYes(page.getByRole("dialog", { name: /Cet appareil prendrait/ }).getByRole("button", { name: "Patcher", exact: true }));
    await expect.poll(async () => (await fixtures(page)).length).toBe(before.length + 1);
    // patched, and said as a warning (never as a failure)
    await expect(page.locator(".page-message.warning")).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id });
  }
});

test("I2, M2, M12: a file that cannot be read is said in view on a phone, in words; an identical one is an information", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "fr-FR" });
  const page = await context.newPage();
  try {
    await login(page, "9999");
    await go(page, "Fichiers");
    await expect(page.getByRole("button", { name: "Restaurer", exact: true })).toHaveCount(0);
    const open = page.getByRole("button", { name: /Ouvrir un \.lightshow/ });
    await open.scrollIntoViewIfNeeded();
    const [bad] = await Promise.all([page.waitForEvent("filechooser"), open.click()]);
    await bad.setFiles({ name: "faux.lightshow", mimeType: "application/zip", buffer: Buffer.from("ceci n'est pas une archive") });
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("archive");
    await expect(alert).not.toContainText("invalid zip data");
    await expect(alert).toBeInViewport();
    await alert.getByRole("button", { name: "Fermer le message" }).click();
    await expect(alert).toHaveCount(0);

    const bytes = await page.evaluate(async () => {
      const res = await fetch("/api/plugins/light/archive?venue=1", { headers: { authorization: `Bearer ${sessionStorage.getItem("token")}` } });
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    });
    const [same] = await Promise.all([page.waitForEvent("filechooser"), open.click()]);
    await same.setFiles({ name: "show.lightshow", mimeType: "application/zip", buffer: Buffer.from(bytes) });
    const info = page.locator(".page-message.info");
    await expect(info).toContainText("identique");
    await expect(info).toBeInViewport();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("I3, M1, M14: the file buttons are real buttons reached by the keyboard, and a wrong workspace is said in French", async ({ page }) => {
  await login(page, "9999");
  await go(page, "Import");
  for (const name of [/Ajouter des \.qxf/, /Choisir un fichier \.qxw/]) {
    const button = page.getByRole("button", { name });
    await button.focus();
    await expect(button).toBeFocused();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button.press("Enter")]);
    if (String(name).includes("qxw")) await chooser.setFiles({ name: "faux.qxw", mimeType: "application/xml", buffer: Buffer.from("ceci n'est pas du xml") });
  }
  await expect(page.getByRole("alert")).toContainText("espace de travail QLC+");
  await go(page, "Fichiers");
  const archive = page.getByRole("button", { name: /Ouvrir un \.lightshow/ });
  await archive.focus();
  await expect(archive).toBeFocused();
  await page.getByRole("button", { name: "Importer une installation" }).click();
  const dialog = page.getByRole("dialog", { name: "Importer une installation" });
  const choose = dialog.getByRole("button", { name: /Choisir un fichier \.lightinstall/ });
  await choose.focus();
  await expect(choose).toBeFocused();
  await expect(dialog.locator("input[type=file]:visible")).toHaveCount(0);
});

/** The visible controls under `scope` that are smaller than 44 px (one pixel of tolerance), described. */
async function tooSmall(page: Page, scope: string): Promise<string[]> {
  return page.evaluate((root) => {
    const small: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(`${root} :is(button, select, input:not([type=hidden]), summary, nav.jump a)`)) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || getComputedStyle(el).visibility === "hidden" || el.closest("[hidden]") || el.closest(".sr-only")) continue;
      if (box.width < 43.9 || box.height < 43.9) small.push(`${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? el.getAttribute("type") ?? el.textContent?.trim().slice(0, 30) ?? ""} in ${el.parentElement?.className ?? ""} ${Math.round(box.width)}x${Math.round(box.height)}`);
    }
    return small;
  }, scope);
}

test("I4: Lieu, Fichiers and Import give a finger 44 px, on a tablet and a phone", async ({ browser }) => {
  for (const viewport of [{ width: 1024, height: 768 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, locale: "fr-FR" });
    const page = await context.newPage();
    try {
      await login(page, "9999");
      await go(page, "Lieu");
      await expect(page.locator("table.listing")).toBeVisible();
      expect(await tooSmall(page, ".venue > nav.jump"), `jump links ${viewport.width}`).toEqual([]);
      expect(await tooSmall(page, ".venue table.listing"), `patch ${viewport.width}`).toEqual([]);
      expect(await tooSmall(page, ".venue .editor"), `forms ${viewport.width}`).toEqual([]);
      expect(await tooSmall(page, ".venue .rules-panel"), `rules ${viewport.width}`).toEqual([]);
      await go(page, "Fichiers");
      await expect(page.locator(".files")).toBeVisible();
      expect(await tooSmall(page, ".files"), `files ${viewport.width}`).toEqual([]);
      await go(page, "Import");
      await expect(page.locator(".import")).toBeVisible();
      expect(await tooSmall(page, ".import"), `import ${viewport.width}`).toEqual([]);
    } finally {
      await context.close();
    }
  }
});

test("I5, M10, M15: a deleted appareil comes back from « Récemment supprimés », both asked in the built-in window", async ({ page }) => {
  let native = 0;
  page.on("dialog", (d) => void (native++, d.dismiss()));
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await api(page, "venue.fixture.put", { fixture: { id: "lampe-test", name: "Lampe test", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 300 } });
    const row = page.locator("table.listing tbody tr", { hasText: "Lampe test" });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Supprimer Lampe test" }).click();
    const ask = page.getByRole("dialog", { name: /Supprimer/ });
    await pressYes(ask.getByRole("button", { name: "Supprimer", exact: true }));
    await expect(row).toHaveCount(0);
    const gone = page.locator("details.recently-deleted", { has: page.locator("summary") }).first();
    await gone.locator("summary").click();
    await expect(gone).toContainText("Lampe test");
    await gone.locator("li", { hasText: "Lampe test" }).getByRole("button", { name: "Restaurer" }).click();
    await pressYes(page.getByRole("dialog").getByRole("button", { name: "Confirmer" }));
    await expect(row).toBeVisible();
    expect(native).toBe(0);
    // M10: the fields are named for a reader, not by their placeholder only
    await expect(page.getByRole("group", { name: "Nouveau canevas" }).getByRole("textbox", { name: "Nom du canevas" })).toBeVisible();
    await expect(adding(page).getByRole("textbox", { name: "Nom de l’appareil" })).toBeVisible();
    await expect(adding(page).getByRole("textbox", { name: "Rôle de l’appareil" })).toBeVisible();
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id });
  }
});

test("I6: in the canvas editor, « Retirer » keeps the keyboard in the squares, Ctrl+Z undoes it, Escape closes", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = (await api<{ id: string }[]>(page, "venue.canvas.list")).map((c) => c.id);
  try {
    const bars = (await fixtures(page)).filter((f) => f.id !== "spot").map((f) => f.id);
    await api(page, "venue.canvas.auto", { id: "essai-clavier", name: "Essai clavier", topology: "line", fixtures: bars });
    await page.reload();
    await go(page, "Lieu");
    await page.getByRole("button", { name: "Éditer Essai clavier" }).click();
    const editor = page.getByRole("dialog", { name: /Éditer le canevas/ });
    const cells = editor.locator("[data-cell]");
    await expect(cells.first()).toBeVisible();
    const count = await cells.count();
    expect(count).toBeGreaterThan(2);
    await cells.nth(1).click();
    await editor.getByRole("button", { name: "Retirer", exact: true }).click();
    await expect(cells).toHaveCount(count - 1);
    await expect(page.locator("[data-cell]:focus")).toHaveCount(1);
    await page.keyboard.press("Control+z");
    await expect(cells).toHaveCount(count);
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
  } finally {
    for (const c of await api<{ id: string }[]>(page, "venue.canvas.list")) if (!before.includes(c.id)) await api(page, "venue.canvas.delete", { id: c.id, force: true });
  }
});

test("I7: « Placer les projecteurs » brings the waiting appareils into view on a tall plan", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await go(page, "Lieu");
  const zones = (await api<{ id: string }[]>(page, "stage.zone.list")).map((z) => z.id);
  try {
    await api(page, "stage.zone.put", { zone: { id: "haute", name: "Haute", type: "stage", polygon: [[-2, 0], [2, 0], [2, 14], [-2, 14]], floorHeight: 0, protected: false, noAim: false } });
    const waiting = (await fixtures(page)).length > 0;
    expect(waiting).toBe(true);
    await page.locator("#venue-stage").scrollIntoViewIfNeeded();
    await page.getByRole("checkbox", { name: /Placer les projecteurs/ }).check();
    const unplaced = page.locator(".stage-plan [data-fixture]").first();
    await expect(unplaced).toBeInViewport();
  } finally {
    for (const z of await api<{ id: string }[]>(page, "stage.zone.list")) if (!zones.includes(z.id)) await api(page, "stage.zone.delete", { id: z.id, force: true });
  }
});

test("I8, M6: « Effacer les repères » is off at 0 marks and asks first; « + Zone » says what it lacks", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const add = page.getByRole("button", { name: /\+ Zone/ });
  await expect(add).toBeDisabled();
  await expect(page.locator("#zone-add-state")).toHaveText("Donnez un nom à la zone.");
  await expect(add).toHaveAccessibleDescription("Donnez un nom à la zone.");
  await page.getByRole("textbox", { name: "Nom de la zone" }).fill("Essai");
  await expect(page.locator("#zone-add-state")).toHaveText("Indiquez une largeur positive.");
  const spot = (await fixtures(page)).find((f) => f.id === "spot")!;
  try {
    await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 2, z: 5 }, mount: "hung" } });
    await page.reload();
    await go(page, "Lieu");
    await page.getByText("Calibrer les lyres").click();
    const box = page.locator(".calibration");
    const clear = box.getByRole("button", { name: "Effacer les repères" });
    await expect(clear).toBeDisabled();
    const pad = box.locator(".xy .pad");
    await pad.scrollIntoViewIfNeeded();
    const r = (await pad.boundingBox())!;
    await page.mouse.click(r.x + r.width * 0.3, r.y + r.height * 0.4);
    await box.getByLabel("x (m)").fill("1");
    await box.getByLabel("y (m)").fill("2");
    await box.getByRole("button", { name: /Enregistrer ce repère/ }).click();
    await expect(box.getByRole("button", { name: /Enregistrer ce repère/ })).toContainText("(1)");
    await expect(clear).toBeEnabled();
    await clear.click();
    const ask = page.getByRole("dialog", { name: /Effacer les 1 repères/ });
    await ask.getByRole("button", { name: "Annuler" }).click();
    await expect(clear).toBeEnabled();
    await clear.click();
    await pressYes(page.getByRole("dialog", { name: /Effacer les 1 repères/ }).getByRole("button", { name: "Effacer les repères" }));
    await expect(clear).toBeDisabled();
  } finally {
    await api(page, "calibration.clear", { fixture: "spot" });
    await api(page, "venue.fixture.put", { fixture: spot });
  }
});

test("M7, M8, M9: a phone keeps the shared sights inside, shows a rule as a card, and tells the state from the action", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "fr-FR" });
  const page = await context.newPage();
  try {
    await login(page, "9999");
    await go(page, "Lieu");
    const known = (await fixtures(page)).map((f) => f.id);
    try {
      await api(page, "venue.fixture.put", { fixture: { id: "lyre-bis", name: "Lyre bis", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 40 } });
      await page.locator("details.survey-box summary").click();
      const survey = page.locator(".survey");
      await expect(survey).toBeVisible();
      const box = (await survey.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(390 - 8);
      expect(await survey.evaluate((el) => [...el.querySelectorAll<HTMLElement>("*")].filter((c) => c.getBoundingClientRect().right > el.getBoundingClientRect().right + 0.5 && !c.closest(".sr-only")).map((c) => `${c.tagName}.${c.className} ${Math.round(c.getBoundingClientRect().right)}/${Math.round(el.getBoundingClientRect().right)}`).slice(0, 8))).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      for (const f of await fixtures(page)) if (!known.includes(f.id)) await api(page, "venue.fixture.delete", { id: f.id });
    }
    const cell = page.locator("table.rules td").first();
    await cell.scrollIntoViewIfNeeded();
    expect(await cell.evaluate((el) => getComputedStyle(el).display)).toBe("block");
    expect((await cell.boundingBox())!.width).toBeGreaterThan(250);
    // M9: a state badge, and a button that says what it does
    const row = page.locator("table.listing tbody tr").first();
    await expect(row.locator(".physical-mode-state")).toBeVisible();
    await expect(row.getByRole("button", { name: /^Vérifier le mode/ })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("M4, M11: the library names types in French, and the reset button reads on its panel", async ({ page }) => {
  await login(page, "9999");
  await go(page, "Bibliothèque");
  await expect(page.locator("table.library-table")).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/Moving Head|Color Changer|LED Bar/);
  await go(page, "Fichiers");
  const reset = page.getByRole("button", { name: "Réinitialiser le show", exact: true });
  const ratio = await reset.evaluate((el) => {
    const channel = (c: string) => { const v = Number(c) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lum = (rgb: string) => { const [red, green, blue] = rgb.match(/\d+(\.\d+)?/g)!.map(Number) as [number, number, number]; return 0.2126 * channel(String(red)) + 0.7152 * channel(String(green)) + 0.0722 * channel(String(blue)); };
    let bg = el as HTMLElement | null;
    while (bg && /rgba\(0, 0, 0, 0\)|transparent/.test(getComputedStyle(bg).backgroundColor)) bg = bg.parentElement;
    const [a, b] = [lum(getComputedStyle(el).color), lum(getComputedStyle(bg ?? document.body).backgroundColor)].sort((x, y) => y - x) as [number, number];
    return (a + 0.05) / (b + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
});

test("M16: a role without the right to Import or Fichiers is told the page is reserved, not sent back silently", async ({ browser }) => {
  for (const pin of ["1357", "5678"]) {
    const context = await browser.newContext({ locale: "fr-FR" });
    const page = await context.newPage();
    try {
      await login(page, pin);
      for (const hash of ["import", "files"]) {
        await page.goto(`/#${hash}`);
        await page.reload();
        await expect(page.locator("header.top")).toBeVisible();
        const reserved = page.getByRole("status").filter({ hasText: "Page réservée" });
        await expect(reserved).toBeVisible();
        await reserved.getByRole("button", { name: /^Aller à/ }).click();
        await expect(page.locator("nav.pages button.active")).toBeVisible();
      }
    } finally {
      await context.close();
    }
  }
});

test("M6: « Commencer les visées » says what it lacks, with a second head added by the test and removed after", async ({ page }) => {
  await login(page, "9999");
  await go(page, "Lieu");
  const known = (await fixtures(page)).map((f) => f.id);
  try {
    await api(page, "venue.fixture.put", { fixture: { id: "lyre-visee", name: "Lyre visée", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 60 } });
    await page.locator("details.survey-box summary").click();
    const start = page.getByRole("button", { name: "Commencer les visées" });
    await expect(start).toBeDisabled();
    await expect(page.locator("#survey-start-state")).toHaveText("Cochez au moins deux lyres pour commencer.");
    await expect(start).toHaveAccessibleDescription("Cochez au moins deux lyres pour commencer.");
    await page.locator(".survey-choices").first().getByRole("checkbox").nth(0).check();
    await page.locator(".survey-choices").first().getByRole("checkbox").nth(1).check();
    await expect(page.locator("#survey-start-state")).not.toHaveText("Cochez au moins deux lyres pour commencer.");
    // nothing lacks any more: the button works and the line is empty
    await expect(start).toBeEnabled();
    await expect(page.locator("#survey-start-state")).toBeEmpty();
  } finally {
    for (const f of await fixtures(page)) if (!known.includes(f.id)) await api(page, "venue.fixture.delete", { id: f.id });
  }
  expect((await fixtures(page)).map((f) => f.id).sort()).toEqual([...known].sort());
});

/** The write controls a view-only account must not find on Lieu and Bibliothèque. */
for (const [pin, role] of [["1357", "lecture"], ["5678", "bénévole"]] as const) {
  test(`read only (${role}): Lieu and Bibliothèque open, nothing can be changed, Import and Fichiers are reserved`, async ({ page }) => {
    await login(page, pin);
    const nav = page.locator("nav.pages");
    await expect(nav.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);
    await expect(nav.getByRole("button", { name: "Fichiers", exact: true })).toHaveCount(0);
    await go(page, "Lieu");
    await expect(page.locator("table.listing")).toBeVisible();
    await expect(page.getByText("Lecture seule : vous pouvez consulter cette page, pas la modifier.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Ajouter un appareil" })).toHaveCount(0);
    // consulting a definition is the only action left to a read-only account (decision of 2026-12-01)
    await expect(page.locator("table.listing button:not(.fixture-definition-action)")).toHaveCount(0);
    await expect(page.locator("table.listing").getByRole("button", { name: /^Consulter la définition de / }).first()).toBeVisible();
    await expect(page.locator("table.listing input:not([disabled])")).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Nouveau canevas" })).toHaveCount(0);
    await expect(page.locator("#zone-add-state, details.calibration-box, #venue-rules, #venue-targets")).toHaveCount(0);
    await go(page, "Bibliothèque");
    await expect(page.locator("table.library-table")).toBeVisible();
    await expect(page.getByRole("button", { name: "Nouvelle définition" })).toHaveCount(0);
    await expect(page.locator("button.row-actions")).toHaveCount(0);
    await expect(page.locator(".library-page").getByRole("button", { name: /Restaurer|Faire suivre|Retirer l’alias|Garder celle-ci|Vider la corbeille/ })).toHaveCount(0);
    for (const hash of ["import", "files"]) {
      await page.goto(`/#${hash}`);
      await page.reload();
      await expect(page.getByRole("status").filter({ hasText: "Page réservée" })).toBeVisible();
    }
  });
}

const bar = (id: string, name: string, address: number) => ({ id, name, manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 2, address });
const deleteRow = async (page: Page, name: string) => {
  await page.locator("table.listing tbody tr", { hasText: name }).getByRole("button", { name: `Supprimer ${name}` }).click();
  await pressYes(page.getByRole("dialog", { name: /Supprimer/ }).getByRole("button", { name: "Supprimer", exact: true }));
};

test("review: « Récemment supprimés » is read again at each opening, and says what a restore warns of", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await api(page, "venue.fixture.put", { fixture: bar("rel-a", "Relue A", 300) });
    await expect(page.locator("table.listing tbody tr", { hasText: "Relue A" })).toBeVisible();
    const gone = page.locator("details.recently-deleted").first();
    await gone.locator("summary").click(); // opened once, then closed: a list read now would be stale
    await expect(gone.getByRole("button", { name: "Restaurer" }).first()).toBeVisible().catch(() => undefined);
    await gone.locator("summary").click();
    await deleteRow(page, "Relue A");
    await expect(page.locator("table.listing tbody tr", { hasText: "Relue A" })).toHaveCount(0);
    await gone.locator("summary").click();
    await expect(gone).toContainText("Relue A");
    // an appareil took its channels meanwhile: the restore says so
    await api(page, "venue.fixture.put", { fixture: bar("rel-b", "Relue B", 305), create: true });
    await gone.locator("li", { hasText: "Relue A" }).getByRole("button", { name: "Restaurer" }).click();
    await pressYes(page.getByRole("dialog").getByRole("button", { name: "Confirmer" }));
    await expect(gone.locator(".warn[role=status]")).toBeVisible();
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id, force: true });
  }
});

test("review: a double click asks once, « Supprimer » is reached by Tab, a click beside keeps the menu, the focus lands on the list title", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await api(page, "venue.fixture.put", { fixture: bar("dbl", "Double", 320) });
    const row = page.locator("table.listing tbody tr", { hasText: "Double" });
    await row.getByRole("button", { name: "Supprimer Double" }).dblclick();
    const ask = page.locator(".ask-confirm");
    await expect(ask).toHaveCount(1);
    await expect(ask.getByRole("button", { name: "Annuler" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(ask.getByRole("button", { name: "Supprimer", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(ask).toHaveCount(0);
    // asked from the menu: a click on the backdrop answers no, like Annuler, and the menu stays
    await row.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await menu.getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(ask).toHaveCount(1);
    await page.waitForTimeout(800); // the backdrop ignores a press right after the question opens
    await page.mouse.click(4, 4);
    await expect(ask).toHaveCount(0);
    await expect(menu).toHaveCount(1);
    await page.keyboard.press("Escape");
    await deleteRow(page, "Double");
    await expect(row).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /^Patch/ })).toBeFocused();
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id, force: true });
  }
});

test("review: after a patch the next free address is proposed, and an id of « Récemment supprimés » is not taken again", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await api(page, "venue.fixture.put", { fixture: { ...bar("temoin", "Témoin", 330), universe: 1 } });
    await api(page, "venue.fixture.delete", { id: "temoin" });
    await chooseMode(page);
    const address = adding(page).getByRole("spinbutton", { name: "Adresse DMX" });
    await address.fill("1");
    await adding(page).getByRole("textbox", { name: "Nom de l’appareil" }).fill("Temoin");
    await adding(page).getByRole("button", { name: "Patcher", exact: true }).click();
    await pressYes(page.getByRole("dialog", { name: /Cet appareil prendrait/ }).getByRole("button", { name: "Patcher", exact: true }));
    await expect.poll(async () => (await fixtures(page)).some((f) => f.id === "temoin-2")).toBe(true);
    expect((await fixtures(page)).some((f) => f.id === "temoin")).toBe(false);
    const now = await fixtures(page);
    await expect(address).toHaveValue(String(firstFreeAddress(now, 1, 6)!));
    await expect(adding(page).locator(".add-fixture-clash")).toHaveCount(0);
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id, force: true });
  }
});

test("review: the message banner never covers the end of Fichiers", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 600 });
  await login(page, "9999");
  await go(page, "Fichiers");
  await page.getByRole("button", { name: "Enregistrer une sauvegarde" }).click();
  await expect(page.locator(".page-message.info")).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.locator(".files").evaluate((el) => (el.closest("main") ?? el).scrollTo?.(0, 1e6));
  const banner = (await page.locator(".page-message").boundingBox())!;
  const last = (await page.locator(".files button:visible").last().boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(banner.y + 1);
});

test("review: a plan opened read only offers no aiming, placing or menu", async ({ browser }) => {
  for (const [pin, expectAim] of [["1357", false], ["5678", false], ["1234", true]] as const) {
    const context = await browser.newContext({ locale: "fr-FR", viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    try {
      await login(page, pin);
      await go(page, "Lieu");
      await page.locator("#venue-stage").scrollIntoViewIfNeeded();
      await expect(page.getByRole("checkbox", { name: /Viser/ })).toHaveCount(expectAim ? 1 : 0);
      if (pin === "1234") continue;
      await expect(page.getByRole("checkbox", { name: /Placer les projecteurs|Orienter|Déplacer les zones/ })).toHaveCount(0);
      await expect(page.getByText(/Clic droit sur une zone/)).toHaveCount(0);
      await page.locator(".stage-plan [data-fixture]").first().click({ button: "right", force: true });
      await expect(page.getByRole("dialog")).toHaveCount(0);
    } finally {
      await context.close();
    }
  }
});

test("review: a question asked from the definition editor owns the keyboard (Tab stays in it, Escape closes it alone)", async ({ page }) => {
  await login(page, "9999");
  await go(page, "Bibliothèque");
  await page.getByRole("button", { name: "Nouvelle définition", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
  await editor.getByRole("textbox", { name: "Fabricant", exact: true }).fill("Brouillon");
  await editor.getByRole("button", { name: "Fermer" }).click();
  const ask = page.locator(".ask-confirm");
  await expect(ask).toHaveCount(1);
  await expect(ask.getByRole("button", { name: "Annuler" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Confirmer" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Annuler" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "Fermer" }).click();
  await pressYes(page.locator(".ask-confirm").getByRole("button", { name: "Confirmer" }));
  await expect(editor).toHaveCount(0);
});

test("review: icon buttons of the canvas editor and the custom colour of an appareil's menu are 44 px under a finger", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true, locale: "fr-FR" });
  const page = await context.newPage();
  try {
    await login(page, "9999");
    await go(page, "Lieu");
    const before = (await api<{ id: string }[]>(page, "venue.canvas.list")).map((c) => c.id);
    try {
      const bars = (await fixtures(page)).filter((f) => f.id !== "spot").map((f) => f.id);
      await api(page, "venue.canvas.auto", { id: "essai-doigt", name: "Essai doigt", topology: "line", fixtures: bars });
      await page.reload();
      await go(page, "Lieu");
      await page.getByRole("button", { name: "Éditer Essai doigt" }).click();
      const editor = page.getByRole("dialog", { name: /Éditer le canevas/ });
      await expect(editor.locator("[data-cell]").first()).toBeVisible();
      await editor.locator("[data-cell]").nth(1).click();
      for (const label of ["Annuler", "Rétablir", "Déplacer d", "Déplacer d"]) {
        const buttons = editor.getByRole("button", { name: new RegExp(`^${label}`) });
        for (let i = 0; i < (await buttons.count()); i++) {
          const size = (await buttons.nth(i).boundingBox())!;
          expect(Math.round(size.width), label).toBeGreaterThanOrEqual(44);
          expect(Math.round(size.height), label).toBeGreaterThanOrEqual(44);
        }
      }
      await page.keyboard.press("Escape"); // clears the selection
      await page.keyboard.press("Escape"); // closes
      await expect(editor).toHaveCount(0);
    } finally {
      for (const c of await api<{ id: string }[]>(page, "venue.canvas.list")) if (!before.includes(c.id)) await api(page, "venue.canvas.delete", { id: c.id, force: true });
    }
    await page.locator("table.listing tbody tr").first().focus();
    await page.keyboard.press("Shift+F10");
    const colour = page.getByRole("dialog", { name: "Réglages de l'appareil" }).locator("input[type=color]");
    const box = (await colour.boundingBox())!;
    expect(Math.round(box.width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(box.height)).toBeGreaterThanOrEqual(44);
  } finally {
    await context.close();
  }
});

test("review: a question that cannot be shown does not turn later questions into « non »", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await api(page, "venue.fixture.put", { fixture: bar("echec", "Échec", 340) });
    const row = page.locator("table.listing tbody tr", { hasText: "Échec" });
    await expect(row).toBeVisible();
    // the first window fails to be built
    await page.evaluate(() => {
      const original = document.body.appendChild.bind(document.body);
      document.body.appendChild = ((node: Node) => { void node; document.body.appendChild = original; throw new Error("no window"); }) as typeof document.body.appendChild;
    });
    await row.getByRole("button", { name: "Supprimer Échec" }).click();
    await expect(page.locator(".ask-confirm")).toHaveCount(0);
    await row.getByRole("button", { name: "Supprimer Échec" }).click();
    await expect(page.locator(".ask-confirm")).toHaveCount(1);
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id, force: true });
  }
});

test("review: an error while a question is drawn answers no and frees the way for the next one", async ({ page }) => {
  await login(page);
  await go(page, "Lieu");
  const before = await fixtures(page);
  try {
    await api(page, "venue.fixture.put", { fixture: bar("rendu", "Rendu", 350) });
    const row = page.locator("table.listing tbody tr", { hasText: "Rendu" });
    await expect(row).toBeVisible();
    // the window's own set-up fails once, after it was built
    await page.evaluate(() => {
      Object.defineProperty(document.body.style, "overflow", {
        configurable: true,
        get: () => "",
        set: () => { delete (document.body.style as unknown as Record<string, unknown>).overflow; throw new Error("draw failed"); },
      });
    });
    await row.getByRole("button", { name: "Supprimer Rendu" }).click();
    await expect(page.locator(".ask-confirm")).toHaveCount(0);
    expect((await fixtures(page)).some((f) => f.id === "rendu")).toBe(true); // answered no: nothing deleted
    await row.getByRole("button", { name: "Supprimer Rendu" }).click();
    await expect(page.locator(".ask-confirm")).toHaveCount(1);
  } finally {
    for (const f of await fixtures(page)) if (!before.some((b) => b.id === f.id)) await api(page, "venue.fixture.delete", { id: f.id, force: true });
  }
});
