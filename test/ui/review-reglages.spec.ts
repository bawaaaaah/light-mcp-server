import type { Locator, Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { onceDialog } from "./dialogs.js";
import { openPage } from "./nav.js";

test.beforeEach(async ({ page }) => {
  await page.goto("/#token=ui-test-token");
  await expect(page.locator("header.top")).toBeVisible();
});

test("login: a refused token shows an error and clears the field", async ({ page }) => {
  await page.getByRole("button", { name: "Quitter" }).click();
  const form = page.locator("form.token-login");
  const field = form.locator("input");
  await field.fill("invalid-ui-test-token");
  await form.getByRole("button").click();

  await expect(page.getByText("Jeton incorrect", { exact: true })).toBeVisible();
  await expect(field).toHaveValue("");
});

test("login: an expired session returns to sign-in without a PIN error on reload", async ({ page }) => {
  await page.route("**/api/auth/me", (route) => route.fulfill({ status: 401, json: { error: "Unauthorized" } }));
  const refusal = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/auth/me" && response.status() === 401,
  );
  await page.reload();
  const refusedResponse = await refusal;
  expect(refusedResponse.request().headers().authorization).toBe("Bearer ui-test-token");

  await expect(page.locator("form.token-login")).toBeVisible();
  await expect(page.getByText("PIN incorrect", { exact: true })).toHaveCount(0);
});

test("mapping editor keeps keyboard focus and restores its opener", async ({ page }) => {
  await openPage(page, "MIDI");
  const opener = page.getByRole("button", { name: "+ Nouveau mapping" });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Nouveau mapping" });
  await expect(dialog.getByLabel("Source")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(opener).toBeFocused();
});

test("invalid Art-Net address is rejected before confirmation", async ({ page }) => {
  await openPage(page, "Réglages");
  const row = page.locator(".routes .route", { hasText: "Univers 1" });
  const address = row.getByRole("spinbutton", { name: "Univers 1 · Art-Net" });
  await address.fill("32768");
  await expect(address).toHaveAttribute("aria-invalid", "true");
  await expect(row.getByText(/Saisir une adresse Art-Net entre 0 et 32\D767/)).toBeVisible();
  await expect(address).toHaveAccessibleDescription(/entre 0 et 32\D767/);
  await expect(row.getByRole("button", { name: "Enregistrer" })).toBeDisabled();
});

test("OSC copy states its scope and reports success", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openPage(page, "OSC");
  await page.getByRole("searchbox").fill("/look");
  await page.getByRole("button", { name: "Copier toutes les adresses" }).click();
  await expect(page.locator(".osc").getByRole("status")).toHaveText("✔ Table copiée");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("/look");
  // the whole table, not what the filter shows
  expect(text).toContain("/light/blackout");
});

test("OSC copy: an earlier copy's timer does not clear the table's mark", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.clock.install(); // the marks last 1.2 s: time is ours
  await openPage(page, "OSC");
  const status = page.locator(".osc").getByRole("status");
  const first = page.locator(".osc td button").first();
  await first.click(); // an address: its mark goes at 1.2 s
  await expect(first).toHaveText("✔"); // the first copy worked: there is a timer to outlive
  await page.clock.runFor(700);
  await page.getByRole("button", { name: "Copier toutes les adresses" }).click(); // its mark goes at 1.9 s
  await expect(status).toHaveText("✔ Table copiée");
  await expect(first).toHaveText("⧉"); // the address mark was replaced by the table's
  await page.clock.runFor(600); // 1.3 s: past the first timer, before the second
  await expect(status).toHaveText("✔ Table copiée");
  await page.clock.runFor(700); // 2.0 s: past the second
  await expect(status).toHaveText("");
});

