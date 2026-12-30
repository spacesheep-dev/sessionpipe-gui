// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
import path from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import { type App, createApp, ROUTES } from "../../server/app.js";
import type { ProtocolEvent } from "../../shared/api.js";
import { Session, tempDir } from "../events.js";

const test = base.extend<{ receiver: App }>({
  receiver: async ({ page }, use) => {
    const tmp = tempDir();
    const app = await createApp({
      port: 0,
      host: "127.0.0.1",
      stateDir: tmp.dir,
      outbox: false,
      quiet: true,
      iconForge: { env: {} },
    });
    try {
      await page.addInitScript(() => {
        localStorage.setItem("sessionpipe-gui.setup.seen", "1");
        if (!localStorage.getItem("sessionpipe-gui.settings"))
          localStorage.setItem(
            "sessionpipe-gui.settings",
            JSON.stringify({ mode: "advanced", v: 2, openSessions: "page" }),
          );
      });
      await use(app);
    } finally {
      await app.close();
      tmp.cleanup();
    }
  },
});

const row = (page: Page, id: string) => page.locator(`[data-tree-row="claude-code:${id}"]`);
const card = (page: Page, id: string) => page.locator(`article.card[data-flip="claude-code:${id}"]`);

async function open(page: Page, app: App, withMiss = false) {
  const events: ProtocolEvent[] = [];
  const settled: string[] = [];
  function add(id: string, title: string, assistant: string, minutes: number, repo = "studio/atlas") {
    const s = new Session(id, "claude-code", Date.now() - minutes * 60_000);
    const session: Partial<ProtocolEvent["session"]> = {
      title,
      title_source: "custom",
      machine: "studio",
      repo,
      ...(id === "child" ? { delegated_by: "claude-code:parent" } : {}),
    };
    const ev = (type: string, data: Record<string, unknown>) => events.push(s.ev(type, data, { session }));
    ev("session.started", { source: "startup" });
    ev("turn.started", { turn_id: "t1", prompt_chars: title.length });
    if (id === "ask") {
      ev("attention.needed", {
        attention_id: "publish",
        kind: "permission",
        tool: "Bash",
        message: "npm publish --tag next",
      });
    } else if (id === "mobile") {
      ev("tool.started", { tool: "Edit", call_id: "edit" });
    } else {
      if (id === "auth") {
        ev("tool.started", { tool: "Bash", call_id: "check" });
        ev("tool.ended", { tool: "Bash", call_id: "check", ok: false, ms: 100 });
      }
      ev("turn.ended", { turn_id: "t1", reason: "stop", ms: 2000 });
      ev("turn.transcript", { turn: 1, user: title, assistant });
      if (id === "done") ev("session.ended", { reason: "exit" });
      settled.push(`claude-code:${id}`);
    }
  }
  add("ask", "Release the desktop client", "", 1);
  add("mobile", "Tighten the mobile navigation", "", 1, "studio/relay");
  add("auth", "Refresh expired OAuth tokens", "Merged PR #184 into main.", 3);
  add("tests", "Stabilize the Playwright suite", "The checkout tests failed.", 7);
  add("voice", withMiss ? "Map the planets" : "Restore voice input", "PR #187 is open for review.", 12);
  add("parent", "Reduce database latency", "Added an index to the activity table.", 17, "studio/relay");
  add("child", "Compare query plans", "The index cuts the scan time in half.", 18, "studio/relay");
  add("palette", "Check dark mode contrast", "All text meets the contrast target.", 26, "studio/relay");
  add("done", "Update the migration docs", "Published the migration guide.", 35, "studio/relay");
  await send(page, app, events);
  const now = new Date().toISOString();
  const read = Object.fromEntries(settled.map((key) => [key, now]));
  expect((await page.request.patch(app.url + ROUTES.ui.marks, { data: { read } })).ok()).toBeTruthy();
  const star = await page.request.patch(app.url + ROUTES.ui.arrangement, {
    data: { starredProjects: { "repo:studio/atlas": true, "repo:studio/relay": true } },
  });
  expect(star.ok()).toBeTruthy();
  await page.goto(app.url);
  await expect(card(page, "auth")).toBeVisible();
}

