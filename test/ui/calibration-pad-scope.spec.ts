import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * The guided calibration's XY pad with no lyre chosen (none placed on the plan, so none to aim): « Rendre la main » and
 * « Retour au repos » must not reach the lyres held elsewhere. An empty target reads as every head on the server, so a
 * pad without a head must send nothing (or have no such button). The set-up and the checks go through the API as the desk.
 */

type Fixture = { id: string; position?: { x: number; y: number; z: number } };

async function desk(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  return ((await res.json()) as { result: unknown }).result;
}

const heldBy = async (page: Page, id: string): Promise<boolean> => Boolean(((await desk(page, "position.list")) as { id: string; manual?: unknown }[]).find((h) => h.id === id)?.manual);

test("the guided calibration without a lyre chosen hands back no lyre held elsewhere", async ({ page }) => {
  await loginWithPin(page);
  const before = (await desk(page, "venue.fixture.list")) as Fixture[];
  const placed = before.filter((f) => f.position);
  const held = ((await desk(page, "position.list")) as { id: string; manual?: unknown }[]).find((h) => !h.manual)!.id;
  expect(await heldBy(page, held), "the lyre of this test is held already: not ours to release").toBe(false);
  try {
    // no lyre placed on the plan: the assistant has no lyre to choose
    for (const f of placed) {
      const { position: _gone, ...bare } = f;
      await desk(page, "venue.fixture.put", { fixture: bare });
    }
    await desk(page, "position.set", { fixtures: [held], pan: 0.8, tilt: 0.7 });
    await expect.poll(async () => heldBy(page, held)).toBe(true);
    await openPage(page, "Lieu");
    await page.getByText("Calibrer les lyres").click();
    const box = page.locator(".calibration");
    for (const name of ["Rendre la main", "Retour au repos"]) {
      const button = box.getByRole("button", { name, exact: true });
      // a pad is shown only for a chosen lyre; if it is shown anyway, the button is off or sends no « all »
      if (await button.count()) {
        if (await button.isEnabled()) await button.click();
        else await expect(button).toBeDisabled();
      }
    }
    // the requests, if any, have been answered: the lyre held elsewhere is still held
    await page.waitForTimeout(500);
    expect(await heldBy(page, held)).toBe(true);
  } finally {
    await desk(page, "position.release", { fixtures: [held] });
    for (const f of placed) await desk(page, "venue.fixture.put", { fixture: f });
  }
});
