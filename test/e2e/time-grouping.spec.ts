// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { type App, createApp, ROUTES } from "../../server/app.js";
import type { ProtocolEvent } from "../../shared/api.js";
import { BUILTIN_SKINS } from "../../shared/skins-builtin.js";
import { Session, tempDir } from "../events.js";
import { bandOffenders, DUO, hitSize, insetsInit } from "./duo.js";

const test = base.extend<{ receiver: App }>({
  receiver: async ({ page }, use) => {
    const tmp = tempDir();
    const app = await createApp({ port: 0, host: "127.0.0.1", stateDir: tmp.dir, outbox: false, quiet: true });
    try {
      await page.addInitScript(() => localStorage.setItem("sessionpipe-gui.setup.seen", "1"));
      await use(app);
    } finally {
      await app.close();
      tmp.cleanup();
    }
  },
});

async function post(app: App, events: ProtocolEvent[]) {
  const res = await fetch(app.url + ROUTES.events, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sessionpipe-protocol": "1",
      authorization: `Bearer ${app.config().sinkToken}`,
    },
    body: JSON.stringify({ events }),
  });
  expect(res.status).toBe(202);
}

async function open(
  page: Page,
  app: App,
  options: {
    defaults?: boolean;
    more?: number;
    mode?: "simple" | "advanced";
    sidebarWidth?: number;
    scale?: number;
    skin?: string;
  } = {},
) {
  const events: ProtocolEvent[] = [];
  const now = new Date();
  const sessions = [0, 0, 1, 4, 9, 14, 40, ...Array<number>(options.more ?? 0).fill(4)].map((days, i) => {
    const date = new Date(now);
    date.setUTCDate(now.getUTCDate() - days);
    date.setUTCHours(0, 0, 0, 0);
    const s = new Session(`row-${i}`, "claude-code", date.getTime() + i * 10000);
    const session: Partial<ProtocolEvent["session"]> = {
      title: i === 6 ? "Ancient lighthouse" : `Task ${i}`,
      title_source: "custom",
      repo: "org/atlas",
      machine: i === 6 ? "archive" : "studio",
    };
    events.push(s.ev("session.started", { source: "startup" }, { session }));
    if (i === 0) {
      s.clock = Date.now() - 2000;
      events.push(s.ev("turn.started", { turn_id: "run" }, { session }));
    } else {
      events.push(
        s.ev("turn.started", { turn_id: "one" }, { session }),
        s.ev("turn.ended", { turn_id: "one", reason: "stop", ms: 1000 }, { session }),
      );
      if (i !== 5) events.push(s.ev("session.ended", { reason: "exit" }, { session }));
    }
    return s;
  });
  for (let i = 0; i < events.length; i += 24) await post(app, events.slice(i, i + 24));
  const patch = await page.request.patch(`${app.url}/api/ui/arrangement`, {
    data: {
      folders: [{ id: "f_core", name: "Core" }],
      inFolder: { "claude-code:row-1": "f_core" },
    },
  });
  expect(patch.ok()).toBeTruthy();
  await page.addInitScript(
    ({ settings, scale, skin }) => {
      if (!localStorage.getItem("sessionpipe-gui.settings"))
        localStorage.setItem("sessionpipe-gui.settings", JSON.stringify(settings));
      localStorage.setItem("sessionpipe-gui.textSize", String(scale));
      if (skin) localStorage.setItem("sessionpipe-gui.skin", JSON.stringify(skin));
    },
    {
      settings: {
        v: 2,
        mode: options.mode ?? "advanced",
        openSessions: "beside",
        sidebarWidth: options.sidebarWidth,
        ...(!options.defaults && { sidebarGroup: "time", boardGroup: "time" }),
      },
      scale: options.scale ?? 1,
      skin: BUILTIN_SKINS.find((s) => s.id === options.skin),
    },
  );
  await page.goto(app.url);
  await expect(page.locator(".board article.card").first()).toBeVisible();
  return sessions[5]!;
}

const board = (page: Page, id: string) => page.locator(`[data-board-time="${id}"]`);
const head = (page: Page, id: string) => page.locator(`[data-group-row="t:${id}"]`);
const row = (page: Page, i: number) => page.locator(`[data-tree-row="claude-code:row-${i}"]`);
const height = (el: Locator) => el.evaluate((n) => n.getBoundingClientRect().height);