async function send(page: Page, app: App, events: ProtocolEvent[]) {
  for (let i = 0; i < events.length; i += 20) {
    const response = await page.request.post(app.url + ROUTES.events, {
      headers: { "sessionpipe-protocol": "1", authorization: `Bearer ${app.config().sinkToken}` },
      data: { events: events.slice(i, i + 20) },
    });
    expect(response.status()).toBe(202);
  }
}

test("live tool and repository hints yield to the first title across reloads", async ({ page, receiver }) => {
  await open(page, receiver);
  const signals = [
    { tool: "WebSearch", repo: "studio/atlas", subject: "search" },
    { tool: "shell", repo: "studio/atlas", subject: "terminal" },
    { tool: "Bash", repo: "studio/atlas", subject: "terminal" },
    { tool: "Edit", repo: "acme/ios-app", subject: "phone" },
  ].map((signal) => ({ ...signal, session: new Session(`early-${signal.tool}`) }));
  await send(
    page,
    receiver,
    signals.flatMap(({ session, tool, repo }) => [
      session.ev("session.started", { source: "startup" }, { session: { repo } }),
      session.ev("turn.started", { turn_id: "t1", prompt_chars: 0 }, { session: { repo } }),
      session.ev("tool.started", { tool, call_id: "first" }, { session: { repo } }),
    ]),
  );
  for (const { session, subject } of signals) {
    await expect(card(page, session.id).locator(".session-icon")).toHaveAttribute("data-subject", subject);
  }
  const title = "Refresh expired OAuth tokens";
  await send(
    page,
    receiver,
    signals.map(({ session, tool, repo }) =>
      session.ev(
        "tool.ended",
        { tool, call_id: "first", ok: true },
        { session: { repo, title, title_source: "custom" } },
      ),
    ),
  );
  for (const { session } of signals) {
    await expect(card(page, session.id).locator(".card-title")).toContainText(title);
    await expect(card(page, session.id).locator(".session-icon")).toHaveAttribute("data-subject", "lock");
  }
  await page.reload();
  for (const { session } of signals) {
    await expect(card(page, session.id).locator(".session-icon")).toHaveAttribute("data-subject", "lock");
  }
});

async function capture(page: Page, name: string) {
  const dir = process.env.SPGUI_ICON_SHOTS;
  if (!dir) return;
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  await page.screenshot({ path: path.join(dir, `${name}.png`), animations: "disabled", scale: "css" });
}

async function checkDivider(page: Page) {
  const item = card(page, "tests");
  const divider = await item
    .locator(".card-row")
    .evaluate((el) => el.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(el, "::before").left));
  expect(divider).toBeCloseTo(await item.locator(".card-title").evaluate((el) => el.getBoundingClientRect().left), 0);
}

async function checkAlignment(page: Page) {
  const item = card(page, "auth");
  await expect(item.locator('[data-subject="lock"]')).toBeVisible();
  const left = (selector: string) => item.locator(selector).evaluate((el) => el.getBoundingClientRect().left);
  expect(await left(".card-title")).toBeCloseTo(await left(".card-line"), 0);
  await checkDivider(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => innerWidth),
  );
}

test("subjects, read outcomes and live lamps share the board and tree", async ({ page, receiver }) => {
  await open(page, receiver);
  await checkAlignment(page);
  for (const [id, subject, outcome] of [
    ["auth", "lock", "merged"],
    ["voice", "mic", "open_pr"],
    ["tests", "flask", "failed"],
  ] as const) {
    const item = row(page, id);
    await expect(item.locator(`.stree-lead [data-subject="${subject}"] svg`)).toHaveAttribute("width", "16");
    await expect(item.locator(`.stree-lamp [data-outcome="${outcome}"] svg`)).toHaveAttribute("width", "10");
    await expect(item).toHaveAccessibleName(new RegExp(outcome === "open_pr" ? ", open PR" : `, ${outcome}`));
    await expect(card(page, id).locator(`[data-outcome="${outcome}"]`)).toHaveCount(1);
  }
  await expect(row(page, "ask").locator(".stree-lamp .dot--needs_you")).toHaveCount(1);
  await expect(card(page, "ask").locator(".dot--needs_you")).toHaveCount(1);
  await expect(row(page, "mobile").locator(".stree-lamp .dot--working")).toHaveCount(1);
  await expect(
    page.locator('[data-state="needs_you"] .outcome-dot, .card--needs_you .outcome-dot, .card--working .outcome-dot'),
  ).toHaveCount(0);
  await expect(card(page, "tests").locator(".card-err, .outcome-dot")).toHaveCount(1);
  await page.emulateMedia({ colorScheme: "light" });
  await capture(page, "desktop-light-on");
  await page.emulateMedia({ colorScheme: "dark" });
  await capture(page, "desktop-dark-on");
  await page.locator(".group--done .group-toggle").click();
  await expect(card(page, "done")).toBeVisible();
  await expect(card(page, "done").locator(".outcome-dot")).toHaveCount(0);
  await expect(row(page, "done").locator(".outcome-dot")).toHaveCount(0);
  await row(page, "auth").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mark as unread" }).click();
  await expect(row(page, "auth").locator(".stree-lamp .dot--unread")).toBeVisible();
  await expect(card(page, "auth").locator(".outcome-dot")).toHaveCount(0);
});

