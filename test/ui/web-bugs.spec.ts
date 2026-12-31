import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";
import { command } from "./command.js";
import { loginWithPin, openEditTools, openFixturePanel, openPage } from "./nav.js";

/**
 * Regressions of the web interface found by review: saving an editor must not move the light, level writes reach the
 * server in order, a dashboard draft belongs to its tab and survives changes made elsewhere, page shortcuts stay out of
 * fields and windows, a half-saved editor is not created twice, and lists changed elsewhere are read again. Everything
 * made here is removed at the end.
 */
test.use({ viewport: { width: 1440, height: 1000 } });

const run = <T = unknown>(page: Page, name: string, data: unknown = {}) => command<T>(page.request, name, data);
const open = async (page: Page, name: string) => {
  await loginWithPin(page, "9999");
  await openPage(page, name);
};

type Widget = { id: string; kind: string; target?: string; color?: string; x: number; y: number; w: number; h: number };
type Dashboard = { id: string; name: string; columns: number; widgets: Widget[] };
const A = "web-a";
const B = "web-b";
const dashboardsOnServer = async (page: Page) => run<Dashboard[]>(page, "dashboard.list");
const nameOnServer = async (page: Page, id: string) => (await dashboardsOnServer(page)).find((d) => d.id === id)?.name;
const tab = (page: Page, name: string) => page.locator(".dash-top .bar .tab", { hasText: name });
const nameField = (page: Page) => page.locator("#dash-edit-tools").getByRole("textbox", { name: "Nom", exact: true });
const editLayout = async (page: Page) => {
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await openEditTools(page);
};
const saveLayout = (page: Page) => page.locator(".dash-top .bar button.primary.icon").click();

async function withDashboards(page: Page, widgets: Widget[], body: () => Promise<void>): Promise<void> {
  await run(page, "fader.put", { fader: { id: "web-fader", name: "Web fader", channels: [{ fixture: "spot", offset: 0 }], level: 0.5 } });
  await run(page, "group.put", { group: { id: "web-dca", name: "Web DCA", members: { fixtures: ["spot"] }, master: { level: 0.5, mute: false } } });
  await run(page, "dashboard.put", { dashboard: { id: A, name: "Alpha", columns: 12, widgets } });
  await run(page, "dashboard.put", { dashboard: { id: B, name: "Bravo", columns: 12, widgets: [] } });
  try {
    await body();
  } finally {
    for (const d of await dashboardsOnServer(page)) if (d.id === A || d.id === B) await run(page, "dashboard.delete", { id: d.id });
    await run(page, "group.delete", { id: "web-dca", force: true });
    await run(page, "fader.delete", { id: "web-fader", force: true });
    await run(page, "grandmaster.set", { level: 1 });
  }
}
const FADERS: Widget[] = [
  { id: "w-gm", kind: "grand-master", x: 0, y: 0, w: 2, h: 6 },
  { id: "w-dca", kind: "group-fader", target: "web-dca", x: 2, y: 0, w: 2, h: 6 },
  { id: "w-fader", kind: "channel-fader", target: "web-fader", x: 4, y: 0, w: 2, h: 6 },
];
/** Alpha first: the suite's other dashboards may sort before it. */
const showAlpha = async (page: Page) => {
  await open(page, "Live");
  await tab(page, "Alpha").click();
};

test("saving a channel fader or a DCA keeps the level set since the editor opened", async ({ page }) => {
  await withDashboards(page, [], async () => {
    await open(page, "Show");
    const dialog = page.getByRole("dialog");
    await page.getByRole("button", { name: "Modifier Web fader" }).click();
    await expect(dialog.getByRole("textbox", { name: "Nom" })).toHaveValue("Web fader");
    await run(page, "fader.level", { id: "web-fader", level: 0 });
    await dialog.getByRole("textbox", { name: "Nom" }).fill("Web fader 2");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await run<{ id: string; level: number; name: string }[]>(page, "fader.list")).find((f) => f.id === "web-fader")).toMatchObject({ name: "Web fader 2", level: 0 });

    await page.getByRole("button", { name: "Modifier Web DCA" }).click();
    await expect(dialog.getByRole("textbox", { name: "Nom" })).toHaveValue("Web DCA");
    await run(page, "group.level", { id: "web-dca", level: 0 });
    await dialog.getByRole("textbox", { name: "Nom" }).fill("Web DCA 2");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await run<{ id: string; master: { level: number } }[]>(page, "group.list")).find((g) => g.id === "web-dca")?.master.level).toBe(0);
  });
});