async function checkStickyBackground(page: Page) {
  const week = head(page, "week");
  const header = page.locator(".stree-time-head").filter({ has: week });
  const transparent = "rgba(0, 0, 0, 0)";
  await expect(header).toHaveCSS("background-color", transparent);
  await header.evaluate((el) => {
    const list = el.closest(".stree-scroll")!;
    list.scrollTop += el.getBoundingClientRect().top - list.getBoundingClientRect().top + 54;
  });
  await expect
    .poll(() =>
      header.evaluate(
        (el) => el.getBoundingClientRect().top - el.closest(".stree-scroll")!.getBoundingClientRect().top,
      ),
    )
    .toBeCloseTo(0, 0);
  await expect(header).toHaveCSS("background-color", /^rgb\(/);
  await page.locator(".stree-scroll").evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(header).toHaveCSS("background-color", transparent);
}

test.describe("Time on desktop", () => {
  test.skip(({ isMobile }) => !!isMobile);
  test("both switchers respond while held, share folds, and follow Settings", async ({ page, receiver }) => {
    await open(page, receiver, { defaults: true });
    const sidebar = page.locator(".stree-group-menu");
    const toolbar = page.locator(".board-group-menu");
    await expect(sidebar).toBeInViewport();
    await expect(toolbar).toBeInViewport();
    await sidebar.click();
    await page.getByRole("menuitemradio", { name: "Time" }).click();
    await expect(head(page, "today")).toBeVisible();
    await expect(toolbar.locator(".filter-btn-text")).toBeVisible();
    await expect(toolbar).toHaveAccessibleName("Group sessions: Status");
    await toolbar.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(toolbar).toHaveAccessibleName("Group sessions: Time");
    await expect(page.locator(".group--done, .stree-folder-row, [data-tree-new-folder]")).toHaveCount(0);
    await page.getByRole("button", { name: "View options" }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Show done sessions" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(row(page, 1)).toHaveAccessibleName(/Core/);
    await expect(board(page, "today").locator("article.card")).toHaveCount(2);
    await head(page, "today").press("ArrowLeft");
    await expect(board(page, "today").locator(".group-toggle")).toHaveAttribute("aria-expanded", "false");
    await expect(board(page, "today").locator(".group-rolled-lamp")).toBeVisible();
    await head(page, "today").press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await expect(row(page, 0)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(head(page, "today")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(head(page, "today")).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Space");
    await expect(head(page, "today")).toHaveAttribute("aria-expanded", "true");
    await page.locator('nav.rail a[aria-label="Settings"]').click();
    const layout = page.getByRole("combobox", { name: "Session list" });
    await expect(layout).toHaveAttribute("data-value", "time");
    await layout.click();
    await page.locator('.sel-opt[data-value="project"]').click();
    await page.keyboard.press("Escape");
    await expect(sidebar).toHaveText("Projects");
    await sidebar.press("Space");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(head(page, "today")).toBeVisible();
  });

  for (const width of [1280, 1440])
    for (const mode of ["simple", "advanced"] as const) {
      test(`Board stays on one line beside a panel at ${width} in ${mode}`, async ({ page, receiver }) => {
        await page.setViewportSize({ width, height: width === 1280 ? 800 : 900 });
        await open(page, receiver, { mode, sidebarWidth: width === 1280 ? 236 : 288 });
        await board(page, "today").locator(".card-link").first().click();
        await expect(page.locator("aside.panel--open")).toBeVisible();
        const bar = page.locator(".board > .bar");
        await expect(page.locator(".board-group-menu")).toBeInViewport();
        await expect(page.locator(".board-group-menu .filter-btn-text")).toBeHidden();
        await expect.poll(() => height(bar)).toBeLessThanOrEqual(49);
      });
    }

  test("filtered buckets cap matches at twenty until Show more", async ({ page, receiver }) => {
    await open(page, receiver, { more: 24 });
    const week = board(page, "week");
    const cards = week.locator("article.card");
    await week.locator(".group-toggle").click();
    const search = page.getByRole("searchbox", { name: "Filter sessions" });
    await search.fill("Task");
    await expect(week.locator(".group-toggle")).toHaveCount(0);
    await expect(cards).toHaveCount(20);
    await week.getByRole("button", { name: "Show 5 more" }).click();
    await expect(cards).toHaveCount(25);
    await week.getByRole("button", { name: "Show fewer" }).click();
    await expect(cards).toHaveCount(20);
    await search.clear();
    await expect(week.locator(".group-toggle")).toHaveAttribute("aria-expanded", "false");
  });

  test("search and a machine filter temporarily open Older", async ({ page, receiver }) => {
    await open(page, receiver);
    const old = board(page, "older");
    const search = page.getByRole("searchbox", { name: "Filter sessions" });
    await expect(old.locator(".group-toggle")).toHaveAttribute("aria-expanded", "false");
    await search.fill("lighthouse");
    await expect(old.locator("article.card")).toHaveCount(1);
    await expect(old.locator(".group-toggle")).toHaveCount(0);
    await search.fill("");
    await expect(old.locator(".group-toggle")).toHaveAttribute("aria-expanded", "false");
    await page.locator(".board .filter-btn:not(.board-group-menu)").first().click();
    await page.getByRole("menuitemradio", { name: "archive" }).click();
    await expect(old.locator("article.card")).toHaveCount(1);
    await expect(old.locator(".group-toggle")).toHaveCount(0);
    await page.getByRole("button", { name: "View options" }).click();
    await page.getByRole("menuitem", { name: "Clear filters" }).click();
    await expect(old.locator(".group-toggle")).toHaveAttribute("aria-expanded", "false");
  });

  test("a wake waits for the hand and moves the family once", async ({ page, receiver }) => {
    const sleeper = await open(page, receiver);
    await head(page, "month").click();
    await row(page, 5).hover();
    await expect(page.locator(".stree")).toHaveAttribute("data-held", "");
    sleeper.clock = Date.now() - 2000;
    await post(receiver, [sleeper.ev("turn.started", { turn_id: "wake" })]);
    await expect(board(page, "today").locator("article.card")).toHaveCount(3);
    await expect(row(page, 5)).toHaveAttribute("data-state", "working");
    await expect(head(page, "month")).toBeVisible();
    await page.locator(".board > .bar").click({ position: { x: 8, y: 12 } });
    await expect(head(page, "month")).toHaveCount(0);
    await expect(row(page, 5)).toHaveCount(1);
    await expect(page.locator(".stree-time").first().locator("[data-tree-row]")).toHaveCount(3);
  });

  test("a child wakes its open family without taking a row or changing the open rank", async ({ page, receiver }) => {
    const parent = await open(page, receiver);
    await head(page, "month").click();
    await row(page, 5).click();
    await expect(row(page, 5)).toHaveAttribute("data-open", "");
    await page.mouse.move(900, 400);
    const child = new Session("waking-child", "claude-code", Date.now() - 6000);
    const extra = { session: { parent_id: parent.id, machine: "studio" } };
    await post(receiver, [
      child.ev("session.started", { source: "startup" }, extra),
      child.ev("turn.started", { turn_id: "child" }, extra),
    ]);
    const today = page.locator(".stree-time").first();
    const titles = today.locator("[data-tree-row] .stree-title");
    await expect(head(page, "month")).toHaveCount(0);
    await expect(row(page, 5)).toHaveAttribute("data-rolled", "working");
    await expect(titles).toHaveText(["Task 0", /^Task 5/, "Task 1"]);
    await expect(board(page, "today").locator("article.card")).toHaveCount(3);
    await post(receiver, [
      child.ev(
        "attention.needed",
        { attention_id: "question", kind: "permission", tool: "Bash", message: "Run tests" },
        extra,
      ),
    ]);
    await expect(row(page, 5)).toHaveAttribute("data-rolled", "needs_you");
    await expect(titles).toHaveText(["Task 0", /^Task 5/, "Task 1"]);
    await expect(board(page, "today").locator(".card-title").first()).toHaveText("Task 5");
  });

  test("cursor and number shortcuts follow visible cards across folds", async ({ page, receiver }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    await open(page, receiver);
    await board(page, "today").locator(".group-toggle").click();
    await page.locator(".board > .bar").click({ position: { x: 8, y: 12 } });
    await page.keyboard.press("j");
    await expect(board(page, "yesterday").locator('article[aria-current="true"]')).toBeVisible();
    await page.keyboard.press("j");
    await expect(board(page, "week").locator('article[aria-current="true"]')).toBeVisible();
    await page.keyboard.press("ControlOrMeta+1");
    await expect(page.locator(".panel--open .panel-title")).toHaveText("Task 2");
  });

  test("bucket context menus fold and unfold their own section", async ({ page, receiver }) => {
    await open(page, receiver);
    const today = head(page, "today");
    await today.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Fold all", exact: true }).click();
    await expect(today).toHaveAttribute("aria-expanded", "false");
    await expect(head(page, "week")).toHaveAttribute("aria-expanded", "true");
    await today.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unfold all", exact: true }).click();
    await expect(today).toHaveAttribute("aria-expanded", "true");
  });

  test("long buckets expand independently, and sticky headings leave focused rows visible", async ({
    page,
    receiver,
  }) => {
    await page.setViewportSize({ width: 1440, height: 650 });
    await open(page, receiver, { more: 24 });
    const week = board(page, "week");
    await expect(week.locator("article.card")).toHaveCount(20);
    await week.getByText("Show 5 more").click();
    await expect(week.locator("article.card")).toHaveCount(25);
    await week.getByText("Show fewer").click();
    await checkStickyBackground(page);
    const tree = page.locator(".stree");
    await tree.getByText("Show 5 more").click();
    await head(page, "fortnight").focus();
    for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowUp");
    const sticky = head(page, "week");
    await expect
      .poll(() =>
        sticky.evaluate(
          (el) => el.getBoundingClientRect().top - el.closest(".stree-scroll")!.getBoundingClientRect().top,
        ),
      )
      .toBeCloseTo(0, 0);
    await expect(sticky).toHaveCSS("height", "28px");
    await expect(page.locator(".stree-scroll")).not.toHaveAttribute("data-more-above", "");
    await expect(page.locator(".stree-time-head").filter({ has: sticky })).toHaveCSS("background-color", /^rgb\(/);
    await expect
      .poll(() =>
        sticky.evaluate(
          (el) => document.activeElement!.getBoundingClientRect().top - el.getBoundingClientRect().bottom,
        ),
      )
      .toBeGreaterThanOrEqual(-1);
  });

  test("opening a search result reveals its folded shelf beyond row twenty", async ({ page, receiver }) => {
    await open(page, receiver, { more: 24 });
    await head(page, "week").click();
    const search = page.getByRole("searchbox", { name: "Filter sessions" });
    await search.fill("Task 3");
    await board(page, "week")
      .locator(".card-link")
      .filter({ has: page.getByText("Task 3", { exact: true }) })
      .last()
      .click();
    await expect(row(page, 3)).toHaveAttribute("data-open", "");
    await expect(row(page, 3)).toBeInViewport();
    await expect(head(page, "week")).toHaveAttribute("aria-expanded", "true");
  });

  test("a gap preserves the folder, nesting and pinning can be undone", async ({ page, receiver }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, receiver);
    const source = row(page, 1);
    const drag = async (to: Locator, edge = false) => {
      await source.hover({ position: { x: 50, y: 10 } });
      await page.mouse.down();
      await page.mouse.move(220, 260, { steps: 6 });
      await expect(page.locator(".stree-chip")).toBeVisible();
      const box = (await to.boundingBox())!;
      await page.mouse.move(box.x + 45, box.y + (edge ? 2 : box.height / 2), { steps: 10 });
      await page.mouse.up();
      await expect(page.locator(".stree-chip")).toHaveCount(0);
    };
    await drag(row(page, 2), true);
    await expect(source.locator(".stree-context")).toHaveText("Core");
    await drag(row(page, 2));
    await expect(page.getByText(/Moved under/).first()).toBeVisible();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(source.locator(".stree-context")).toHaveText("Core");
    await drag(page.locator('[data-zone="pin"]'));
    await expect(page.locator(".group--pinned article.card")).toHaveCount(1);
    await drag(row(page, 2), true);
    await expect(page.locator(".group--pinned")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator(".group--pinned article.card")).toHaveCount(1);
  });

  for (const skin of ["machined", "sessionpipe", "paper"])
    for (const colorScheme of ["light", "dark"] as const) {
      test(`accessible tags, counts and controls in ${skin} under ${colorScheme}`, async ({ page, receiver }) => {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await open(page, receiver, { skin });
        await expect(page.locator(".stree-context").first()).toBeVisible();
        await board(page, "today").locator(".card-link").last().click();
        await expect(row(page, 1)).toHaveAttribute("data-open", "");
        await page.mouse.move(0, 0);
        const result = await new AxeBuilder({ page })
          .include(".stree")
          .include(".board")
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([]);
      });
    }
});

test.describe("Time on Duo", () => {
  test.beforeEach(({ isMobile }, info) => test.skip(!isMobile || !info.project.name.startsWith("duo")));
  for (const [width, height] of [
    [951, 669],
    [669, 951],
  ] as const) {
    test(`@webkit ${width}x${height} keeps both lists inside the safe area`, async ({ page, receiver }) => {
      await page.setViewportSize({ width, height });
      await insetsInit(page.context(), DUO[`${width}x${height}`]!.insets);
      await open(page, receiver, { more: 20 });
      await expect(page.locator("html")).toHaveAttribute("data-size-class", "regular");
      await page.locator(".stree-group-menu").tap();
      await page.locator(".menu-sheet").getByRole("menuitemradio", { name: "Projects" }).tap();
      await expect(page.locator(".stree-project-row").first()).toBeVisible();
      await page.locator(".stree-group-menu").tap();
      await page.locator(".menu-sheet").getByRole("menuitemradio", { name: "Time" }).tap();
      await expect(head(page, "today")).toHaveCSS("height", "36px");
      await expect(row(page, 0)).toHaveCSS("height", "36px");
      await expect(page.locator('.stree-label[data-zone="sessions"]')).toHaveCSS("height", "28px");
      expect((await hitSize(page.locator(".stree-group-menu"))).height).toBeGreaterThanOrEqual(44);
      await expect(row(page, 1).locator(".stree-context")).toBeVisible({ visible: width > height });
      await checkStickyBackground(page);
      for (const end of [false, true]) {
        await page.evaluate((end) => {
          for (const el of document.querySelectorAll(".main,.stree-scroll")) el.scrollTop = end ? el.scrollHeight : 0;
        }, end);
        await expect.poll(() => bandOffenders(page)).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
      }
    });
  }
});

test.describe("Compact Time", () => {
  test.beforeEach(({ isMobile }, info) => test.skip(!isMobile || info.project.name !== "phone"));
  test("Settings changes the compact Board and preserves the project choice", async ({ page, receiver }) => {
    await open(page, receiver, { defaults: true });
    const choose = async (value: string) => {
      await page.goto(`${receiver.url}/settings`);
      await page.getByRole("dialog", { name: "Settings" }).getByRole("tab", { name: "General" }).click();
      const picker = page.getByRole("combobox", { name: "Session list" });
      await picker.click();
      await page.locator(`.sel-sheet .sel-opt[data-value="${value}"]`).click();
      await expect(picker).toHaveAttribute("data-value", value);
      await page.goto(receiver.url);
    };
    await choose("focus");
    await expect(page.locator(".board .stree-focus")).toBeVisible();
    await choose("time");
    await expect(board(page, "today")).toBeVisible();
    await page.locator(".board-view-bar .seg-opt", { hasText: "Organized" }).tap();
    await expect(page.locator(".board .stree-focus")).toBeVisible();
    await choose("project");
    await expect(page.locator(".board .stree-project-row").first()).toBeVisible();
    await expect(page.locator(".board .stree-focus")).toHaveCount(0);
  });

  for (const width of [320, 390, 466])
    for (const scale of [1, 1.25]) {
      test(`cards and controls at ${width}px, text scale ${scale}`, async ({ page, receiver }) => {
        await page.setViewportSize({ width, height: width === 466 ? 678 : 844 });
        if (width === 466) await insetsInit(page.context(), DUO["466x678"]!.insets);
        await open(page, receiver, { scale, more: 12 });
        const controls = page.locator(".board-view-bar .seg-opt");
        await expect(controls).toHaveText(["Status", "Organized", "Time"]);
        expect(await controls.evaluateAll((els) => new Set(els.map((el) => el.getBoundingClientRect().top)).size)).toBe(
          1,
        );
        expect(await controls.evaluateAll((els) => els.every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
        const today = board(page, "today");
        await expect(today.locator("article.card")).toHaveCount(2);
        const toggle = today.locator(".group-toggle");
        expect(await height(toggle)).toBeGreaterThanOrEqual(44);
        await toggle.click();
        await expect(toggle.locator(".group-count")).toHaveText("2");
        await expect(toggle.locator(".group-rolled-lamp")).toBeVisible();
        const week = board(page, "week");
        await week
          .locator("article.card")
          .nth(5)
          .evaluate((el) => el.scrollIntoView({ block: "start" }));
        await expect
          .poll(() =>
            week.evaluate(
              (el) =>
                el.querySelector("h2")!.getBoundingClientRect().top -
                document.querySelector(".board > .bar")!.getBoundingClientRect().bottom,
            ),
          )
          .toBeCloseTo(0, 0);
        await controls.nth(1).click();
        await expect(page.locator(".board .stree-project-row").first()).toBeVisible();
        await expect(page.locator(".board .stree-group-menu")).toHaveCount(0);
      });
    }
});
