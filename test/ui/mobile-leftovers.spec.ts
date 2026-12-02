import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { afterResize, loginWithPin as login, openPage } from "./nav.js";

/**
 * What a phone leaves behind in the navigation and the sign-in screen: the back button and a typed address,
 * the sign-in boxes' width, the keyboard that opens by itself, the fields that make iOS zoom.
 */
const current = (page: Page) => page.locator("nav.pages button[aria-current=page]");
const hash = (page: Page) => page.evaluate(() => location.hash);

test("the back button and a typed address open the page the address names", async ({ page }) => {
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await openPage(page, "Show", true);
  await expect(current(page)).toHaveText(/Show/);
  await expect(page.locator("main")).toContainText("Instantanés");
  await page.goBack();
  await expect(current(page)).toHaveText(/Chants/);
  await expect(page.locator("main")).not.toContainText("Instantanés");
  expect(await hash(page)).toBe("#songs");
  // an address typed by hand
  await page.evaluate(() => (location.hash = "#settings"));
  await expect(current(page)).toHaveText(/Réglages/);
  await expect(page.locator("main")).toContainText("Sortie DMX");
});

test("an address that names no page is put right, and the page is not stuck after it", async ({ page }) => {
  await login(page);
  await openPage(page, "Réglages");
  await expect(page.locator("main")).toContainText("Sortie DMX");
  await page.evaluate(() => (location.hash = "#nowhere"));
  // the address comes back to the page that stays: that is the marker, not a pause
  await expect.poll(() => hash(page)).toBe("#settings");
  await expect(current(page)).toHaveText(/Réglages/);
  await page.evaluate(() => (location.hash = "#songs"));
  await expect(current(page)).toHaveText(/Chants/);
});

test("a page the role may not open is shown reserved, as at a reload", async ({ page }) => {
  await login(page, "5678");
  await page.evaluate(() => (location.hash = "#show"));
  const reserved = page.locator("section.reserved-page");
  await expect(reserved).toBeVisible();
  const said = await reserved.innerText();
  expect(await hash(page)).toBe("#show");
  await page.reload();
  await expect(reserved).toBeVisible();
  expect(await reserved.innerText()).toBe(said);
});

test("the first page opens in place: back from the second is the first, one more leaves the app", async ({ page }) => {
  await page.goto("about:blank");
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Live/);
  // no stray entry for the empty address: the next back goes to what was before the app
  await page.goBack();
  await expect.poll(() => page.url()).toBe("about:blank");
});

test.describe("back with a window open", () => {
  const drawer = (page: Page) => page.getByRole("dialog", { name: "Navigation" });

  test("closes the drawer and leaves the page where it is", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1000 });
    await login(page);
    await openPage(page, "Chants");
    await expect(current(page)).toHaveText(/Chants/);
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
    await expect(drawer(page)).toBeVisible();
    await page.goBack();
    await expect(drawer(page)).toBeHidden();
    await expect(current(page)).toHaveText(/Chants/);
    expect(await hash(page)).toBe("#songs");
  });

  test("asks before a look draft is lost: « Continuer l’édition » keeps it, nothing is lost behind the page", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page);
    await openPage(page, "Chants");
    await openPage(page, "Show", true);
    await page.getByRole("button", { name: "+ Nouveau look" }).click();
    const editor = page.getByRole("dialog", { name: "Nouveau look" });
    await expect(editor).toBeVisible();
    const name = editor.getByRole("textbox").first();
    await name.fill("Brouillon de retour");
    await page.goBack();
    // the window answers first: it asks, stays with what was typed, and the address names the page that stays
    const discard = page.getByRole("dialog", { name: "Abandonner les modifications de ce look ?" });
    await expect(discard).toBeVisible();
    await discard.getByRole("button", { name: "Continuer l’édition" }).click();
    await expect(discard).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(name).toHaveValue("Brouillon de retour");
    await expect(current(page)).toHaveText(/Show/);
    expect(await hash(page)).toBe("#show");
  });

  test("asks before a definition draft is lost", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, "9999");
    await openPage(page, "Chants");
    await openPage(page, "Bibliothèque", true);
    await page.getByRole("button", { name: "Nouvelle définition" }).click();
    const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
    await expect(editor).toBeVisible();
    await editor.getByRole("textbox", { name: "Fabricant" }).fill("Brouillon de retour");
    await page.goBack();
    await expect(page.getByRole("dialog", { name: /abandonner les modifications/ })).toBeVisible();
    await expect(editor).toBeVisible();
    expect(await hash(page)).toBe("#library");
  });

  test("a second back answers « no » to the question: the confirmation closes, the editor stays", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, "9999");
    await openPage(page, "Chants");
    await openPage(page, "Bibliothèque", true);
    await page.getByRole("button", { name: "Nouvelle définition" }).click();
    const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
    await editor.getByRole("textbox", { name: "Fabricant" }).fill("Brouillon de retour");
    const question = page.getByRole("dialog", { name: /abandonner les modifications/ });
    await page.goBack();
    await expect(question).toBeVisible();
    await page.goBack();
    await expect(question).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("textbox", { name: "Fabricant" })).toHaveValue("Brouillon de retour");
    await expect(current(page)).toHaveText(/Bibliothèque/);
    expect(await hash(page)).toBe("#library");
  });

  test("forward with a window open closes it too, and the page stays", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1000 });
    await login(page);
    await openPage(page, "Chants");
    await openPage(page, "Show", true);
    await page.goBack();
    await expect(current(page)).toHaveText(/Chants/);
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
    await expect(drawer(page)).toBeVisible();
    await page.goForward();
    await expect(drawer(page)).toBeHidden();
    await expect(current(page)).toHaveText(/Chants/);
    expect(await hash(page)).toBe("#songs");
  });
});