test("a confirmed merge supersedes a failed tool with or without counts", async ({ page, receiver }) => {
  await open(page, receiver);
  const merged = card(page, "auth");
  await expect(merged.locator(".card-link")).toHaveAttribute("title", /1 error/);
  await expect(merged.locator('[data-outcome="merged"]')).toBeVisible();
  await expect(merged.locator(".card-err")).toHaveCount(0);
  await page.getByRole("button", { name: "View options" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show counts" }).click();
  await expect(merged.locator(".card-foot")).toBeVisible();
  await expect(merged.locator('[data-outcome="merged"]')).toBeVisible();
  await expect(merged.locator(".card-err")).toHaveCount(0);
});

test("a single forged recipe updates both views and follows the lens after reload", async ({ page, receiver }) => {
  const requests: string[] = [];
  await page.route(`**${ROUTES.ui.iconForge}`, async (route) => {
    requests.push(route.request().postData() ?? "");
    await route.fulfill({
      json: {
        status: "ok",
        cached: false,
        recipe: {
          id: "orbit",
          label: "Orbit",
          tone: "blue",
          shapes: [
            { kind: "circle", cx: 8, cy: 8, r: 4, fill: true },
            { kind: "line", x1: 2, y1: 14, x2: 14, y2: 2 },
          ],
        },
      },
    });
  });
  await open(page, receiver, true);
  const drawing = '[data-subject="orbit"]';
  await expect(card(page, "voice").locator(`${drawing} circle`)).toBeVisible();
  await expect(row(page, "voice").locator(`${drawing} line`)).toBeVisible();
  await page.reload();
  await expect(row(page, "voice").locator(drawing)).toBeVisible();
  const lens = page.locator(".lens-chip-btn");
  await lens.click();
  await page.getByRole("menuitemradio", { name: /^Tier 0/ }).click();
  await expect(page.locator(".session-icon, .outcome-dot")).toHaveCount(0);
  await lens.click();
  await page.getByRole("menuitemradio", { name: /^All tiers/ }).click();
  await expect(card(page, "voice").locator(drawing)).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("Map the planets");
});

test("both icon switches restore the classic view across reloads", async ({ page, receiver }) => {
  await open(page, receiver);
  const general = page.getByRole("switch", { name: "Contextual session icons" });
  const quick = page.getByRole("switch", { name: "Contextual icons" });
  const settings = page.locator("nav.rail a[aria-label='Settings']");
  const display = page.locator("nav.rail button[aria-label='Quick settings']");
  const check = async (on: boolean) => {
    await expect(row(page, "auth").locator(".session-icon")).toHaveCount(on ? 1 : 0);
    await expect(card(page, "auth").locator(".session-icon")).toHaveCount(on ? 1 : 0);
    await expect(row(page, "auth").locator(".stree-lamp .outcome-dot")).toHaveCount(on ? 1 : 0);
    if (!on) {
      await expect(page.locator(".outcome-dot, .session-icon")).toHaveCount(0);
      await expect(row(page, "auth").locator(".stree-lead .glyph")).toBeVisible();
    }
  };
  await settings.click();
  await expect(general).toBeChecked();
  await general.click();
  await page.keyboard.press("Escape");
  await expect(general).toHaveCount(0);
  await check(false);
  await page.reload();
  await check(false);
  await page.emulateMedia({ colorScheme: "light" });
  await checkDivider(page);
  await capture(page, "desktop-light-off");
  await display.click();
  await expect(quick).not.toBeChecked();
  await quick.click();
  await check(true);
  await quick.click();
  await page.reload();
  await check(false);
  await settings.click();
  await general.click();
  await page.keyboard.press("Escape");
  await expect(general).toHaveCount(0);
  await page.reload();
  await check(true);
});

test("the parent disclosure swaps with the subject and still folds", async ({ page, receiver }) => {
  await open(page, receiver);
  const parent = row(page, "parent");
  const child = row(page, "child");
  const icon = parent.locator(".session-icon");
  const disc = parent.locator(".stree-disc");
  await expect(parent).toHaveAttribute("aria-expanded", "false");
  await disc.click();
  await page.mouse.move(0, 0);
  await expect(child).toBeVisible();
  await expect(icon).toHaveCSS("opacity", "1");
  await disc.hover();
  await expect(icon).toHaveCSS("opacity", "0");
  await disc.click();
  await expect(parent).toHaveAttribute("aria-expanded", "false");
  await expect(child).toBeHidden();
  await disc.click();
  await page.mouse.move(0, 0);
  await expect(child).toBeVisible();
  await expect(icon).toHaveCSS("opacity", "1");
});

test("the session menu persists and clears an override on every surface", async ({ page, receiver }) => {
  await open(page, receiver);
  const item = row(page, "auth");
  const choose = async (label: string) => {
    await item.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Icon", exact: true }).click();
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(ROUTES.ui.arrangement) && r.request().method() === "PATCH",
    );
    await page.getByRole("menuitemradio", { name: label, exact: true }).click();
    expect((await saved).ok()).toBeTruthy();
  };
  await choose("Database");
  await expect(card(page, "auth").locator('[data-subject="database"]')).toBeVisible();
  await page.reload();
  await expect(item.locator('[data-subject="database"]')).toBeVisible();
  await item.click();
  await expect(page.locator('.sess-title [data-subject="database"]')).toBeVisible();
  await page.goBack();
  await choose("Harness mark");
  await expect(item.locator(".glyph")).toBeVisible();
  await choose("Automatic");
  await expect(item.locator('[data-subject="lock"]')).toBeVisible();
});

test("keyboard selection reaches every curated icon and updates the split header", async ({ page, receiver }) => {
  await open(page, receiver);
  const item = row(page, "auth");
  await item.focus();
  await page.keyboard.press("Shift+F10");
  const icons = page.getByRole("menuitem", { name: "Icon", exact: true });
  await expect(icons).toBeVisible();
  await page.keyboard.press("i");
  await expect(icons).toBeFocused();
  await icons.press("ArrowRight");
  await expect(page.locator(".menu-label .session-icon")).toHaveCount(26);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(item.locator('[data-subject="mic"]')).toBeVisible();
  await item.click({ modifiers: ["Shift"] });
  await expect(page.locator('.panel-head [data-subject="mic"]')).toBeVisible();
});

test.describe("390px phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("a long press in the drawer opens the icon choices", async ({ page, receiver }) => {
    await open(page, receiver);
    await page.locator("[data-drawer-toggle]").tap();
    const item = row(page, "auth");
    await expect(page.getByRole("dialog", { name: "Sessions", exact: true })).toBeFocused();
    await item.evaluate((el) => {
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
    await item.dispatchEvent("pointerup", { pointerType: "touch", pointerId: 7 });
    await item.dispatchEvent("click");
    await page.getByRole("menuitem", { name: "Icon", exact: true }).tap();
    await page.getByRole("menuitemradio", { name: "Database", exact: true }).tap();
    await expect(item.locator('[data-subject="database"]')).toBeVisible();
  });

  test("the phone board, drawer and Display use the same icon setting", async ({ page, receiver }) => {
    await open(page, receiver);
    await checkAlignment(page);
    await capture(page, "mobile-390-on");
    await page.locator("[data-drawer-toggle]").tap();
    await expect(row(page, "auth").locator('.stree-lamp [data-outcome="merged"] svg')).toHaveAttribute("width", "12");
    await page.getByRole("button", { name: "Close sessions" }).tap();
    await page.getByRole("button", { name: "More", exact: true }).tap();
    await page
      .getByRole("dialog", { name: "More" })
      .getByRole("button", { name: /Display/ })
      .tap();
    await page.getByRole("switch", { name: "Contextual icons" }).tap();
    await expect(card(page, "auth").locator(".session-icon")).toHaveCount(0);
  });
});
