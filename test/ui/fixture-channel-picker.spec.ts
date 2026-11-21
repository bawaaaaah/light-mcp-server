import { expect, test } from "@playwright/test";

test("switching channel mode pickers focuses the new search and returns to its button", async ({ page }) => {
  const ranges = Array.from({ length: 10 }, (_, i) => ({ name: `Motif ${i + 1}`, min: i * 25, max: i === 9 ? 255 : (i + 1) * 25 - 1 }));
  const channels = ["Roue A", "Roue B"].map((name, offset) => ({
    name, offset, attribute: "gobo", ranges,
    modes: ranges.map((r) => ({ ...r, variants: [r], continuous: false })),
  }));
  await page.route("**/commands/venue.fixture.channels", (route) =>
    route.fulfill({ json: { ok: true, result: [{ id: "bar-0", channels }] } }));
  const choices: unknown[] = [];
  await page.route("**/commands/fixture.channel.mode", (route) => {
    choices.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, result: {} } });
  });

  await page.goto("/#token=ui-test-token");
  await page.locator("nav.pages").getByRole("button", { name: "Lieu" }).click();
  await page.locator('.stage-plan g.fixture[data-fixture="bar-0"]').press("Enter");
  const panel = page.locator(".fixture-panel");
  const a = panel.getByRole("button", { name: /^Roue A : / });
  const b = panel.getByRole("button", { name: /^Roue B : / });
  const listA = panel.getByRole("dialog", { name: /^Roue A — / });
  const listB = panel.getByRole("dialog", { name: /^Roue B — / });
  await a.click();
  await expect(listA.getByRole("searchbox")).toBeFocused();
  await listA.getByRole("searchbox").fill("Motif 5");
  await b.click();
  await expect(listA).toHaveCount(0);
  await expect(listB.getByRole("searchbox")).toBeFocused();
  await expect(listB.getByRole("searchbox")).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(listB).toHaveCount(0);
  await expect(b).toBeFocused();

  await a.click();
  await b.click();
  await listB.getByRole("button", { name: /^Motif 5 / }).click();
  await expect(panel.getByRole("dialog")).toHaveCount(0);
  await expect(b).toBeFocused();
  expect(choices).toEqual([{ fixture: "bar-0", offset: 1, mode: "Motif 5", min: 100 }]);
});
