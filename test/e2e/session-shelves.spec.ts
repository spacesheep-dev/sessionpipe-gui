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
  await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(head).toHaveAttribute("aria-expanded", "false");
});
