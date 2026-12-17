// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "@playwright/test";
import { openPage } from "./helpers.js";

test("a suggested shelf keeps four roots before Show more and remembers a fold", async ({ page }) => {
  await openPage(page, "/");
  const tree = page.locator(".stree");
  await expect(tree.getByRole("button", { name: /Other projects/ })).toHaveAttribute("aria-expanded", "false", {
    timeout: 2500,
  });
  const shelf = tree.locator(".stree-shelf").first();
  const head = shelf.locator(".stree-project-row");
  await expect(head).toHaveAttribute("aria-expanded", "true");
  expect(await shelf.locator("[data-tree-row]").count()).toBeLessThanOrEqual(4);
  const key = await head.getAttribute("data-project-key");
  await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  // Live updates can suggest another project on a fresh load. Check the one we folded.
  await expect(tree.locator(".stree-project-row").first()).toBeVisible();
  const same = tree.locator(`[data-project-key="${key}"]`);
  if (!(await same.count())) await tree.locator(".stree-others").click();
  await expect(same).toHaveAttribute("aria-expanded", "false");
});