/** The first write of `name` is held back: unordered writes would land after the later ones. Gives the bodies sent. */
async function delayFirst(page: Page, name: string): Promise<{ id?: string; level: number }[]> {
  const sent: { id?: string; level: number }[] = [];
  await page.route(`**/commands/${name}`, async (route: Route) => {
    sent.push(route.request().postDataJSON() as { id?: string; level: number });
    if (sent.length === 1) await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  return sent;
}
/** Page keys past the end of the travel: whatever it started from, the last level asked is the end. */
async function pressToTheEnd(page: Page, key: "PageUp" | "PageDown"): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press(key);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(1500);
}

test("Live faders: the server ends on the last level, even with a slow first write", async ({ page }) => {
  await withDashboards(page, FADERS, async () => {
    await run(page, "grandmaster.set", { level: 1 });
    await showAlpha(page);
    const cases = [
      { widget: "w-gm", command: "grandmaster.set", read: async () => (await run<{ grandMaster: number }>(page, "show.settings")).grandMaster },
      { widget: "w-dca", command: "group.level", read: async () => (await run<{ id: string; master: { level: number } }[]>(page, "group.list")).find((g) => g.id === "web-dca")!.master.level },
      { widget: "w-fader", command: "fader.level", read: async () => (await run<{ id: string; level: number }[]>(page, "fader.list")).find((f) => f.id === "web-fader")!.level },
    ];
    for (const c of cases) {
      await delayFirst(page, c.command);
      await page.locator(`[data-widget="${c.widget}"] input[type=range]`).focus();
      await pressToTheEnd(page, "PageDown");
      expect(await c.read(), c.command).toBe(0);
      await page.unroute(`**/commands/${c.command}`);
    }
  });
});

test("Live faders: a list read while a level is still on its way does not move the fader back", async ({ page }) => {
  await withDashboards(page, FADERS, async () => {
    await showAlpha(page);
    for (const { cell, write, outside, read } of [
      { cell: 1, write: "group.level", outside: { id: "web-dca", level: 0.2 }, read: "group.list" },
      { cell: 2, write: "fader.level", outside: { id: "web-fader", level: 0.2 }, read: "fader.list" },
    ]) {
      const fader = page.locator(".cell .fader").nth(cell).locator("input[type=range]");
      let held: Route | undefined;
      // the page's first write stays on the wire: the next level waits behind it
      await page.route(`**/commands/${write}`, async (route) => {
        if (!held) held = route;
        else await route.continue();
      });
      await fader.fill("600");
      await expect.poll(() => Boolean(held)).toBe(true);
      await fader.fill("900");
      // another screen writes meanwhile, and the page reads the list again: it says the other level
      const reread = page.waitForResponse((r) => r.url().endsWith(`/commands/${read}`));
      await run(page, write, outside);
      await reread;
      await expect(fader, write).toHaveValue("900");
      await held!.continue();
      await expect.poll(async () => (await run<{ id: string; level?: number; master?: { level: number } }[]>(page, read)).find((x) => x.id === outside.id), { message: write }).toMatchObject(write === "group.level" ? { master: { level: 0.9 } } : { level: 0.9 });
      await expect(fader, write).toHaveValue("900");
      await page.unroute(`**/commands/${write}`);
    }
  });
});

test("fixture panel: a channel's level ends on the last one asked, even with a slow first write", async ({ page }) => {
  await loginWithPin(page, "9999");
  const before = await run<{ id: string; level: number }[]>(page, "fader.list");
  try {
    await openPage(page, "Lieu");
    await page.evaluate(() => document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" }));
    await openFixturePanel(page, page.locator('.stage-plan g.fixture[data-fixture="bar-0"]').first());
    await page.locator(".panel-channels input[type=range]").first().focus();
    await pressToTheEnd(page, "PageDown"); // the channel's fader is there, at 0
    const sent = await delayFirst(page, "fader.level");
    await pressToTheEnd(page, "PageUp");
    const id = sent[0]!.id;
    expect((await run<{ id: string; level: number }[]>(page, "fader.list")).find((f) => f.id === id)!.level).toBe(1);
  } finally {
    for (const f of await run<{ id: string }[]>(page, "fader.list")) {
      const was = before.find((x) => x.id === f.id);
      if (was) await run(page, "fader.level", { id: f.id, level: was.level });
      else await run(page, "fader.delete", { id: f.id, force: true });
    }
  }
});

test("dashboard undo belongs to its tab, and saving saves every edited tab", async ({ page }) => {
  await withDashboards(page, FADERS, async () => {
    await showAlpha(page);
    await editLayout(page);
    await nameField(page).fill("Alpha 2");
    await tab(page, "Bravo").click();
    await expect(page.getByRole("button", { name: "Défaire", exact: true })).toBeDisabled();
    await nameField(page).fill("Bravo 2");
    await saveLayout(page);
    await expect(page.getByRole("button", { name: "Modifier la disposition" })).toBeVisible();
    await expect.poll(() => nameOnServer(page, A)).toBe("Alpha 2");
    await expect.poll(() => nameOnServer(page, B)).toBe("Bravo 2");
  });
});

test("dashboards changed elsewhere are read when asked for; an open draft is kept and the change is said", async ({ page }) => {
  await withDashboards(page, FADERS, async () => {
    await showAlpha(page);
    const alpha = (await dashboardsOnServer(page)).find((d) => d.id === A)!;
    await run(page, "dashboard.put", { dashboard: { ...alpha, name: "Alpha ailleurs" } });
    const reload = page.locator(".dash-newer").getByRole("button", { name: /Recharger/ });
    await expect(reload).toBeVisible();
    await page.waitForTimeout(500); // a press as it appears is not taken
    await reload.click();
    await expect(tab(page, "Alpha ailleurs")).toBeVisible();

    await editLayout(page);
    await nameField(page).fill("Mon brouillon");
    await run(page, "dashboard.put", { dashboard: { ...alpha, name: "Encore ailleurs" } });
    await expect(page.getByText("Modifié ailleurs pendant votre édition")).toBeVisible();
    await expect(nameField(page)).toHaveValue("Mon brouillon");
    await saveLayout(page);
    await expect.poll(() => nameOnServer(page, A)).toBe("Mon brouillon");
    await expect(page.getByText("Modifié ailleurs pendant votre édition")).toHaveCount(0);
  });
});

test("digits and ⌘Z typed in a textarea of a window do not reach the page's shortcuts", async ({ page }) => {
  await withDashboards(page, FADERS, async () => {
    await showAlpha(page);
    await page.locator('[data-widget="w-dca"] label').click({ button: "right" });
    await page.getByRole("button", { name: /Avancé/ }).click();
    const notes = page.getByRole("dialog").locator("textarea");
    await notes.click();
    await page.keyboard.type("salle 1 2");
    await expect(page.locator(".dash-top .bar .tab.active")).toContainText("Alpha");
    await expect(notes).toHaveValue("salle 1 2");
  });
});

test("while editing, ⌘Z typed in a window does not undo the layout behind it", async ({ page }) => {
  await withDashboards(page, FADERS, async () => {
    await showAlpha(page);
    await editLayout(page);
    await nameField(page).fill("Alpha 2");
    await page.locator('[data-widget="w-dca"]').click({ button: "right" });
    await page.getByRole("button", { name: /Avancé/ }).click();
    const notes = page.getByRole("dialog").locator("textarea");
    await notes.click();
    await page.keyboard.type("salle");
    await page.keyboard.press("ControlOrMeta+z");
    await expect(nameField(page)).toHaveValue("Alpha 2");
    // on the window itself, where no field of it undoes anything either
    await page.getByRole("dialog").locator("h2").click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(nameField(page)).toHaveValue("Alpha 2");
  });
});

test("the Columns field takes a number typed digit by digit, clamped when left", async ({ page }) => {
  await withDashboards(page, [], async () => {
    await showAlpha(page);
    await editLayout(page);
    const columns = page.getByLabel("Colonnes");
    await columns.click();
    await columns.press("ControlOrMeta+a");
    await page.keyboard.type("16", { delay: 60 });
    await expect(columns).toHaveValue("16");
    await columns.press("Tab");
    await columns.click();
    await columns.press("ControlOrMeta+a");
    await page.keyboard.type("2");
    await columns.blur();
    await expect(columns).toHaveValue("4");
    // each typing is one step to undo
    await page.getByRole("button", { name: "Défaire", exact: true }).click();
    await expect(columns).toHaveValue("16");
    await page.getByRole("button", { name: "Défaire", exact: true }).click();
    await expect(columns).toHaveValue("12");
  });
});

test("a new song whose grid fill fails is not created twice by the next save", async ({ page }) => {
  await open(page, "Chants");
  const songs = async () => (await run<{ id: string; title: string }[]>(page, "song.list")).filter((s) => s.title.startsWith("Web deux fois"));
  try {
    await page.route("**/commands/song.grid_fill", (route) => route.fulfill({ status: 400, json: { error: "refused" } }));
    await page.getByRole("button", { name: "+ Nouveau chant" }).click();
    const editor = page.locator(".song-editor");
    await editor.getByRole("textbox", { name: "Titre" }).fill("Web deux fois");
    await editor.locator(".theme-list button").first().click();
    await editor.getByRole("button", { name: /Remplir la grille/ }).click();
    await expect(editor.getByText("refused")).toBeVisible();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(await songs()).toHaveLength(1);
  } finally {
    for (const s of await songs()) await run(page, "song.delete", { id: s.id });
  }
});

test("a new DCA whose faders fail to save is not created twice by the next save", async ({ page }) => {
  await run(page, "fader.put", { fader: { id: "web-fader", name: "Web fader", channels: [{ fixture: "spot", offset: 0 }], level: 0.5 } });
  const groups = async () => (await run<{ id: string; name: string }[]>(page, "group.list")).filter((g) => g.name === "Web neuf");
  try {
    await open(page, "Show");
    await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Nom" }).fill("Web neuf");
    await dialog.getByRole("checkbox", { name: "DCA", exact: true }).check();
    await dialog.getByRole("checkbox", { name: "Web fader" }).check();
    let refused = false;
    await page.route("**/commands/fader.put", async (route) => {
      if (refused) return route.continue();
      refused = true;
      await route.fulfill({ status: 400, json: { error: "refused" } });
    });
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(dialog.getByText("refused")).toBeVisible();
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await groups()).toHaveLength(1);
  } finally {
    for (const g of await groups()) await run(page, "group.delete", { id: g.id, force: true });
    await run(page, "fader.delete", { id: "web-fader", force: true });
  }
});

test("the song editor asks before throwing away changes", async ({ page }) => {
  await open(page, "Chants");
  await page.getByRole("button", { name: "Modifier Chant test" }).click();
  const editor = page.locator(".song-editor");
  const question = page.getByRole("dialog", { name: "Abandonner les modifications de ce chant ?" });
  await editor.getByRole("textbox", { name: "Titre" }).fill("Pas gardé");
  await editor.getByRole("button", { name: "Fermer" }).first().click();
  await expect(question).toBeVisible();
  await page.waitForTimeout(SHEET_GUARD_MS + 100);
  await question.getByRole("button", { name: "Continuer l’édition" }).click();
  await expect(editor.getByRole("textbox", { name: "Titre" })).toHaveValue("Pas gardé");
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await page.waitForTimeout(SHEET_GUARD_MS + 100);
  await question.getByRole("button", { name: "Abandonner" }).click();
  await expect(editor).toHaveCount(0);
  expect((await run<{ title: string }[]>(page, "song.list")).map((s) => s.title)).not.toContain("Pas gardé");
});

test("Show: a late look.list answer does not override a newer one", async ({ page }) => {
  await loginWithPin(page, "9999");
  const canvas = (await run<{ canvas: string }>(page, "look.get", { id: "checker" })).canvas;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let n = 0;
  await page.route("**/commands/look.list", async (route) => {
    if (n++ > 0) return route.continue();
    const answer = await route.fetch(); // read now, answered later
    await held;
    await route.fulfill({ response: answer });
  });
  try {
    await openPage(page, "Show");
    await expect.poll(() => n).toBeGreaterThan(0);
    await run(page, "look.put", { look: { id: "web-late", name: "Web tardif", canvas, technique: { kind: "plat", color: "#ff0000" } } });
    await expect(page.getByRole("button", { name: "Modifier Web tardif" })).toBeVisible();
    release();
    await page.waitForTimeout(800);
    await expect(page.getByRole("button", { name: "Modifier Web tardif" })).toBeVisible();
  } finally {
    release();
    await run(page, "look.delete", { id: "web-late", force: true }).catch(() => undefined);
  }
});

test("MIDI: mappings changed elsewhere are read again", async ({ page }) => {
  await open(page, "MIDI");
  await expect(page.locator(".midi table")).toHaveCount(1);
  try {
    await run(page, "midi.mapping.put", { mapping: { id: "web-mapping", label: "Web ailleurs", input: { type: "note", channel: 11, number: 7 }, on: { command: "look.go", args: { id: "checker" } } } });
    await expect(page.locator(".midi table")).toContainText("Web ailleurs");
    await run(page, "midi.mapping.delete", { id: "web-mapping" });
    await expect(page.locator(".midi table")).not.toContainText("Web ailleurs");
  } finally {
    await run(page, "midi.mapping.delete", { id: "web-mapping" }).catch(() => undefined);
  }
});
