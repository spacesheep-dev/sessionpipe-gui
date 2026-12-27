// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { DUO_SESSIONS, type DuoBed, duoBed, duoSession, pose } from "./duo.js";

const test = base.extend<{ bed: DuoBed }>({
  bed: async ({ browser }, use) => {
    const bed = await duoBed(browser, "466x678");
    try {
      await bed.page.addInitScript(() => {
        localStorage.setItem(
          "sessionpipe-gui.settings",
          JSON.stringify({ mode: "simple", v: 2, sidebarGroup: "time" }),
        );
      });
      await use(bed);
    } finally {
      await bed.close();
    }
  },
});

const toggle = (page: Page) => page.locator("[data-drawer-toggle]");
const drawer = (page: Page) => page.getByRole("dialog", { name: "Sessions", exact: true });
const notes = (page: Page) => drawer(page).locator('[data-tree-row="claude-code:s-notes"]');

async function board({ page, server }: DuoBed) {
  await page.goto(server.url);
  await expect(page.getByText("Release notes for 0.8.3").first()).toBeVisible();
}

async function open(page: Page) {
  // Locator.tap() scrolls a sticky bar into view even when it already sits at the top.
  await expect(toggle(page)).toBeVisible();
  const { x, y, width, height } = (await toggle(page).boundingBox())!;
  await page.touchscreen.tap(x + width / 2, y + height / 2);
  await expect(drawer(page)).toBeFocused();
  await expect.poll(() => drawer(page).evaluate((el) => el.getBoundingClientRect().left)).toBe(0);
}

async function closed(page: Page) {
  await expect(
    page.locator(".drawer, .drawer-scrim, html[data-drawer], .main > .page[inert], .tabbar[inert]"),
  ).toHaveCount(0);
}

async function holdRow(page: Page) {
  const row = notes(page);
  await row.evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "touch",
        pointerId: 7,
        isPrimary: true,
        clientX: r.right - 60,
        clientY: r.top + 20,
      }),
    );
  });
  await expect(page.getByRole("menu")).toBeFocused();
  return row;
}

async function rowMenu(page: Page) {
  const row = await holdRow(page);
  await row.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 7 });
  // The compatibility click after a long press belongs to the gesture.
  await row.dispatchEvent("click");
}

async function aboveDrawer(layer: Locator) {
  await expect(layer).toBeVisible();
  await expect
    .poll(() =>
      layer.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          el.contains(document.activeElement) &&
          el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        );
      }),
    )
    .toBe(true);
  await expect(drawer(layer.page())).toBeVisible();
}

