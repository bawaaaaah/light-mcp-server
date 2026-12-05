import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

/** The machine's tap tempo setting, in Settings (administrator). */
const MASTER = { authorization: "Bearer ui-test-token" };

test.afterEach(async ({ request }) => {
  await request.post("/api/plugins/light/commands/tempo.configure", { headers: MASTER, data: { unboundedTap: false } });
});

test("tap tempo: the bounds are lifted from Settings, unticked by default", async ({ page, request }) => {
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Réglages");
  await page.getByRole("link", { name: "Tap tempo" }).click();
  const box = page.locator("#settings-tap-tempo").getByRole("checkbox", { name: /Lever les bornes du Tap/ });
  await expect(box).not.toBeChecked();
  await box.click(); // ticked once the server has taken it
  await expect(box).toBeChecked();
  const policy = async () => ((await (await request.post("/api/plugins/light/commands/tempo.policy", { headers: MASTER, data: {} })).json()) as { result: { unboundedTap: boolean } }).result;
  expect(await policy()).toEqual({ unboundedTap: true });
  // changed elsewhere: the open page follows
  await request.post("/api/plugins/light/commands/tempo.configure", { headers: MASTER, data: { unboundedTap: false } });
  await expect(box).not.toBeChecked();
});