test("a sign-in link pasted into a tab that is open signs in as its user", async ({ page }) => {
  await login(page, "9999");
  await expect(page.locator(".role")).toHaveText("Administrateur du lieu");
  // the page must not touch the address while api.ts reloads to read the link: its writes are logged where a reload keeps them
  await page.evaluate(() => {
    const log = (url: string | URL | null | undefined) => sessionStorage.setItem("address-writes", `${sessionStorage.getItem("address-writes") ?? ""}${String(url)}|`);
    const replace = history.replaceState.bind(history);
    const push = history.pushState.bind(history);
    history.replaceState = (state, title, url) => {
      log(url);
      replace(state, title, url);
    };
    history.pushState = (state, title, url) => {
      log(url);
      push(state, title, url);
    };
    location.hash = "#user=benevole&pin=5678";
  });
  await expect(page.locator(".role")).toHaveText("Bénévole");
  expect(await page.evaluate(() => sessionStorage.getItem("address-writes"))).toBeNull();
});

test("Settings fits a 375 px phone, the new-user row included", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await login(page, "9999");
  await openPage(page, "Réglages", true);
  await expect(page.locator(".new-user")).toBeVisible();
  const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(m.scroll).toBeLessThanOrEqual(m.client);
});

const focused = (page: Page) => page.evaluate(() => document.activeElement?.tagName ?? "");

test("with a mouse, the token field has the focus at load", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("form.token-login input")).toBeFocused();
});

test.describe("touch screen", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("no field has the focus at load, so the keyboard stays closed", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("form.token-login")).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await afterResize(page); // two frames: an autofocus would have happened
    expect(await focused(page)).toBe("BODY");
  });
});

/** The text fields of the page that are on screen: a checkbox, a slider or a button has no text for iOS to zoom on. */
async function smallFields(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const textual = (el: Element) => !(el instanceof HTMLInputElement) || !["checkbox", "radio", "range", "color", "file", "button", "submit", "reset", "image", "hidden"].includes(el.type);
    return [...document.querySelectorAll("input, select, textarea")]
      .filter((el) => textual(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden")
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => `${el.tagName.toLowerCase()}${el instanceof HTMLInputElement ? `[${el.type}]` : ""}.${el.className} ${getComputedStyle(el).fontSize}`);
  });
}

