import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import type { AuditionPreview } from "../../src/plugins/light/commands/library-edit-audition.js";

const command = "library.edit.audition.preview";
const editorOf = (page: Page) => page.getByRole("dialog", { name: "Éditeur de définition", exact: true });

async function library(page: Page): Promise<void> {
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Bibliothèque", true);
}

test("simulates an imported draft explicitly on a phone without a patched fixture", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const calls: { mode: string; slot: string; range?: string; value?: number; fixture?: string; version: string }[] = [];
  page.on("request", (r) => { if (r.url().endsWith("/" + command)) calls.push(r.postDataJSON() as (typeof calls)[number]); });
  await library(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Ouvrir un .qxf" }).click();
  await (await chooser).setFiles(fileURLToPath(new URL("../fixtures/bar4.qxf", import.meta.url)));
  const editor = editorOf(page);
  await editor.getByRole("tab", { name: "Physique" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(editor.getByRole("tab", { name: "Simulation DMX" })).toBeFocused();
  await editor.getByLabel("Canal du mode").selectOption({ label: "3 · Program" });
  const range = editor.getByRole("combobox", { name: "Plage DMX", exact: true });
  await range.selectOption({ label: "0–127 Manual" });
  await expect(editor.locator(".qxf-audition-range-name")).toHaveCount(0);
  await range.selectOption({ label: "128–191 Pre-Programmed Automatic Show" });
  await expect(editor.locator(".qxf-audition-range-name")).toHaveText("Pre-Programmed Automatic Show");
  const value = editor.getByLabel("Valeur à simuler");
  const run = editor.getByRole("button", { name: "Simuler", exact: true });
  await value.fill("200");
  await expect(run).toBeDisabled();
  await expect(value).toHaveAttribute("aria-invalid", "true");
  await value.fill("");
  expect(calls).toHaveLength(0);
  await run.press("Enter");
  const result = editor.getByRole("region", { name: "Résultat de la simulation" });
  await expect(result).toContainText("Aucun appareil du patch");
  await expect(result.locator("dd")).toHaveText(["+2", "128–191", "160"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ mode: "mode-0", slot: "slot-2", range: "cap-1" });
  expect(calls[0]?.version).toBeTruthy();
  expect(calls[0]).not.toHaveProperty("fixture");
  expect(calls[0]).not.toHaveProperty("value");
  expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("compares only an explicitly selected fixture and discards outdated or refused readings", async ({ page }) => {
  await library(page);
  await page.getByRole("button", { name: "Actions sur Test Bar 4", exact: true }).click();
  await page.getByRole("button", { name: "Ouvrir une copie dans l’éditeur…" }).click();
  const editor = editorOf(page);
  await editor.getByRole("tab", { name: "Simulation DMX" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const run = editor.getByRole("button", { name: "Simuler", exact: true });
  await run.click();
  const result = editor.getByRole("region", { name: "Résultat de la simulation" });
  const target = editor.getByLabel("Appareil à comparer");
  await expect(target).toHaveValue("");
  await expect(result).not.toContainText("Adresse dans le patch");
  await target.selectOption("bar-0");
  await expect(result).toHaveCount(0);
  const value = editor.getByLabel("Valeur à simuler");
  await value.fill("200");
  await run.click();
  await expect(result).toContainText("Univers 1 · adresse 1");
  const compared = result.locator("dl").first();
  await expect(compared).toContainText("Dernière sortie observée");
  expect(await compared.evaluate((el) => el.getBoundingClientRect().bottom <= el.closest(".qxf-editor-body")!.getBoundingClientRect().bottom)).toBe(true);
  await expect(run).toBeFocused();

  let release!: () => void;
  let received!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const requested = new Promise<void>((resolve) => { received = resolve; });
  const url = "**/commands/" + command;
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const reply = await response.json() as { result: AuditionPreview };
    if (reply.result.target.status !== "matched") throw new Error("Expected the selected fixture");
    Object.assign(reply.result.target, { observed: 0, staticValue: 110, parked: 0, blackout: true, clamps: [{ rule: "test-limit", from: 200, to: 110 }] });
    received();
    await waiting;
    await route.fulfill({ response, json: reply });
  });
  await run.click();
  await requested;
  await target.selectOption("bar-1");
  const late = page.waitForResponse((r) => r.url().endsWith("/" + command));
  release();
  await (await late).finished();
  await expect(run).toBeEnabled();
  await expect(result).toHaveCount(0);
  await run.click();
  await expect(result).toContainText("Bar 1");
  await expect(result).toContainText("test-limit · 200 → 110");
  await expect(result).toContainText("Blackout actif");
  await expect(compared.locator("dd")).toHaveText(["110", "0"]);
  await expect(result.locator("dl").last().locator("dd")).toHaveText(["Univers 1 · adresse 16", "0"]);

  await page.unroute(url);
  const viewport = editor.locator(".qxf-editor-body");
  let readingAt: number | undefined;
  await page.route(url, async (route) => {
    const response = await route.fetch();
    await value.focus();
    readingAt = await viewport.evaluate((el) => { el.scrollTop = 0; return el.scrollTop; });
    await route.fulfill({ response });
  }, { times: 1 });
  await run.click();
  await expect(result).toContainText("Bar 1");
  await expect(value).toBeFocused();
  expect(await viewport.evaluate((el) => el.scrollTop)).toBe(readingAt);

  await page.route(url, (route) => route.fulfill({ status: 403, json: { error: "Droit requis pour lire la sortie : dashboards:view." } }));
  await run.click();
  await expect(editor.getByRole("alert")).toContainText("dashboards:view");
  await expect(result).toHaveCount(0);
  await expect(run).toBeEnabled();
});