test.describe("Compact sessions drawer", { tag: "@webkit" }, () => {
  test("the scrim, Close, Esc and the sidebar shortcut restore focus and release the page", async ({ bed }) => {
    const { page } = bed;
    // The emulated iPhone user agent can still report a Linux host platform in Chromium.
    await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "iPhone" }));
    await board(bed);
    const trigger = toggle(page);
    await expect(trigger).toHaveAccessibleName("Show sessions");
    await expect(trigger).toHaveAttribute("aria-controls", "sessions-drawer");
    const chord = "Control+Meta+s";
    for (const dismiss of ["scrim", "button", "Esc", "shortcut"]) {
      if (dismiss === "shortcut") await page.keyboard.press(chord);
      else await open(page);
      await expect(drawer(page)).toHaveAttribute("id", "sessions-drawer");
      await expect(drawer(page)).toHaveAttribute("aria-modal", "true");
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator(".main > .page, .tabbar").and(page.locator("[inert]"))).toHaveCount(2);
      await expect(page.locator(".main")).not.toHaveAttribute("inert");
      await expect(page.locator("html[data-drawer]")).toHaveCSS("overflow", "hidden");
      if (dismiss === "scrim") await page.touchscreen.tap(350, 240);
      if (dismiss === "button") await drawer(page).getByRole("button", { name: "Close sessions" }).tap();
      if (dismiss === "Esc") await page.keyboard.press("Escape");
      if (dismiss === "shortcut") await page.keyboard.press(chord);
      await closed(page);
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(trigger, dismiss).toBeFocused();
    }
  });

  test("a pull stays in the drawer and a left swipe dismisses it", async ({ bed, browserName }) => {
    const { page } = bed;
    await board(bed);
    await open(page);
    await expect(page.locator(".pull")).toHaveAttribute("data-phase", "idle");
    for (const target of [drawer(page).locator(".stree-scroll"), page.locator(".drawer-scrim")]) {
      const phases = await target.evaluate(async (el) => {
        const seen = [];
        for (const [type, clientY] of [
          ["touchstart", 200],
          ["touchmove", 360],
          ["touchend", 360],
        ] as const) {
          el.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [{ clientX: 180, clientY }] }));
          await new Promise(requestAnimationFrame);
          seen.push(document.documentElement.dataset.pull ?? "idle");
        }
        return seen;
      });
      expect(phases).toEqual(["idle", "idle", "idle"]);
    }
    await page.mouse.move(290, 410);
    await page.mouse.down();
    await page.mouse.move(100, 410, { steps: 8 });
    await expect.poll(() => drawer(page).evaluate((el) => el.getBoundingClientRect().left)).toBeLessThan(-128);
    await page.mouse.up();
    await closed(page);
    await expect(toggle(page)).toBeFocused();
    if (browserName === "chromium") {
      await open(page);
      // CDP sends real touch input, including the browser's pan-y gesture arbitration.
      const cdp = await bed.context.newCDPSession(page);
      const row = (await notes(page).boundingBox())!;
      const y = row.y + row.height / 2;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 280, y, id: 1 }] });
      for (let x = 260; x >= 80; x -= 20) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y, id: 1 }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      await closed(page);
      await expect(page).toHaveURL(`${bed.server.url}/`);
      await expect(toggle(page)).toBeFocused();
    }
  });

  test("dragging a held session to the left moves the row alone", async ({ bed }) => {
    const { page } = bed;
    await board(bed);
    await open(page);
    const row = await holdRow(page);
    const r = (await row.boundingBox())!;
    const touch = { pointerType: "touch", pointerId: 7, isPrimary: true, clientY: r.y + 20 };
    await row.dispatchEvent("pointermove", { ...touch, clientX: r.x + r.width - 100 });
    await expect(drawer(page).locator(".stree[data-dragging]")).toBeVisible();
    await row.dispatchEvent("pointermove", { ...touch, clientX: r.x + 20 });
    expect(await drawer(page).evaluate((el) => el.getBoundingClientRect().left)).toBe(0);
    await row.dispatchEvent("pointerup", { ...touch, clientX: r.x + 20 });
    await expect(drawer(page).locator(".stree[data-dragging]")).toHaveCount(0);
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
  });

  test("the current session closes the drawer and a switch replaces it in history", async ({ bed }) => {
    const { page } = bed;
    await board(bed);
    await open(page);
    await notes(page).tap();
    await closed(page);
    await expect(page).toHaveURL(bed.server.url + DUO_SESSIONS.done);
    await expect(toggle(page).locator(".drawer-toggle-dot")).toBeVisible();
    await expect(toggle(page)).toHaveAccessibleName(/Show sessions.*need/i);
    const length = await page.evaluate(() => history.length);
    await open(page);
    await expect(notes(page)).toHaveAttribute("aria-current", "page");
    await notes(page).tap();
    await closed(page);
    await expect(toggle(page)).toBeFocused();
    await open(page);
    await drawer(page).locator('[data-tree-row="claude-code:s-webhook"]').tap();
    await closed(page);
    await expect(page).toHaveURL(bed.server.url + DUO_SESSIONS.prompt);
    await expect(toggle(page)).toHaveAccessibleName("Show sessions");
    await expect(toggle(page).locator(".drawer-toggle-dot")).toHaveCount(0);
    expect(await page.evaluate(() => history.length)).toBe(length);
    await page.locator(".bar-back").tap();
    await expect(page).toHaveURL(`${bed.server.url}/`);
    await expect(page.locator(".board")).toBeVisible();
  });

  test("page links, browser Back and Preview dismiss the drawer", async ({ bed }) => {
    const { page } = bed;
    await board(bed);
    await open(page);
    const links = drawer(page).locator(".drawer-pages .nav-link");
    await expect(links).toHaveCount(4);
    await expect(links.locator(".nav-badge")).toHaveText("1");
    await drawer(page).locator('[data-nav="board"]').tap();
    await closed(page);
    await open(page);
    await drawer(page).locator('[data-nav="inbox"]').tap();
    await expect(page).toHaveURL(/\/inbox$/);
    await closed(page);
    await expect(toggle(page)).not.toBeFocused();
    await open(page);
    await page.goBack();
    await expect(page).toHaveURL(`${bed.server.url}/`);
    await closed(page);
    await open(page);
    await rowMenu(page);
    await page.getByRole("menuitem", { name: "Preview" }).tap();
    await expect(page).toHaveURL(bed.server.url + DUO_SESSIONS.done);
    await closed(page);
    await page.goBack();
    await expect(page).toHaveURL(`${bed.server.url}/`);
    await open(page);
    // Phone Preview opens its own page. A history entry with ?s= opens the panel on the same path.
    await page.evaluate(() => {
      history.pushState(null, "", "?s=claude-code%3As-notes");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.locator(".panel--open")).toBeVisible();
    await expect(page.locator(".drawer, .drawer-scrim, html[data-drawer]")).toHaveCount(0);
  });

  test("New session, New folder, a row menu and Labels take focus above the drawer", async ({ bed }) => {
    const { page } = bed;
    await board(bed);
    await bed.approve();
    await page.reload();
    await open(page);
    for (const name of ["New session", "New folder"]) {
      await drawer(page).getByRole("button", { name, exact: true }).tap();
      const dialog = page.getByRole("dialog", { name, exact: true });
      await aboveDrawer(dialog);
      await dialog.getByRole("button", { name: "Cancel" }).tap();
      await expect(dialog).toHaveCount(0);
    }
    await rowMenu(page);
    await aboveDrawer(page.getByRole("menu"));
    await page.getByRole("menuitem", { name: "Label", exact: true }).tap();
    await page.getByRole("menuitem", { name: "Edit labels…" }).tap();
    const labels = page.getByRole("dialog", { name: "Labels" });
    await aboveDrawer(labels);
    await labels.getByRole("button", { name: "Done" }).tap();
    await expect(drawer(page)).toBeVisible();
  });

  test("open and close preserve scrollY, unfolding keeps the reading position and refolding stays closed", async ({
    bed,
  }) => {
    const { page } = bed;
    const path = duoSession(bed, "s-reading", {
      title: "Invoice export",
      user: "Which batches are complete?",
      assistant: Array.from(
        { length: 50 },
        (_, i) => `Batch ${i} exported all invoices and reconciled the entries with the ledger.`,
      ).join("\n\n"),
    });
    await board(bed);
    await page.goto(bed.server.url + path);
    const paragraph = page.locator(".md p", { hasText: "Batch 22 " });
    await expect(paragraph).toBeVisible();
    const offset = () =>
      paragraph.evaluate(
        (el) => el.getBoundingClientRect().top - document.querySelector(".sess-bar")!.getBoundingClientRect().bottom,
      );
    for (const [width, height] of [
      [951, 669],
      [669, 951],
    ] as const) {
      await expect(async () => {
        await page.evaluate((by) => window.scrollBy(0, by), (await offset()) - 180);
        await page.evaluate(async () => {
          for (let i = 0; i < 15; i++) await new Promise(requestAnimationFrame);
        });
        expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
        expect(Math.abs((await offset()) - 180)).toBeLessThanOrEqual(1);
      }).toPass({ timeout: 5000 });
      const y = await page.evaluate(() => scrollY);
      await open(page);
      expect(await page.evaluate(() => scrollY)).toBe(y);
      await page.keyboard.press("Escape");
      await closed(page);
      expect(await page.evaluate(() => scrollY)).toBe(y);
      await open(page);
      await pose(page, width, height);
      await expect(page.locator("nav.rail")).toBeVisible();
      await expect(toggle(page)).toHaveCount(0);
      await closed(page);
      await expect.poll(async () => Math.abs((await offset()) - 180)).toBeLessThanOrEqual(24);
      await pose(page, 466, 678);
      await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
      await closed(page);
    }
  });
});
