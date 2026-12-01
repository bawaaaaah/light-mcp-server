import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { command } from "./command.js";
import { openPage } from "./nav.js";

/** The built-in question (components/AskConfirm.tsx), driven by the real output-standby button of Réglages. */
const standbyButton = (page: Page) => page.getByRole("button", { name: "⏸ Mettre en veille" });
const question = (page: Page) => page.locator(".ask-confirm");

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

test("a press that lands on « Confirmer » right as the question opens is ignored", async ({ page, request }) => {
  await standbyButton(page).click();
  const yes = question(page).getByRole("button", { name: "Confirmer" });
  await yes.waitFor();
  // the second press of a double click falls on the button that now sits under the finger: it confirms nothing
  await yes.click({ noWaitAfter: true });
  await expect(question(page)).toHaveCount(1);
  expect(await standby(request)).toBe(false);
  // a deliberate press, after the guard, does confirm
  await page.waitForTimeout(600);
  await yes.click();
  await expect(question(page)).toHaveCount(0);
  await expect.poll(() => standby(request)).toBe(true);
});
