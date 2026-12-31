import { expect, type Locator } from "@playwright/test";

/**
 * The look editor (or the movement look opened over it) grows once the server's lists arrive: the plan's controls
 * come with them and push down what follows. Wait for this before measuring a box, a scroll position or the controls.
 */
export async function lookEditorLoaded(editor: Locator): Promise<void> {
  await expect(editor.getByRole("button", { name: "Visualiser", exact: true })).toBeVisible();
  await expect(editor.getByLabel("dans l'ordre de la scène")).toBeVisible();
}
