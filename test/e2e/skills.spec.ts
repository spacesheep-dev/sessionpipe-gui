// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// Skills page: compact list rows, collections (create & edit), grouping/sorting,
// multi-select bulk actions, filters, harness switches, adopt, SKILL.md & files inspector,
// cross-device sync matrix, container-query responsive inspector drawer, and strict
// row non-overlap / truncation containment (including WebKit / WKWebView).
import { existsSync } from "node:fs";
import { expect, type Page, test, webkit } from "@playwright/test";
import { openPage } from "./helpers.js";

async function assertNoRowOverlap(page: Page) {
  // Stretch the first visible description to 300+ chars to stress-test truncation & containment
  const metrics = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>(".skill-row"));
    const firstDesc = rows[0]?.querySelector<HTMLElement>(".skill-row-desc");
    if (firstDesc) {
      firstDesc.textContent =
        "Adapt designs to work across different screen sizes, devices, contexts, or platforms. Implements breakpoints, fluid layouts, and touch targets. Use when the user mentions responsive design, mobile layouts, breakpoints, viewport adaptation, or cross-device compatibility.";
    }
    return rows.map((row) => {
      const btn = row.querySelector<HTMLElement>(".skill-row-main");
      const body = row.querySelector<HTMLElement>(".skill-row-body");
      const top = row.querySelector<HTMLElement>(".skill-row-top");
      const desc = row.querySelector<HTMLElement>(".skill-row-desc");
      const trail = row.querySelector<HTMLElement>(".skill-row-trail");
      const invalidInBtn = btn ? btn.querySelectorAll("div, p").length : -1;
      const btnStyle = btn ? getComputedStyle(btn) : null;
      return {
        invalidInBtn,
        btnDisplay: btnStyle?.display ?? "",
        btnOverflow: btnStyle?.overflow ?? "",
        rowOverflow: row.scrollWidth - row.clientWidth,
        bodyRight: body ? Math.round(body.getBoundingClientRect().right) : 0,
        topRight: top ? Math.round(top.getBoundingClientRect().right) : 0,
        descRight: desc ? Math.round(desc.getBoundingClientRect().right) : 0,
        trailLeft: trail ? Math.round(trail.getBoundingClientRect().left) : 0,
        trailWidth: trail ? Math.round(trail.getBoundingClientRect().width) : 0,
        descTruncated: desc ? desc.scrollWidth > desc.clientWidth : false,
      };
    });
  });

  expect(metrics.length).toBeGreaterThan(0);
  for (const m of metrics) {
    // Strictly phrasing content inside <button> + block overflow containment (prevents WKWebView RenderButton bleed)
    expect(m.invalidInBtn).toBe(0);
    expect(m.btnDisplay).toBe("block");
    expect(m.btnOverflow).toBe("hidden");
    expect(m.rowOverflow).toBeLessThanOrEqual(1);
    if (m.trailWidth > 0) {
      expect(m.bodyRight).toBeLessThanOrEqual(m.trailLeft);
      expect(m.topRight).toBeLessThanOrEqual(m.trailLeft);
      expect(m.descRight).toBeLessThanOrEqual(m.trailLeft);
    }
  }
  expect(metrics[0]!.descTruncated).toBe(true);
}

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

    // Verify strict text containment (no overlap with harness glyphs / device count)
    await assertNoRowOverlap(page);

    // Select a skill with scripts and check Overview (security callout + Devices matrix), SKILL.md, and Files
    await page.locator(".skill-row", { hasText: "Release Checklist" }).click();
    await expect(page.locator(".skills-inspector h2")).toHaveText("Release Checklist");
    await expect(page.locator(".skill-scripts-callout")).toBeVisible();
    await expect(page.locator(".skill-matrix-row").first()).toBeVisible();

    await page.locator(".skill-insp-tabs").getByText("SKILL.md", { exact: true }).click();
    await expect(page.locator(".skill-docs-pane")).toBeVisible();

    await page
      .locator(".skill-insp-tabs")
      .getByText(/^Files \(/)
      .click();
    await expect(page.locator(".skill-file-row", { hasText: "scripts/verify-release.sh" })).toBeVisible();

    await page.locator(".skill-insp-tabs").getByText("Overview", { exact: true }).click();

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
    await assertNoRowOverlap(page);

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

  test("never overlaps long skill descriptions with harness icons in WebKit (WKWebView)", async ({ page }) => {
    test.skip(!existsSync(webkit.executablePath()), "WebKit browser not installed");
    await openPage(page, "/skills");
    const url = page.url();

    const browser = await webkit.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const wk = await ctx.newPage();
      await wk.goto(url, { waitUntil: "networkidle" });
      await expect(wk.locator(".skill-row").first()).toBeVisible({ timeout: 20_000 });
      await assertNoRowOverlap(wk);

      await wk.setViewportSize({ width: 1050, height: 700 });
      await assertNoRowOverlap(wk);

      await wk.setViewportSize({ width: 390, height: 844 });
      await assertNoRowOverlap(wk);
    } finally {
      await browser.close();
    }
  });
});