async function adminLogin(page: Page): Promise<void> {
  await page.goto("/");
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await page.locator("form.pin-login select").selectOption("admin");
  await page.getByPlaceholder(/PIN/).fill("9999");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

async function api(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  return page.evaluate(
    async ([n, a]) => {
      const res = await fetch(`/api/plugins/light/commands/${n}`, { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify(a) });
      return ((await res.json()) as { result: unknown }).result;
    },
    [name, args] as const,
  );
}

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

test("console: the diagnostic releases the forced channel, and its number is a 44 px target on touch", async ({ browser }) => {
  const context = await browser.newContext({ ...phone, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await openPage(page, "Console DMX");
    const bar0 = page.getByRole("region", { name: "Bar 0" });
    const ch10 = bar0.locator(".ch").nth(9);
    const ch11 = bar0.locator(".ch").nth(10);
    await ch10.locator("input").fill("255");
    await ch11.locator("input").fill("100");
    await expect(ch10).toHaveClass(/parked/);
    await expect(ch11).toHaveClass(/parked/);
    const number = ch10.getByRole("button", { name: "Pourquoi ce canal 10" });
    const box = (await number.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await number.click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 10" });
    const release = why.getByRole("button", { name: "Relâcher ce canal" });
    expect((await release.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await release.click();
    await expect(why.getByRole("button", { name: "Fermer" })).toBeFocused();
    await expect(ch10).not.toHaveClass(/parked/);
    // only that channel let go: the other stays forced
    await expect(ch11).toHaveClass(/parked/);
    // on a phone the header shows « 🔧 1 » and says the rest by the badge's name
    await expect(page.locator("header.top").getByRole("button", { name: "1 canal(aux) forcé(s)" })).toBeVisible({ timeout: 5000 });
    // the value under the fader reads on what is behind it, at any level (WCAG AA: 4.5)
    await ch10.locator("input").fill("255");
    const ratio = await ch10.locator(".val").evaluate((el) => {
      const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
      const lum = ([r, g, b]: number[]) => [r, g, b].map((v) => { const x = v! / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
      let back: string | null = null;
      for (let node: Element | null = el; node && !back; node = node.parentElement) {
        const c = getComputedStyle(node).backgroundColor;
        if (rgb(c).length === 3 || (rgb(c).length === 4 && rgb(c)[3]! > 0.99)) back = c;
      }
      const front = lum(rgb(getComputedStyle(el).color));
      const behind = lum(rgb(back ?? "rgb(0,0,0)"));
      return (Math.max(front, behind) + 0.05) / (Math.min(front, behind) + 0.05);
    });
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  } finally {
    await api(page, "dmx.release", { universe: 1 });
    await context.close();
  }
});

test("midi: deleting a mapping asks first and keeps it when declined", async ({ browser }) => {
  const context = await browser.newContext({ ...phone, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await api(page, "midi.mapping.put", { mapping: { id: "del-ask", label: "Suppression test", input: { type: "note", channel: 9, number: 70 }, on: { command: "look.go", args: { id: "hole" } } } });
    await openPage(page, "MIDI");
    const edit = page.getByRole("button", { name: /Suppression test/ }).first();
    await edit.click();
    const dialog = page.getByRole("dialog", { name: /^Modifier/ }); // the editor, not the question over it
    const questions: string[] = [];
    onceDialog(page, (d) => { questions.push(d.message()); return d.dismiss(); });
    await dialog.getByRole("button", { name: "Supprimer" }).click();
    await expect.poll(() => questions.length).toBe(1);
    expect(questions[0]).toBe("Supprimer « Suppression test » ?");
    await expect(page.locator(".ask-confirm")).toHaveCount(0); // heard is not yet answered: the next watcher waits for a new one
    expect(((await api(page, "midi.mapping.list")) as { id: string }[]).some((m) => m.id === "del-ask")).toBe(true);
    onceDialog(page, (d) => d.accept());
    await dialog.getByRole("button", { name: "Supprimer" }).click();
    await expect.poll(async () => ((await api(page, "midi.mapping.list")) as { id: string }[]).some((m) => m.id === "del-ask")).toBe(false);
  } finally {
    await api(page, "midi.mapping.delete", { id: "del-ask" });
    await context.close();
  }
});

test("touch: MIDI actions are 44 px high", async ({ browser }) => {
  const context = await browser.newContext({ ...phone, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await openPage(page, "MIDI");
    const create = page.getByRole("button", { name: "+ Nouveau mapping" });
    expect((await create.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await create.click();
    const dialog = page.getByRole("dialog", { name: "Nouveau mapping" });
    for (const name of ["Enregistrer", "Fermer"]) expect((await dialog.getByRole("button", { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  } finally {
    await context.close();
  }
});

test("phone: OSC, users, roles and the connection command never widen the page", async ({ browser }) => {
  const context = await browser.newContext({ ...phone, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    await openPage(page, "OSC");
    expect(await page.locator(".osc td").first().evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe("0px");
    // an address, its description and its copy button are all inside the screen, with no inner scroll
    const row = page.locator(".osc tbody tr").first();
    await expect(row).toBeVisible();
    for (const cell of await row.locator("td").all()) expect((await cell.boundingBox())!.x + (await cell.boundingBox())!.width).toBeLessThanOrEqual(391);
    expect(await overflow()).toBeLessThanOrEqual(0);

    await openPage(page, "Connexion IA");
    await page.getByRole("button", { name: /Claude Code/ }).first().click().catch(() => undefined);
    const pre = page.locator(".code-block pre").first();
    await expect(pre).toBeVisible();
    expect(await pre.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const copy = page.locator(".code-block .copy").first();
    const preBox = (await pre.boundingBox())!;
    const copyBox = (await copy.boundingBox())!;
    expect(copyBox.y >= preBox.y + preBox.height - 1 || copyBox.x >= preBox.x + preBox.width).toBe(true);

    await openPage(page, "Réglages");
    await page.getByRole("link", { name: "Utilisateurs" }).click();
    const users = page.locator(".users-table");
    await expect(users).toBeVisible();
    expect(await users.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(await overflow()).toBeLessThanOrEqual(0);

    // a card has one frame, not a rule under each field
    expect(await users.locator("td").first().evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe("0px");

    await page.getByRole("link", { name: "Rôles et droits" }).click();
    await expect(page.getByText("Faites défiler horizontalement pour voir tous les rôles.")).toBeVisible();
    // scrolled to the right end, the title of an area is still in view at the left of the matrix
    const table = page.locator(".roles-table");
    await table.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    const [area, frame] = await Promise.all([page.locator(".roles-table .area-name").first().boundingBox(), table.boundingBox()]);
    expect(area!.x).toBeGreaterThanOrEqual(frame!.x - 1);
    expect(area!.x).toBeLessThan(frame!.x + 60);
  } finally {
    await context.close();
  }
});

test("desktop: the roles scroll hint is hidden", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Réglages");
  await page.getByRole("link", { name: "Rôles et droits" }).click();
  await expect(page.locator(".roles-table")).toBeVisible();
  await expect(page.getByText("Faites défiler horizontalement pour voir tous les rôles.")).toBeHidden();
});

test("web MIDI relay: the allowed range is shown and a bad value is explained in French", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Réglages");
  await page.getByRole("link", { name: "Relais Web MIDI" }).click();
  const panel = page.locator("#settings-web-midi");
  const window = panel.getByLabel("Fenêtre de regroupement (ms)");
  // the range is the description only: the name stays the label, so a screen reader does not say it twice
  await expect(window).toHaveAccessibleName("Fenêtre de regroupement (ms)");
  await expect(window).toHaveAccessibleDescription("Saisir un entier entre 1 et 250.");
  await window.fill("-1");
  await panel.getByRole("button", { name: "Enregistrer" }).click();
  expect(await window.evaluate((el: HTMLInputElement) => el.validationMessage)).toMatch(/entier entre 1 et/);
});

test("account: a PIN of one digit is refused beside its field", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Mon compte");
  const pin = page.getByLabel("Nouveau PIN");
  await pin.fill("1");
  await page.getByRole("button", { name: "Enregistrer" }).first().click();
  await expect(pin).toHaveAttribute("aria-invalid", "true");
  await expect(pin).toHaveAccessibleDescription("PIN : 4 à 8 chiffres");
  await expect(pin).toBeFocused();
  await expect(page.getByRole("alert").filter({ hasText: "PIN : 4 à 8 chiffres" })).toBeVisible();
  await pin.fill("12345");
  await expect(pin).not.toHaveAttribute("aria-invalid");
});

test("touch: OSC copy and user row buttons are 44 px targets", async ({ browser }) => {
  const context = await browser.newContext({ ...phone, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await openPage(page, "OSC");
    const copy = page.locator(".osc td button").first();
    await expect(copy).toBeVisible();
    const box = (await copy.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await openPage(page, "Réglages");
    await page.getByRole("link", { name: "Utilisateurs" }).click();
    for (const field of await page.locator(".users-table select, .users-table input:not([type=checkbox])").all()) {
      expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    for (const button of await page.locator(".users-table button").all()) {
      const b = (await button.boundingBox())!;
      expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
    }
  } finally {
    await context.close();
  }
});

test("a dialog opened from an editor receives its keys (the X/Y pad moves with the arrows)", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: /^Modifier / }).first().click();
    const outer = page.locator(".modal").first();
    await outer.waitFor();
    const sub = outer.locator("summary", { hasText: "Sous-looks" });
    await sub.scrollIntoViewIfNeeded();
    if (!(await outer.getByRole("button", { name: "Nouveau look de mouvement" }).isVisible())) await sub.click();
    await outer.getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const inner = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await inner.waitFor();
    const pad = inner.locator('[role="slider"], [role="application"], .xy-pad [tabindex="0"]').first();
    await pad.scrollIntoViewIfNeeded();
    await pad.focus();
    const read = () => pad.evaluate((el) => `${el.getAttribute("aria-valuenow")}|${el.getAttribute("aria-valuetext")}`);
    const before = await read();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(read).not.toBe(before);
  } finally {
    await context.close();
  }
});

test("the MIDI editor keeps Tab inside after a press on its backdrop", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau mapping" });
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 5); // the backdrop: the focus goes to the page
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Tab");
  await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});

test("console: the 512 channel view keeps its 44 px numbers apart on a tablet", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    await expect(page.locator(".ch")).toHaveCount(512);
    const gap = await page.evaluate(() => {
      const [a, b] = [...document.querySelectorAll(".channels .ch button.num")].slice(0, 2).map((el) => el.getBoundingClientRect());
      return { overlap: a!.right - b!.left, width: a!.width, overflow: document.documentElement.scrollWidth - window.innerWidth };
    });
    expect(gap.width).toBeGreaterThanOrEqual(44);
    expect(gap.overlap).toBeLessThanOrEqual(0);
    expect(gap.overflow).toBeLessThanOrEqual(0);
  } finally {
    await page.getByRole("radio", { name: "Canaux patchés" }).click(); // the choice is remembered
    await context.close();
  }
});

test("console: a forced fader's tooltip says how to release it, with and without a mouse", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Console DMX");
  const ch10 = page.getByRole("region", { name: "Bar 0" }).locator(".ch").nth(9);
  try {
    await ch10.locator("input").fill("40");
    await expect(ch10.locator("input")).toHaveAttribute("title", /double-clic pour relâcher, ou « Pourquoi ce canal » puis « Relâcher ce canal »/);
    await ch10.getByRole("button", { name: "Pourquoi ce canal 10" }).click();
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 10" })).toContainText("« Relâcher ce canal » ci-contre");
  } finally {
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("midi: the delete question is typeset in English too", async ({ browser }) => {
  const context = await browser.newContext({ ...phone, locale: "fr-FR" });
  const page = await context.newPage();
  await adminLogin(page);
  try {
    await api(page, "midi.mapping.put", { mapping: { id: "del-en", label: "Review mapping", input: { type: "note", channel: 9, number: 71 }, on: { command: "look.go", args: { id: "hole" } } } });
    // below 1000 px the language is chosen in the drawer, which closes with Escape before the next page is opened
    await page.locator("button.menu-button").click();
    await page.locator("#nav-drawer select").selectOption("en");
    await page.keyboard.press("Escape");
    await openPage(page, "MIDI");
    await page.getByRole("button", { name: /Review mapping/ }).click();
    const questions: string[] = [];
    onceDialog(page, (d) => { questions.push(d.message()); return d.dismiss(); });
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect.poll(() => questions.length).toBe(1);
    expect(questions[0]).toBe("Delete “Review mapping”?");
  } finally {
    await api(page, "midi.mapping.delete", { id: "del-en" });
    await context.close();
  }
});

test("console: a channel forced by another client can be released from its diagnostic", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Console DMX");
  await expect(page.locator(".console")).toBeVisible();
  const ch12 = page.getByRole("region", { name: "Bar 0" }).locator(".ch").nth(11);
  try {
    await api(page, "dmx.set", { universe: 1, channel: 12, value: 90 });
    await expect(ch12).toHaveClass(/parked/); // its fader is marked at once, nobody here touched it
    await ch12.getByRole("button", { name: "Pourquoi ce canal 12" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 12" });
    // the text and the button follow the same state: the server's, read again every second
    await expect(why).toContainText("Forcé à 90");
    // a short wait: when the button is missing, the test fails inside its time and the cleanup below still runs
    await why.getByRole("button", { name: "Relâcher ce canal" }).click({ timeout: 5000 });
    await expect(why).not.toContainText("Forcé à", { timeout: 5000 });
    await expect(ch12).not.toHaveClass(/parked/);
    await expect(page.locator("header.top").getByRole("button", { name: /forcé/ })).toHaveCount(0, { timeout: 5000 });
  } finally {
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("show: the look editor opened from the look menu gives the focus back to the row's edit button", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Show");
  const row = page.locator("tr[data-look=\"checker\"]");
  const active = async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "checker")?.active;
  try {
    expect(await active()).toBe(false);
    await row.click({ button: "right" });
    await page.getByRole("dialog", { name: "Look", exact: true }).getByRole("button", { name: /Modifier/ }).click();
    const editor = page.locator(".modal");
    await expect(editor).toBeVisible();
    await editor.getByRole("button", { name: "Fermer" }).click();
    await expect(editor).toHaveCount(0);
    // the pencil, not the look's name button (which starts and stops the look)
    await expect(row.getByRole("button", { name: "Modifier checker" })).toBeFocused();
    await page.keyboard.press("Enter"); // on the pencil: it opens the editor again
    await expect(editor).toBeVisible();
    expect(await active()).toBe(false);
    await editor.getByRole("button", { name: "Fermer" }).click();
  } finally {
    await api(page, "look.stop", { id: "checker" });
  }
});

test("show: a copy opened from the look menu gives the focus back to the original's edit button", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Show");
  const row = page.locator("tr[data-look=\"checker\"]");
  await row.click({ button: "right" });
  await page.getByRole("dialog", { name: "Look", exact: true }).getByRole("button", { name: /Dupliquer/ }).click();
  const editor = page.locator(".modal");
  await expect(editor).toBeVisible();
  await editor.getByRole("button", { name: "Fermer" }).click();
  await expect(editor).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Modifier checker" })).toBeFocused();
});

const tablet = { viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true };

/** The buttons of a dialog smaller than 44 x 44 px, named with their size. */
async function smallButtons(dialog: Locator): Promise<string[]> {
  const small: string[] = [];
  for (const button of await dialog.getByRole("button").all()) {
    const box = await button.boundingBox();
    if (!box) continue; // not laid out (hidden)
    if (box.width < 44 - 0.5 || box.height < 44 - 0.5) small.push(`${(await button.getAttribute("aria-label")) ?? (await button.innerText())} ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
  return small;
}

for (const [device, size] of [["phone", phone], ["tablet", tablet]] as const)
  test(`touch (${device}): every button of the look menu, the intention editor and the MIDI editor is 44 x 44 px`, async ({ browser }) => {
    const context = await browser.newContext({ ...size, locale: "fr-FR" });
    const page = await context.newPage();
    await adminLogin(page);
    try {
      await openPage(page, "Show");
      await page.locator("tr[data-look=\"checker\"]").click({ button: "right" });
      const menu = page.getByRole("dialog", { name: "Look", exact: true });
      await expect(menu).toBeVisible();
      expect(await menu.getByRole("button").count()).toBeGreaterThan(0);
      expect(await smallButtons(menu)).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);

      await page.getByRole("button", { name: "➕ Nouvelle intention" }).click();
      const intention = page.getByRole("dialog", { name: "Nouvelle intention" });
      await expect(intention).toBeVisible();
      // the colour rows are the ones a narrower rule once kept at 32 px
      expect(await intention.getByRole("button", { name: /^Descendre la couleur|^Monter la couleur|^Retirer la couleur/ }).count()).toBeGreaterThan(0);
      expect(await smallButtons(intention)).toEqual([]);
      // its fields too: the colour and hexadecimal ones sit beside the 44 px buttons
      const lowFields: string[] = [];
      for (const field of await intention.locator("input:not([type=checkbox]):not([type=radio]):not([type=range]), select, textarea").all()) {
        const box = await field.boundingBox();
        if (box && box.height < 44 - 0.5) lowFields.push(`${(await field.getAttribute("aria-label")) ?? (await field.evaluate((e) => e.tagName))} h${Math.round(box.height)}`);
      }
      expect(lowFields).toEqual([]);
      // what the rule leaves alone keeps its own size: the two radios of the scope choice
      const radios = intention.getByRole("radio");
      expect(await radios.count()).toBe(2);
      for (const radio of await radios.all()) expect((await radio.boundingBox())!.height).toBeLessThan(40);
      await intention.getByRole("button", { name: "Annuler" }).click();
      await expect(intention).toHaveCount(0);
      // a check box of another dialog (the look editor) keeps its size, its slider is a 44 px target
      await page.locator("tr[data-look=\"checker\"]").click({ button: "right" });
      await page.getByRole("dialog", { name: "Look", exact: true }).getByRole("button", { name: /Modifier/ }).click();
      const editor = page.locator(".modal");
      await expect(editor).toBeVisible();
      for (const type of ["checkbox", "range"]) {
        const fields = editor.locator(`input[type=${type}]`);
        expect(await fields.count()).toBeGreaterThan(0);
        const height = (await fields.first().boundingBox())!.height;
        // the box keeps its own size; the « Attaque » slider is a 44 px target (touch floor, touch-floor.spec.ts)
        if (type === "checkbox") expect(height).toBeLessThan(40);
        else expect(height).toBeGreaterThanOrEqual(43.5);
      }
      await editor.getByRole("button", { name: "Fermer" }).click();
      await expect(editor).toHaveCount(0);

      await openPage(page, "MIDI");
      await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
      const mapping = page.getByRole("dialog", { name: "Nouveau mapping" });
      await expect(mapping).toBeVisible();
      expect(await smallButtons(mapping)).toEqual([]);
    } finally {
      await context.close();
    }
  });

test("settings: emptying the Art-Net address keeps the output and refuses to save", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Réglages");
  const row = page.locator(".routes .route", { hasText: "Univers 2" });
  const address = row.getByRole("spinbutton", { name: "Univers 2 · Art-Net" });
  await address.fill("5"); // a change, so Save is offered
  await expect(row.getByRole("button", { name: "Enregistrer" })).toBeEnabled();
  await address.fill("");
  // still on, still there, and nothing can be saved until an address is typed
  await expect(row.getByRole("checkbox", { name: "Art-Net" })).toBeChecked();
  await expect(address).toBeVisible();
  await expect(address).toHaveAttribute("aria-invalid", "true");
  await expect(row.getByText(/Saisir une adresse Art-Net/)).toBeVisible();
  await expect(row.getByRole("button", { name: "Enregistrer" })).toBeDisabled();
  await address.fill("1");
  await expect(address).not.toHaveAttribute("aria-invalid", "true");
});

test("console: a refused release says so, keeps the channel forced and the focus on the button", async ({ page }) => {
  await adminLogin(page);
  await openPage(page, "Console DMX");
  const ch10 = page.getByRole("region", { name: "Bar 0" }).locator(".ch").nth(9);
  await page.route("**/dmx.release", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "release refused" }) }));
  try {
    await ch10.locator("input").fill("200");
    await expect(ch10).toHaveClass(/parked/);
    await ch10.getByRole("button", { name: "Pourquoi ce canal 10" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 10" });
    const release = why.getByRole("button", { name: "Relâcher ce canal" });
    await release.click({ timeout: 5000 });
    await expect(page.getByText("release refused")).toBeVisible();
    await expect(ch10).toHaveClass(/parked/);
    await expect(release).toBeFocused();
  } finally {
    await page.unroute("**/dmx.release");
    await api(page, "dmx.release", { universe: 1 });
  }
});

/** Two universes with forced channels, the first one's release held back while the second is shown. */
async function lateRelease(page: Page, answer: "accept" | "refuse"): Promise<void> {
  await adminLogin(page);
  await api(page, "dmx.set", { universe: 1, channel: 10, value: 200 });
  await api(page, "dmx.set", { universe: 2, channel: 10, value: 150 });
  await api(page, "dmx.set", { universe: 2, channel: 11, value: 90 });
  await openPage(page, "Console DMX");
  await page.getByRole("radio", { name: "Les 512 canaux" }).click(); // universe 2 has fixtures below channel 10: show them all
  const channel = (n: number) => page.locator(`.console .ch:has(button[aria-label="Pourquoi ce canal ${n}"])`);
  await expect(channel(10)).toHaveClass(/parked/);
  let answerRelease: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (answerRelease = resolve));
  await page.route("**/dmx.release", async (route) => {
    await held;
    if (answer === "refuse") await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "release refused" }) });
    else await route.continue();
  });
  const replied = page.waitForResponse((r) => r.url().endsWith("/dmx.release"));
  await channel(10).locator("input").dblclick(); // universe 1, channel 10: asks to let it go
  await page.locator(".console select").selectOption("2");
  await expect(channel(10)).toHaveClass(/parked/);
  await expect(channel(11)).toHaveClass(/parked/);
  answerRelease();
  await replied;
  await page.waitForTimeout(500); // the late answer has been handled
  // universe 2 is untouched: both of its channels are still forced, with its own values
  await expect(channel(10)).toHaveClass(/parked/);
  await expect(channel(11)).toHaveClass(/parked/);
  await expect(channel(10).locator("input")).toHaveValue("150");
  await expect(channel(11).locator("input")).toHaveValue("90");
  if (answer === "refuse") await expect(page.getByText("release refused")).toHaveCount(0);
}

for (const answer of ["accept", "refuse"] as const)
  test(`console: a late ${answer === "accept" ? "release" : "refusal"} of universe 1 leaves universe 2 as it is`, async ({ page }) => {
    try {
      await lateRelease(page, answer);
    } finally {
      await page.unroute("**/dmx.release").catch(() => undefined);
      await api(page, "dmx.release", { universe: 1 });
      await api(page, "dmx.release", { universe: 2 });
    }
  });

test("settings: while the Art-Net address is empty, no node is previewed for address 0", async ({ page }) => {
  // a node that announces address 0: what Number("") === 0 used to bring back
  await page.route("**/nodes.list", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: [{ key: "n0", ip: "198.51.100.9", shortName: "Node zéro", longName: "", outputAddresses: [0] }] }) }));
  try {
    await adminLogin(page);
    await openPage(page, "Réglages");
    const row = page.locator(".routes .route", { hasText: "Univers 2" });
    await row.getByRole("radio", { name: "auto" }).check();
    const address = row.getByRole("spinbutton", { name: "Univers 2 · Art-Net" });
    await address.fill("0");
    await expect(row.locator(".send-nodes li", { hasText: "Node zéro" })).toContainText("annonce l'adresse 0");
    await address.fill("");
    await expect(address).toHaveAttribute("aria-invalid", "true");
    await expect(row.getByText("Node zéro")).toHaveCount(0);
    await expect(row.getByText(/annonce l'adresse/)).toHaveCount(0);
    await address.fill("0");
    await expect(row.locator(".send-nodes li", { hasText: "Node zéro" })).toBeVisible();
  } finally {
    await page.unroute("**/nodes.list");
  }
});

const consoleChannel = (page: Page, n: number) => page.locator(`.console .ch:has(button[aria-label="Pourquoi ce canal ${n}"])`);
const parkedOf = async (page: Page, universe: number) => ((await api(page, "dmx.get", { universe })) as { parked: Record<string, number> }).parked;

async function openConsoleAllChannels(page: Page): Promise<void> {
  await adminLogin(page);
  await openPage(page, "Console DMX");
  await page.getByRole("radio", { name: "Les 512 canaux" }).click();
}

test("console: two faders moved in two universes within one frame each go to their own universe", async ({ page }) => {
  await openConsoleAllChannels(page);
  try {
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(1000); // time stands still: no animation frame runs until we say so, both moves wait in the same one
    await consoleChannel(page, 10).locator("input").fill("200");
    await page.locator(".console select").selectOption("2");
    await expect(consoleChannel(page, 10)).not.toHaveClass(/parked/);
    await consoleChannel(page, 11).locator("input").fill("100");
    await page.clock.runFor(100);
    await expect.poll(() => parkedOf(page, 2)).toEqual({ 11: 100 });
    expect(await parkedOf(page, 1)).toEqual({ 10: 200 });
  } finally {
    await api(page, "dmx.release", { universe: 1 });
    await api(page, "dmx.release", { universe: 2 });
  }
});

test("console: another universe's forced channels are not shown", async ({ page }) => {
  await openConsoleAllChannels(page);
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
    await page.locator(".console select").selectOption("2");
    await expect(consoleChannel(page, 10)).not.toHaveClass(/parked/);
    await api(page, "dmx.set", { universe: 2, channel: 11, value: 60 }); // forced by another client, on the universe shown
    await expect(consoleChannel(page, 11)).toHaveClass(/parked/);
    await expect(consoleChannel(page, 11).locator("input")).toHaveValue("60");
  } finally {
    await api(page, "dmx.release", { universe: 1 });
    await api(page, "dmx.release", { universe: 2 });
  }
});

test("console: a refused « release all » says so and shows the channels forced again", async ({ page }) => {
  await openConsoleAllChannels(page);
  await page.route("**/dmx.release", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "release all refused" }) }));
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await api(page, "dmx.set", { universe: 1, channel: 12, value: 90 }); // forced elsewhere
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
    await expect(consoleChannel(page, 12)).toHaveClass(/parked/);
    await page.getByRole("button", { name: "Tout relâcher" }).click();
    await expect(page.getByText("release all refused")).toBeVisible();
    // the guess of the release is withdrawn: both channels are still forced, as the server says
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
    await expect(consoleChannel(page, 12)).toHaveClass(/parked/);
  } finally {
    await page.unroute("**/dmx.release");
    await api(page, "dmx.release", { universe: 1 });
  }
});

/** Lets a command run on the server but holds its answer back until `open()`. */
async function holdAnswer(page: Page, pattern: string, wanted: (body: { universe?: number; values?: unknown } | null) => boolean): Promise<{ executed: Promise<void>; open: () => void }> {
  let open: () => void = () => undefined;
  let executed: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const ran = new Promise<void>((resolve) => (executed = resolve));
  await page.route(pattern, async (route) => {
    if (!wanted(route.request().postDataJSON() as { universe?: number; values?: unknown } | null)) return route.fallback(); // another hold may take it
    const response = await route.fetch();
    executed();
    await gate;
    await route.fulfill({ response }).catch(() => undefined); // the page may be gone or the route taken off by then
  });
  return { executed: ran, open };
}

test("console: letting go right after a press leaves the channel free, with no error", async ({ page }) => {
  await openConsoleAllChannels(page);
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await consoleChannel(page, 10).locator("input").dblclick();
    await expect(consoleChannel(page, 10)).not.toHaveClass(/parked/);
    await expect.poll(async () => await parkedOf(page, 1)).toEqual({});
    await consoleChannel(page, 11).locator("input").fill("90");
    await page.getByRole("button", { name: "Tout relâcher" }).click();
    await expect.poll(async () => await parkedOf(page, 1)).toEqual({});
    await expect(page.locator(".console .error")).toHaveCount(0);
  } finally {
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: another tab's release that came before this tab's own answer is not overridden by it", async ({ page }) => {
  await openConsoleAllChannels(page);
  const answer = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined); // this tab's set: run, its answer held
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await answer.executed;
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/); // the forcing, as the server published it (the answer is still held)
    await api(page, "dmx.release", { universe: 1 }); // the other tab lets it go
    await expect(consoleChannel(page, 10)).not.toHaveClass(/parked/, { timeout: 2500 }); // the server's word, answer or not
    expect(await parkedOf(page, 1)).toEqual({});
  } finally {
    answer.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a late acknowledgement of « release all » does not hide a channel another client forced meanwhile", async ({ page }) => {
  await adminLogin(page);
  await api(page, "dmx.set", { universe: 1, channel: 10, value: 120 });
  await openPage(page, "Console DMX");
  await page.getByRole("radio", { name: "Les 512 canaux" }).click();
  const ack = await holdAnswer(page, "**/dmx.release", () => true);
  try {
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
    await page.getByRole("button", { name: "Tout relâcher" }).click();
    await ack.executed;
    await expect(consoleChannel(page, 10)).not.toHaveClass(/parked/);
    await api(page, "dmx.set", { universe: 1, channel: 10, value: 70 }); // forced again while the answer is held
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
    ack.open();
    await page.waitForTimeout(300);
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
    await expect(consoleChannel(page, 10).locator("input")).toHaveValue("70");
  } finally {
    ack.open();
    await page.unroute("**/dmx.release").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: an answer that never comes does not block the commands for another universe", async ({ page }) => {
  await openConsoleAllChannels(page);
  const never = await holdAnswer(page, "**/dmx.set", (b) => b?.universe === 1 && b.values !== undefined);
  try {
    await api(page, "dmx.set", { universe: 2, channel: 30, value: 80 });
    await consoleChannel(page, 10).locator("input").fill("200"); // universe 1: its answer is held
    await never.executed;
    await page.locator(".console select").selectOption("2");
    await expect(consoleChannel(page, 30)).toHaveClass(/parked/);
    await consoleChannel(page, 30).locator("input").dblclick(); // universe 2: waits behind it, up to the time limit of a command
    await expect.poll(async () => await parkedOf(page, 2), { timeout: 9000 }).toEqual({});
    await expect(consoleChannel(page, 30)).not.toHaveClass(/parked/);
  } finally {
    never.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
    await api(page, "dmx.release", { universe: 2 });
  }
});

test("console: a press after a release keeps its place when a batch of presses was already waiting in front of the release", async ({ page }) => {
  await openConsoleAllChannels(page);
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined && "20" in (b.values as Record<string, number>)); // blocks the queue
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await first.executed;
    await consoleChannel(page, 10).locator("input").fill("40"); // a batch waits in the queue
    await consoleChannel(page, 10).locator("input").dblclick(); // the release goes behind it
    await consoleChannel(page, 10).locator("input").fill("90"); // and this press behind the release
    first.open();
    await expect.poll(async () => (await parkedOf(page, 1))[10], { timeout: 5000 }).toBe(90);
    await page.waitForTimeout(500); // and it stays: no release comes after it
    expect((await parkedOf(page, 1))[10]).toBe(90);
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
  } finally {
    first.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a release held back stays ahead of a press made after leaving the page and coming back", async ({ page }) => {
  await openConsoleAllChannels(page);
  let opened: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (opened = resolve));
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await expect.poll(async () => (await parkedOf(page, 1))[10]).toBe(200);
    await page.route("**/dmx.release", async (route) => {
      await gate;
      await route.continue();
    });
    await consoleChannel(page, 10).locator("input").dblclick(); // held before it reaches the server
    await openPage(page, "Live");
    await openPage(page, "Console DMX");
    await consoleChannel(page, 10).locator("input").fill("90");
    await page.waitForTimeout(300);
    opened();
    await expect.poll(async () => (await parkedOf(page, 1))[10], { timeout: 5000 }).toBe(90);
    await page.waitForTimeout(500); // and it stays: no release comes after it
    expect((await parkedOf(page, 1))[10]).toBe(90);
  } finally {
    opened();
    await page.unroute("**/dmx.release").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: after the link came back, a channel forced meanwhile is marked", async ({ page, context }) => {
  const sockets: WebSocketRoute[] = [];
  let down = false;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  await openConsoleAllChannels(page);
  const other = await context.newPage(); // a second client: the topic keeps being built while this one is away
  await adminLogin(other);
  await openPage(other, "Console DMX");
  try {
    down = true;
    for (const ws of sockets) await ws.close();
    await api(page, "dmx.set", { universe: 1, channel: 12, value: 70 });
    await expect(consoleChannel(other, 12)).toHaveClass(/parked/);
    down = false;
    await expect(consoleChannel(page, 12)).toHaveClass(/parked/, { timeout: 8000 });
  } finally {
    await api(page, "dmx.release", { universe: 1 });
    await other.close();
  }
});

test("console: opened after a channel was forced, it marks the channel without a new event", async ({ page, context }) => {
  await adminLogin(page); // on the Live page: the console is not mounted, nothing listens to light:parked
  // a first console already heard the state (the server's own "unchanged" check must not keep it from the next subscriber)
  const earlier = await context.newPage();
  try {
    await adminLogin(earlier);
    await openPage(earlier, "Console DMX");
    await api(page, "dmx.set", { universe: 1, channel: 13, value: 80 });
    await earlier.getByRole("radio", { name: "Les 512 canaux" }).click();
    await expect(consoleChannel(earlier, 13)).toHaveClass(/parked/, { timeout: 8000 });
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    await expect(consoleChannel(page, 13)).toHaveClass(/parked/, { timeout: 8000 });
    await expect(consoleChannel(page, 13).locator(".val")).toHaveText("80");
  } finally {
    await api(page, "dmx.release", { universe: 1 });
    await earlier.close();
  }
});

test("console: a release held back and a press on the same channel run in the order they were made", async ({ page }) => {
  await openConsoleAllChannels(page);
  let opened: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (opened = resolve));
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await expect.poll(async () => (await parkedOf(page, 1))[10]).toBe(200);
    // the release request is held before it reaches the server
    await page.route("**/dmx.release", async (route) => {
      await gate;
      await route.continue();
    });
    await consoleChannel(page, 10).locator("input").dblclick();
    await consoleChannel(page, 10).locator("input").fill("90"); // forced again meanwhile
    await page.waitForTimeout(300);
    opened();
    await expect.poll(async () => (await parkedOf(page, 1))[10], { timeout: 5000 }).toBe(90);
    await page.waitForTimeout(500); // and it stays: no release comes after it
    expect((await parkedOf(page, 1))[10]).toBe(90); // the press ran last
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
  } finally {
    opened();
    await page.unroute("**/dmx.release").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: another universe's values are not shown, whatever the order of the visits", async ({ page }) => {
  let streamUp = true; // the binary socket carries the output frames
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      if (streamUp || typeof m === "string") ws.send(m);
    });
  });
  await openConsoleAllChannels(page);
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await expect(consoleChannel(page, 10).locator(".val")).toHaveText("200");
    streamUp = false;
    await page.locator(".console select").selectOption("2");
    await expect(consoleChannel(page, 10).locator(".val")).toHaveText("—"); // not U1's 200
    await page.locator(".console select").selectOption("1");
    await expect(consoleChannel(page, 10).locator(".val")).toHaveText("—"); // nor the 200 kept from the first visit
    await api(page, "dmx.set", { universe: 1, channel: 10, value: 90 });
    streamUp = true;
    await expect(consoleChannel(page, 10).locator(".val")).toHaveText("90");
  } finally {
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a refusal about universe 1 is not left on screen under universe 2", async ({ page }) => {
  await openConsoleAllChannels(page);
  await page.route("**/dmx.release", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "release refused" }) }));
  try {
    await consoleChannel(page, 10).locator("input").fill("200");
    await consoleChannel(page, 10).locator("input").dblclick();
    await expect(page.getByText("release refused")).toBeVisible();
    await page.locator(".console select").selectOption("2");
    await expect(page.getByText("release refused")).toHaveCount(0);
  } finally {
    await page.unroute("**/dmx.release");
    await api(page, "dmx.release", { universe: 1 });
  }
});

for (const delay of [10, 30])
  test(`console: sixty arrow presses ${delay} ms apart move a fader sixty steps, whatever the server's messages do`, async ({ page }) => {
    await openConsoleAllChannels(page);
    try {
      const input = consoleChannel(page, 40).locator("input");
      await input.focus();
      for (let i = 0; i < 60; i++) {
        await page.keyboard.press("ArrowUp");
        await page.waitForTimeout(delay);
      }
      await expect(input).toHaveValue("60");
      await expect.poll(async () => (await parkedOf(page, 1))[40]).toBe(60);
      await page.waitForTimeout(500); // the messages that follow do not move it back
      await expect(input).toHaveValue("60");
    } finally {
      await api(page, "dmx.release", { universe: 1 });
    }
  });

test("console: a channel forced by another client stays marked while this one's gestures settle", async ({ page }) => {
  await openConsoleAllChannels(page);
  try {
    await consoleChannel(page, 40).locator("input").fill("30");
    await api(page, "dmx.set", { universe: 1, channel: 41, value: 80 }); // another client
    await expect(consoleChannel(page, 41)).toHaveClass(/parked/);
    await consoleChannel(page, 40).locator("input").fill("31");
    await page.waitForTimeout(300);
    await expect(consoleChannel(page, 41)).toHaveClass(/parked/);
    await expect(consoleChannel(page, 40).locator("input")).toHaveValue("31");
  } finally {
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a key step starts from a value still waiting in the queue, not from the published one", async ({ page }) => {
  await openConsoleAllChannels(page);
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined && "20" in (b.values as Record<string, number>)); // blocks the queue
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await first.executed;
    const input = consoleChannel(page, 10).locator("input");
    await input.fill("90"); // waits in the queue
    await page.waitForTimeout(900); // longer than the cursor's own-value delay
    expect(await input.inputValue()).toBe("90"); // read once: a retrying assertion would wait for the queue to give up and publish it
    await input.focus();
    await page.keyboard.press("ArrowUp");
    first.open();
    await expect.poll(async () => (await parkedOf(page, 1))[10], { timeout: 5000 }).toBe(91);
  } finally {
    first.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a command waiting in the queue is not sent under the next session's token", async ({ page }) => {
  await openConsoleAllChannels(page);
  const releases: string[] = [];
  page.on("request", (r) => r.url().endsWith("/dmx.release") && releases.push(r.postData() ?? ""));
  const sets: string[] = [];
  page.on("request", (r) => r.url().endsWith("/dmx.set") && sets.push(r.postData() ?? ""));
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined);
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await first.executed;
    await consoleChannel(page, 10).locator("input").fill("40"); // this session's batch, waiting behind the held command
    await page.getByRole("button", { name: "Tout relâcher" }).click(); // and its release
    await page.getByRole("button", { name: "Quitter" }).click();
    await page.locator("form.pin-login select").selectOption("admin");
    await page.getByPlaceholder(/PIN/).fill("9999");
    await page.locator("form.pin-login button").click(); // another session, same document
    await expect(page.locator("header.top")).toBeVisible();
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    await consoleChannel(page, 30).locator("input").fill("77"); // the second session's own press, behind the first's
    first.open();
    await expect.poll(async () => (await parkedOf(page, 1))[30], { timeout: 5000 }).toBe(77); // it arrived: the first session's commands have had their turn
    expect(releases).toEqual([]);
    expect(sets.map((b) => Object.keys((JSON.parse(b) as { values: Record<string, number> }).values))).toEqual([["20"], ["30"]]); // none of the first session's
  } finally {
    first.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a press is not marked forced before the server has published it", async ({ page }) => {
  await openConsoleAllChannels(page);
  let opened: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (opened = resolve));
  await page.route("**/dmx.set", async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await consoleChannel(page, 10).locator("input").fill("90");
    await page.waitForTimeout(300);
    await expect(consoleChannel(page, 10).locator("input")).toHaveValue("90"); // the cursor shows the press
    await expect(consoleChannel(page, 10)).not.toHaveClass(/parked/); // but nothing is forced yet
    opened();
    await expect(consoleChannel(page, 10)).toHaveClass(/parked/);
  } finally {
    opened();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a refusal of a press made after leaving the page and coming back is said on the page", async ({ page }) => {
  await openConsoleAllChannels(page);
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined && "20" in (b.values as Record<string, number>));
  await page.route("**/dmx.set", (route) => ((route.request().postDataJSON() as { values?: Record<string, number> } | null)?.values?.["10"] !== undefined ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "press refused" }) }) : route.fallback()));
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await first.executed;
    await consoleChannel(page, 10).locator("input").fill("40"); // a batch opens and waits
    await openPage(page, "Live");
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    await consoleChannel(page, 10).locator("input").fill("50"); // joins it, from the new page
    first.open();
    await expect(page.getByText("press refused")).toBeVisible();
  } finally {
    first.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a batch of two universes does not go on under the next session after its first request", async ({ page }) => {
  await openConsoleAllChannels(page);
  const sets: { universe: number }[] = [];
  page.on("request", (r) => r.url().endsWith("/dmx.set") && sets.push(r.postDataJSON() as { universe: number }));
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined && "20" in (b.values as Record<string, number>));
  const second = await holdAnswer(page, "**/dmx.set", (b) => b?.universe === 1 && b.values !== undefined && "10" in (b.values as Record<string, number>));
  try {
    await consoleChannel(page, 20).locator("input").fill("5"); // blocks the queue
    await first.executed;
    await consoleChannel(page, 10).locator("input").fill("40"); // a batch: universe 1…
    await page.locator(".console select").selectOption("2");
    await consoleChannel(page, 11).locator("input").fill("60"); // …and universe 2
    first.open();
    await second.executed; // the batch has started: its first request is on its way, its answer held
    await page.getByRole("button", { name: "Quitter" }).click();
    await page.locator("form.pin-login select").selectOption("admin");
    await page.getByPlaceholder(/PIN/).fill("9999");
    await page.locator("form.pin-login button").click();
    await expect(page.locator("header.top")).toBeVisible();
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    await consoleChannel(page, 30).locator("input").fill("77"); // the new session's own press, behind the batch
    second.open();
    await expect.poll(async () => (await parkedOf(page, 1))[30], { timeout: 5000 }).toBe(77); // it arrived: the batch has had its turn
    expect(sets.filter((b) => b.universe === 2)).toEqual([]); // the second request of that batch never left
  } finally {
    first.open();
    second.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
    await api(page, "dmx.release", { universe: 2 });
  }
});

/** Signs out and in again, in the same document: another session. */
async function signInAgain(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.locator("form.pin-login select").selectOption("admin");
  await page.getByPlaceholder(/PIN/).fill("9999");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

test("console: a late refusal (401) of a signed-out session does not sign the next one out", async ({ page }) => {
  await openConsoleAllChannels(page);
  let refuse: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (refuse = resolve));
  let held = false;
  await page.route("**/dmx.set", async (route) => {
    if (held) return route.fallback();
    held = true; // the first command only: the old session's
    await gate;
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session ended" }) }).catch(() => undefined);
  });
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await expect.poll(() => held).toBe(true);
    await signInAgain(page);
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    await consoleChannel(page, 30).locator("input").fill("77"); // the new session's own press, behind the held command
    const delivered = page.waitForResponse((r) => r.status() === 401 && r.url().endsWith("/dmx.set"));
    refuse();
    await delivered; // the late refusal reached the page
    await expect.poll(async () => (await parkedOf(page, 1))[30], { timeout: 5000 }).toBe(77); // and the new session went on
    await expect(page.locator("header.top")).toBeVisible();
    await expect(page.locator("form.pin-login")).toHaveCount(0);
  } finally {
    refuse();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("api: a late refusal (401) of the first session's read of the state does not sign the next one out", async ({ page }) => {
  await adminLogin(page);
  let refuse: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (refuse = resolve));
  let held = false;
  await page.route("**/api/plugins/light/state", async (route) => {
    if (held) return route.fallback();
    held = true;
    await gate;
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session ended" }) }).catch(() => undefined);
  });
  try {
    await openPage(page, "Console DMX"); // the Console reads the state when it opens
    await expect.poll(() => held).toBe(true);
    await signInAgain(page);
    await openPage(page, "Console DMX");
    await page.getByRole("radio", { name: "Les 512 canaux" }).click();
    const delivered = page.waitForResponse((r) => r.status() === 401 && r.url().endsWith("/api/plugins/light/state"));
    refuse();
    await delivered;
    await consoleChannel(page, 30).locator("input").fill("77"); // still signed in: its press goes through
    await expect.poll(async () => (await parkedOf(page, 1))[30], { timeout: 5000 }).toBe(77);
    await expect(page.locator("form.pin-login")).toHaveCount(0);
  } finally {
    refuse();
    await page.unroute("**/api/plugins/light/state").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a key step on a fader starts from its own waiting value, after another fader moved", async ({ page }) => {
  await openConsoleAllChannels(page);
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined && "20" in (b.values as Record<string, number>));
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await first.executed;
    const input = consoleChannel(page, 10).locator("input");
    await input.fill("90");
    await consoleChannel(page, 11).locator("input").fill("50"); // another fader, meanwhile
    await page.waitForTimeout(900);
    expect(await input.inputValue()).toBe("90");
    await input.focus();
    await page.keyboard.press("ArrowUp");
    first.open();
    await expect.poll(async () => (await parkedOf(page, 1))[10], { timeout: 5000 }).toBe(91);
  } finally {
    first.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

test("console: a release in another universe leaves a waiting value of this one to the key steps", async ({ page }) => {
  await openConsoleAllChannels(page);
  const first = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined && "20" in (b.values as Record<string, number>));
  try {
    await consoleChannel(page, 20).locator("input").fill("5");
    await first.executed;
    const input = consoleChannel(page, 10).locator("input");
    await input.fill("90");
    await page.locator(".console select").selectOption("2");
    await page.getByRole("button", { name: "Tout relâcher" }).click(); // universe 2's
    await page.locator(".console select").selectOption("1");
    await page.waitForTimeout(900);
    expect(await input.inputValue()).toBe("90");
    await input.focus();
    await page.keyboard.press("ArrowUp");
    first.open();
    await expect.poll(async () => (await parkedOf(page, 1))[10], { timeout: 5000 }).toBe(91);
  } finally {
    first.open();
    await page.unroute("**/dmx.set").catch(() => undefined);
    await api(page, "dmx.release", { universe: 1 });
  }
});

for (const [locale, names, text] of [
  ["fr-FR", { console: "Console DMX", all: "Les 512 canaux" }, "Pas de réponse du serveur après 5 s : l'état affiché fait foi"],
  ["en-US", { console: "DMX console", all: "All 512 channels" }, "No answer from the server after 5 s: the state shown is the reference"],
] as const)
  test(`console (${locale}): a command without an answer after 5 s says so in the page's language`, async ({ browser }) => {
    const context = await browser.newContext({ locale });
    const page = await context.newPage();
    await adminLogin(page);
    await page.getByRole("button", { name: names.console }).click();
    await page.getByRole("radio", { name: names.all }).click();
    const held = await holdAnswer(page, "**/dmx.set", (b) => b?.values !== undefined);
    try {
      await page.locator(".console .ch").filter({ has: page.locator("button.num", { hasText: /^10$/ }) }).locator("input").fill("200"); // whatever the language of its labels
      await expect(page.locator(".console .error")).toHaveText(text, { timeout: 9000 });
    } finally {
      held.open();
      await page.unroute("**/dmx.set").catch(() => undefined);
      await api(page, "dmx.release", { universe: 1 });
      await context.close();
    }
  });
