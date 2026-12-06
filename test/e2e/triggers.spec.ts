// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "@playwright/test";

test.describe("Triggers workbench (/triggers)", () => {
  test("inspects rules, runs dry-run test, builds terminal add line, and sends local notice", async ({ page }) => {
    await page.goto("/triggers");
    await expect(page.getByRole("heading", { name: "Triggers", level: 1 })).toBeVisible();

    // Demo rules appear and first rule is inspected
    await expect(page.getByRole("button", { name: /card-todo/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /monday-report/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /local-build-fail/ })).toBeVisible();

    // Dry-run test on card-todo
    await page.getByRole("button", { name: "Test rule" }).click();
    await expect(page.getByText("Would run")).toBeVisible();

    // Open New rule builder and verify live shell command updates
    await page.getByRole("button", { name: "New rule" }).click();
    await expect(page.getByRole("heading", { name: "New trigger rule" })).toBeVisible();
    await page.getByRole("button", { name: "Monday report (clock)" }).click();
    await expect(page.locator(".triggers-code").first()).toContainText("sessionpipe trigger add monday-report --every");

    // Open Send local notice panel and send a notice
    await page.getByRole("button", { name: "Send notice" }).click();
    await expect(page.getByRole("heading", { name: "Send local notice" })).toBeVisible();
    await page.getByRole("button", { name: "Send notice now" }).click();
    await expect(page.getByText("Delivery result")).toBeVisible();
    await expect(page.locator(".triggers-code").first()).toContainText("/api/notices");
  });
});
