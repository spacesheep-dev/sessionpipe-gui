// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// Skills page: collections, filters, harness linking, adopt, SKILL.md & files inspector,
// and the cross-device Machines × Harnesses sync matrix.
import { expect, test } from "@playwright/test";
import { openPage } from "./helpers.js";

test.describe("skills", () => {
  test("lists skills, filters by collection/status/search, inspects SKILL.md and files, and shows devices matrix", async ({
    page,
  }) => {
    await openPage(page, "/skills");
    await expect(page.getByRole("heading", { name: "Skills" })).toBeVisible({ timeout: 30_000 });

    // Demo catalog & collections load
    await expect(page.locator(".skill-card").first()).toBeVisible();
    await expect(page.getByRole("tab", { name: /Core Engineering/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /Design & QA/ })).toBeVisible();

    // Select a skill with scripts and check security callout + Files tab + Devices matrix
    await page.locator(".skill-card", { hasText: "Release Checklist" }).click();
    await expect(page.locator(".skills-inspector h2")).toHaveText("Release Checklist");
    await expect(page.locator(".skill-scripts-callout")).toBeVisible();
    await expect(page.locator(".skill-matrix-row").first()).toBeVisible();

    await page.locator(".skills-inspector").getByRole("tab", { name: /Files/ }).click();
    await expect(page.locator(".skill-file-row", { hasText: "scripts/verify-release.sh" })).toBeVisible();

    // Filter by collection
    await page.getByRole("tab", { name: /Design & QA/ }).click();
    await expect(page.locator(".skill-card")).toHaveCount(1);
    await expect(page.locator(".skill-card").first()).toContainText("Design Critique");

    // Reset collection & filter by Adopt status, then adopt pr-summary
    await page.getByRole("tab", { name: /All skills/ }).click();
    await page.getByRole("button", { name: /Adopt \(/ }).click();
    await expect(page.locator(".skill-card", { hasText: "PR Summary" })).toBeVisible();
    await page.locator(".skill-card", { hasText: "PR Summary" }).click();
    await page.getByRole("button", { name: "Adopt to library" }).click();
    await expect(page.locator(".skills-notice")).toContainText("Adopted");

    // Create a new collection via modal
    await page.getByRole("button", { name: "Collection", exact: true }).click();
    await page.getByPlaceholder("Frontend Craft").fill("QA Pack");
    await page.getByRole("button", { name: "Create collection" }).click();
    await expect(page.getByRole("tab", { name: /QA Pack/ })).toBeVisible();

    // Zero horizontal overflow
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
  });
});