test.describe("touch tablet, 820 x 1180", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 820, height: 1180 } });
  // every page of the admin role, with an element of its own to wait for (the pages load on demand)
  const ownHeading = "main h1, main h2, main h3";
  const PAGES: [string, string][] = [
    ["Live", ".dashboards"], ["Chants", ownHeading], ["Show", ownHeading], ["Lieu", ownHeading], ["Bibliothèque", ownHeading],
    ["Console DMX", ownHeading], ["MIDI", ownHeading], ["OSC", ".osc"], ["Connexion IA", ownHeading], ["Import", ownHeading],
    ["Fichiers", ownHeading], ["Notes", ".notes"], ["Réglages", ownHeading], ["Mon compte", ownHeading],
  ];
  for (const [name, marker] of PAGES) {
    test(`${name}: no field on screen is under 16 px, so iOS does not zoom on focus`, async ({ page }) => {
      await login(page, "9999");
      await openPage(page, name, true);
      await expect(page.locator(`main ${marker.replace(/^main /, "")}`).first()).toBeVisible();
      expect(await smallFields(page)).toEqual([]);
    });
  }

  test("MIDI: the form of a mapping", async ({ page }) => {
    await login(page, "9999");
    await openPage(page, "MIDI", true);
    await page.getByRole("button", { name: "Nouveau mapping" }).click();
    await expect(page.getByLabel("Source").first()).toBeVisible();
    expect(await smallFields(page)).toEqual([]);
  });

  test("the definition editor: its notes", async ({ page }) => {
    await login(page, "9999");
    await openPage(page, "Bibliothèque", true);
    await page.getByRole("button", { name: "Nouvelle définition" }).click();
    await expect(page.locator(".qxf-notes textarea")).toBeVisible();
    expect(await smallFields(page)).toEqual([]);
    expect(await page.locator(".qxf-notes textarea").evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  });

  test("a rule of its own for a field (a range select, an origin chip) does not keep it under 16 px", async ({ page }) => {
    await login(page, "9999");
    // those two sit in lists that need a rich show to appear: the cascade is what is tested, on the real classes
    const sizes = await page.evaluate(() => {
      const put = (html: string): HTMLElement => {
        const host = document.createElement("div");
        host.innerHTML = html;
        document.body.append(host);
        return host.querySelector("select")!;
      };
      const range = put('<div class="raw-steps"><table><tbody><tr><td><select class="range"><option>x</option></select></td></tr></tbody></table></div>');
      const chip = put('<div class="intention-origins"><ul><li class="chip"><select><option>x</option></select></li></ul></div>');
      return [range, chip].map((el) => parseFloat(getComputedStyle(el).fontSize));
    });
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(16);
  });

  test("Settings: the placeholder of the new user's PIN is not cut off at 16 px", async ({ page }) => {
    await login(page, "9999");
    await openPage(page, "Réglages", true);
    const pin = page.locator(".new-user input[type=password]");
    await expect(pin).toBeVisible();
    const room = await pin.evaluate((el) => {
      const input = el as HTMLInputElement;
      const style = getComputedStyle(input);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const inner = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return inner - context.measureText(input.placeholder).width;
    });
    expect(room).toBeGreaterThanOrEqual(0);
  });

  test("the look editor: the raw steps", async ({ page }) => {
    const canvas = { id: "mobile-leftovers-canvas", name: "Spot de test", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] };
    const look = {
      id: "mobile-leftovers-look", name: "Pas bruts du retour", canvas: canvas.id, technique: { kind: "pas", steps: [["#ff0000"], ["#00ff00"]] },
      timing: { order: "loop" }, channels: { targets: [{ fixture: "spot", offset: 4 }], steps: [[16], [32]] },
    };
    await command(page.request, "venue.canvas.put", { canvas });
    await command(page.request, "look.put", { look });
    try {
      await login(page, "9999");
      await openPage(page, "Show", true);
      await page.getByRole("button", { name: `Modifier ${look.name}` }).click();
      const editor = page.getByRole("dialog", { name: look.name });
      await expect(editor.locator(".raw-steps").first()).toBeVisible();
      expect(await smallFields(page)).toEqual([]);
    } finally {
      await command(page.request, "look.delete", { id: look.id });
      await command(page.request, "venue.canvas.delete", { id: canvas.id });
    }
  });
});

test("the sign-in screen fits a 375 px phone: no sideways scroll, forms inside their box", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/");
  await expect(page.locator("form.token-login")).toBeVisible();
  const m = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
    box: document.querySelector(".login")!.getBoundingClientRect().width,
    forms: [...document.querySelectorAll(".login form")].map((f) => f.getBoundingClientRect().width),
  }));
  expect(m.scroll).toBeLessThanOrEqual(m.client);
  for (const w of m.forms) expect(w).toBeLessThanOrEqual(m.box + 0.5);
});
