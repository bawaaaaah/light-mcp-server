import type { APIRequestContext, Page } from "@playwright/test";
import { expect, pauseClock, test } from "./fixtures.js";
import { command } from "./command.js";
import { openPage } from "./nav.js";

/** The built-in question (components/AskConfirm.tsx), driven by the real output-standby button of Réglages. */
const standbyButton = (page: Page) => page.getByRole("button", { name: "⏸ Mettre en veille" });
const question = (page: Page) => page.locator(".ask-confirm");

const guardTest = test.extend({
  page: async ({ page }, provide) => {
    await page.clock.install();
    await provide(page);
  },
});

test.beforeEach(async ({ page, request }) => {
  await command(request, "output.standby", { on: false });
  await page.goto("/#token=ui-test-token");
  await expect(page.locator("header.top")).toBeVisible();
  await openPage(page, "Réglages");
});

test.afterEach(async ({ request }) => {
  await command(request, "output.standby", { on: false });
});

const standby = async (request: APIRequestContext) => (await command<{ standby: boolean }>(request, "output.status")).standby;

guardTest("a press that lands on « Confirmer » right as the question opens is ignored", async ({ page, request }) => {
  await pauseClock(page);
  await standbyButton(page).click();
  const yes = question(page).getByRole("button", { name: "Confirmer" });
  await yes.waitFor();
  // the second press of a double click falls on the button that now sits under the finger: it confirms nothing
  await yes.click({ noWaitAfter: true });
  await expect(question(page)).toHaveCount(1);
  expect(await standby(request)).toBe(false);
  // a deliberate press, after the guard, does confirm
  await page.clock.fastForward(600);
  await yes.click();
  await expect(question(page)).toHaveCount(0);
  await expect.poll(() => standby(request)).toBe(true);
});

guardTest("Enter on « Confirmer » right as the question opens confirms: the guard is for presses, not keys", async ({ page, request }) => {
  await pauseClock(page);
  await standbyButton(page).click();
  await expect(question(page).getByRole("button", { name: "Annuler" })).toBeFocused();
  await page.keyboard.press("Tab"); // the focus starts on « Annuler »
  await expect(question(page).getByRole("button", { name: "Confirmer" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(question(page)).toHaveCount(0);
  await expect.poll(() => standby(request)).toBe(true);
});

test("a route change asks first, except on standby where nothing is sent", async ({ page, request }) => {
  const routed: unknown[] = [];
  await page.route("**/api/plugins/light/commands/output.route", async (route) => {
    routed.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, result: {} } }); // the machine config stays as it is
  });
  const row = page.locator(".routes .route", { hasText: "Univers 1" });
  const save = async (address: string) => {
    await row.getByRole("spinbutton", { name: "Univers 1 · Art-Net" }).fill(address);
    await row.getByRole("button", { name: "Enregistrer" }).click();
  };
  await save("3");
  await expect(question(page)).toHaveCount(1); // live: asked, nothing sent yet
  expect(routed).toEqual([]);
  await question(page).getByRole("button", { name: "Annuler" }).click();
  await expect(question(page)).toHaveCount(0);
  await command(request, "output.standby", { on: true });
  await expect(page.getByRole("button", { name: "▶ Reprendre la main" })).toBeVisible({ timeout: 10_000 }); // the page has read the standby
  await save("4");
  await expect.poll(() => routed.length).toBe(1); // on standby: sent at once, with no question
  await expect(question(page)).toHaveCount(0);
});

test.describe("a question closes, answering no, when the page that asked goes away", () => {
  const open = async (page: Page) => {
    await standbyButton(page).click();
    await expect(question(page)).toHaveCount(1);
  };
  test("when the hash changes", async ({ page, request }) => {
    await open(page);
    await page.evaluate(() => { location.hash = "#live"; });
    await expect(question(page)).toHaveCount(0);
    expect(await standby(request)).toBe(false);
  });

  test("on the browser's back button", async ({ page, request }) => {
    await open(page);
    await page.goBack();
    await expect(question(page)).toHaveCount(0);
    expect(await standby(request)).toBe(false);
  });

  test("when the page that asked is unmounted without the address changing", async ({ page, request }) => {
    await open(page);
    const hash = await page.evaluate(() => location.hash);
    // what a page leaving does to the DOM: its root goes out of <main>
    await page.evaluate(() => document.querySelector("main")!.firstElementChild!.remove());
    await expect(question(page)).toHaveCount(0);
    expect(await page.evaluate(() => location.hash)).toBe(hash);
    expect(await standby(request)).toBe(false);
  });

  test("when the session expires and the sign-in screen replaces the whole interface", async ({ page, request }) => {
    await open(page);
    // the next read of the output status (Réglages polls it) is refused: the session is gone
    await page.route("**/api/plugins/light/commands/output.status", (route) => route.fulfill({ status: 401, json: { error: "Unauthorized" } }));
    await expect(page.locator("form.token-login")).toBeVisible({ timeout: 10_000 });
    await expect(question(page)).toHaveCount(0);
    expect(await standby(request)).toBe(false);
  });

  test("when the editor in a portal that asked is unmounted, and nothing is deleted", async ({ page, request }) => {
    const mapping = { id: "ask-unmount", label: "Suppression portail", input: { type: "note", channel: 9, number: 72 }, on: { command: "look.go", args: { id: "hole" } } };
    await command(request, "midi.mapping.put", { mapping });
    try {
      await openPage(page, "MIDI");
      await page.getByRole("button", { name: /Suppression portail/ }).first().click();
      const editor = page.getByRole("dialog", { name: /Suppression portail/ });
      // from here the address-change signals are deaf: only the editor's own unmount can close the question
      await page.evaluate(() => {
        const add = window.addEventListener.bind(window);
        window.addEventListener = ((type: string, ...rest: unknown[]) => (type === "hashchange" || type === "popstate" ? undefined : (add as (...a: unknown[]) => void)(type, ...rest))) as typeof window.addEventListener;
      });
      await editor.getByRole("button", { name: "Supprimer" }).click();
      await expect(question(page)).toHaveCount(1);
      // the page leaves (the navigation is clicked in the DOM, the question being over the page): the editor unmounts with it
      await page.evaluate(() => (document.querySelector("nav.pages button:not(.active)") as HTMLElement).click());
      await expect(question(page)).toHaveCount(0);
      expect(((await command<{ id: string }[]>(request, "midi.mapping.list")).some((m) => m.id === mapping.id))).toBe(true);
    } finally {
      await command(request, "midi.mapping.delete", { id: mapping.id });
    }
  });

  test("and the next question is still asked (the flag is freed once)", async ({ page }) => {
    await open(page);
    await page.evaluate(() => { location.hash = "#live"; });
    await expect(question(page)).toHaveCount(0);
    await openPage(page, "Réglages");
    await open(page);
  });
});

