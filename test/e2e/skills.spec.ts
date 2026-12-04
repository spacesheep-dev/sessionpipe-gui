// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// Skills page: compact list rows, collections (create & edit), grouping/sorting,
// multi-select bulk actions, filters, harness switches, adopt, SKILL.md & files inspector,
// cross-device sync matrix, and container-query responsive inspector drawer.
import { expect, test } from "@playwright/test";
import { openPage } from "./helpers.js";

test.describe("skills", () => {
  test("lists skills, organizes with grouping/sorting/bulk select, filters, inspects SKILL.md & files, and edits collections", async ({
    page,
  }) => {
    await openPage(page, "/skills");
    await expect(page.getByRole("heading", { name: "Skills" })).toBeVisible({ timeout: 30_000 });

    // Demo catalog & collections load as flat hairline rows
    await expect(page.locator(".skill-row").first()).toBeVisible();
    await expect(page.getByRole("tab", { name: /Core Engineering/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /Design & QA/ })).toBeVisible();

    // Select a skill with scripts and check Overview (security callout + Devices matrix), SKILL.md, and Files
    await page.locator(".skill-row", { hasText: "Release Checklist" }).click();
    await expect(page.locator(".skills-inspector h2")).toHaveText("Release Checklist");
    await expect(page.locator(".skill-scripts-callout")).toBeVisible();
    await expect(page.locator(".skill-matrix-row").first()).toBeVisible();

    await page.locator(".skills-inspector").getByText("SKILL.md", { exact: true }).click();
    await expect(page.locator(".skill-docs-pane")).toBeVisible();

    await page
      .locator(".skills-inspector")
      .getByText(/^Files \(/)
      .click();
    await expect(page.locator(".skill-file-row", { hasText: "scripts/verify-release.sh" })).toBeVisible();

    await page.locator(".skills-inspector").getByText("Overview", { exact: true }).click();

    // Group by source & collapse/expand a group
    await page.getByRole("combobox", { name: "Group skills" }).click();
    await page.getByRole("option", { name: "Group: Source" }).click();
    await expect(page.locator(".skills-group-head").first()).toBeVisible();
    await page.getByRole("combobox", { name: "Group skills" }).click();
    await page.getByRole("option", { name: "Group: None" }).click();

    // Multi-select two skills -> bulk actions bar appears -> clear
    const firstCheck = page.locator(".skill-row .skill-row-check input").nth(0);
    const secondCheck = page.locator(".skill-row .skill-row-check input").nth(1);
    await firstCheck.check({ force: true });
    await secondCheck.check({ force: true });
    await expect(page.locator(".skills-bulk-bar")).toContainText("2 selected");
    await page.locator(".skills-bulk-bar").getByRole("button", { name: "Clear" }).click();
    await expect(page.locator(".skills-bulk-bar")).toBeHidden();

    // Filter by collection & edit collection description
    await page.getByRole("tab", { name: /Design & QA/ }).click();
    await expect(page.locator(".skill-row")).toHaveCount(1);
    await expect(page.locator(".skill-row").first()).toContainText("Design Critique");
    await page.locator(".skills-col-strip").getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("heading", { name: "Edit collection" })).toBeVisible();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.locator(".skills-notice")).toContainText("Updated collection");

    // Reset collection & filter by Needs adopt status, then adopt pr-summary
    await page.getByRole("tab", { name: /^All\b/ }).click();
    await page.getByRole("combobox", { name: "Filter by status" }).click();
    await page.getByRole("option", { name: /Needs adopt/ }).click();
    await expect(page.locator(".skill-row", { hasText: "PR Summary" })).toBeVisible();
    await page.locator(".skill-row", { hasText: "PR Summary" }).click();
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

  test("opens slide-over inspector drawer cleanly when workspace pane is narrow (1050px with sidebar)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1050, height: 700 });
    await openPage(page, "/skills");
    await expect(page.locator(".skill-row").first()).toBeVisible({ timeout: 30_000 });

    // Click a row to open slide-over drawer
    await page.locator(".skill-row", { hasText: "Release Checklist" }).click();
    const inspector = page.locator(".skills-inspector");
    await expect(inspector).toHaveClass(/is-open/);
    await expect(inspector.locator("h2")).toHaveText("Release Checklist");

    // Inspector should have comfortable width (>= 360px), never crushed
    const box = await inspector.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(360);

    // Close drawer via close button
    await inspector.getByRole("button", { name: "Close inspector" }).click();
    await expect(inspector).not.toHaveClass(/is-open/);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
  });
});