/** The window of a question that destroys something names the action and marks it as one (the red « danger » button). */
async function expectDestructive(page: Page, label: string): Promise<void> {
  const yes = question(page).getByRole("button", { name: label, exact: true });
  await expect(yes).toBeVisible();
  await expect(yes).toHaveClass(/\bdanger\b/);
  await question(page).getByRole("button", { name: "Annuler" }).click();
  await expect(question(page)).toHaveCount(0);
}

test("disbanding a folder names its action and is marked as destructive", async ({ page, request }) => {
  const canvas = (await command<{ id: string }[]>(request, "venue.canvas.list"))[0]!.id;
  const look = { id: "ask-folder-a", name: "Dossier essai", canvas, technique: { kind: "plat", color: "#ff0000" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, tags: ["dossier:AskFolder"] };
  await command(request, "look.put", { look });
  try {
    await openPage(page, "Show", true);
    await page.locator("tr.group-row[data-folder=AskFolder]").click({ button: "right" });
    await page.getByRole("dialog", { name: "Dossier", exact: true }).getByRole("button", { name: "Dissoudre" }).click();
    await expectDestructive(page, "Dissoudre");
  } finally {
    await command(request, "look.delete", { id: look.id, force: true });
  }
});

test("overwriting a snapshot is marked as destructive", async ({ page, request }) => {
  const saved = await command<{ id: string }>(request, "snapshot.save", { name: "Essai écrasement" });
  try {
    await openPage(page, "Show", true);
    await page.locator(".snapshots tr", { hasText: "Essai écrasement" }).getByRole("button", { name: "Remplacer", exact: true }).click();
    await expectDestructive(page, "Confirmer");
  } finally {
    await command(request, "snapshot.delete", { id: saved.id });
  }
});

/** A 16-bit mono WAV of 8 soft bars, 16 loud and bright, 8 soft, at 100 BPM: the song editor reads 8 + 16 + 8 bars in it. */
function sectionsWav(): Buffer {
  const rate = 22050;
  const bar = (60 / 100) * 4;
  let seed = 3;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const samples = new Float32Array(Math.round((0.37 + 32 * bar + 0.5) * rate));
  let low = 0;
  for (let i = 0; i < samples.length; i++) {
    const b = Math.floor((i / rate - 0.37) / bar);
    low = 0.97 * low + 0.03 * noise();
    samples[i] = b >= 8 && b < 24 ? 0.25 * noise() : 0.6 * low;
  }
  for (let k = 0; (k * 60) / 100 < 32 * bar; k++) {
    const start = Math.round((0.37 + (k * 60) / 100) * rate);
    for (let i = 0; i < 0.03 * rate && start + i < samples.length; i++) samples[start + i]! += 0.8 * noise() * Math.exp(-i / (0.006 * rate));
  }
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

test("replacing the sections of a song is marked as destructive", async ({ page }) => {
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "+ Nouveau chant" }).click();
  const editor = page.locator(".song-editor");
  await editor.getByLabel("Tempo depuis un fichier audio").setInputFiles({ name: "chant.wav", mimeType: "audio/wav", buffer: sectionsWav() });
  await expect(editor.locator(".tempo-audio")).toContainText("Sections entendues : 8 + 16 + 8 mesures", { timeout: 10_000 });
  await editor.getByRole("button", { name: "Utiliser ces sections" }).click(); // a new song has one section: nothing to ask
  await expect(editor.locator("table.sections tbody tr")).toHaveCount(3);
  await editor.getByRole("button", { name: "Utiliser ces sections" }).click(); // three now: asked
  await expectDestructive(page, "Confirmer");
});
