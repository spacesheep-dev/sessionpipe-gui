// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// Owned by: search-ui. Session search end to end (SEARCH-SPEC.md §8.7): typing shows one
// row per session with the engine's marks, instant and still; ⏎ opens it the way Settings
// says, ⇧⏎ the other way, ⌘⏎ beside in the background and Space as a peek; ⌘K's In transcripts
// section and its Search-all row; the history transcript's find bar stepping "2 of N";
// the row menu; the phone. The demo's own sessions answer the live parts; the history
// transcript runs on the mock (`?mock=1`), which ships in every build, so it needs no
// history home on the server.
import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { EVENTS, INFO, openPage, openSessionsUnchosen, tier1Batch, ulid } from "./helpers.js";

const rows = (page: Page) => page.locator("ol.sx-list a.sx-row");
const field = (page: Page) => page.getByRole("combobox", { name: /Search prompts, replies and tool calls/ });

const rail = (page: Page, name: string) => page.locator(`nav.rail a[data-nav='${name}']`);
const focusedTag = (page: Page) => page.evaluate(() => document.activeElement?.tagName);
const selected = (page: Page) =>
  field(page).evaluate((el) => {
    const i = el as HTMLInputElement;
    return i.value.slice(i.selectionStart ?? 0, i.selectionEnd ?? 0);
  });

/** Search's code is in before a test goes there: the page is opened once and left by a link
 *  of the sidebar (no reload). A page whose code is still on its way mounts a commit late,
 *  after the shell has moved focus, and its field would have the focus by that luck alone. */
async function warmSearch(page: Page, then: "board" | "review"): Promise<void> {
  await openPage(page, "/search");
  await expect(field(page)).toBeFocused();
  await rail(page, then).click();
  await expect(page.locator("main#main")).toBeFocused();
}

/** A word no other session on the receiver has: letters only, so it is one token. */
const rareWord = () =>
  `zx${randomUUID()
    .replace(/-/g, "")
    .slice(0, 10)
    .replace(/\d/g, (d) => "ghijklmnop"[Number(d)]!)}`;

/** A live session of its own whose last turn's reply says `reply`, after `earlier` turns
 *  that say nothing of it: the hit is a row of its timeline (that transcript's seq), and its
 *  title and prompts do not say the reply's words. */
async function postReplySession(request: APIRequestContext, title: string, reply: string, earlier = 0): Promise<void> {
  const { sinkToken } = (await (await request.get(INFO)).json()) as { sinkToken: string };
  const batch = tier1Batch({ title });
  for (const e of batch.events) e.tier = 3;
  const last = batch.events[batch.events.length - 1]!;
  let at = Date.parse(String(last.time));
  let seq = batch.events.length;
  const said = (turn: number, assistant: string) => {
    at += 1000;
    return {
      ...last,
      id: ulid(at),
      type: "turn.transcript",
      time: new Date(at).toISOString(),
      session: { ...(last.session as Record<string, unknown>), seq: seq++ },
      data: { turn, user: "Look at the retries.", assistant },
    };
  };
  const turns = Array.from({ length: earlier }, (_, n) => said(n + 1, "Looking."));
  const res = await request.post(EVENTS, {
    headers: { "content-type": "application/json", authorization: `Bearer ${sinkToken}`, "sessionpipe-protocol": "1" },
    data: { events: [...batch.events, ...turns, said(earlier + 1, reply)] },
  });
  expect(res.status(), await res.text()).toBe(202);
}

/** Types into the field the way a person does, one key at a time. */
async function typeQuery(page: Page, q: string): Promise<void> {
  await field(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(q, { delay: 25 });
}

test.describe("search", () => {
  test("typing shows one row per session with the engine's marks, the result line and the URL", async ({ page }) => {
    await openPage(page, "/search");
    await expect(page.getByRole("heading", { name: "Search every session" })).toBeVisible();
    await expect(field(page)).toBeFocused();
    await typeQuery(page, "webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    // One row per session: no key twice.
    const keys = await rows(page).evaluateAll((els) => els.map((el) => el.getAttribute("data-key")));
    expect(new Set(keys).size).toBe(keys.length);
    // The marks are the text's own ink at 600, never a fill.
    const mark = rows(page).first().locator("mark.sx-mark").first();
    await expect(mark).toHaveText(/webhook/i);
    expect(await mark.evaluate((el) => getComputedStyle(el).backgroundColor)).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    expect(await mark.evaluate((el) => getComputedStyle(el).fontWeight)).toBe("600");
    await expect(page.locator(".sx-resline")).toHaveText(/^[\d,]+\+? sessions? · [\d.]+ ms$/);
    // The URL is the search (replaced, not pushed, per keystroke).
    await expect.poll(() => page.evaluate(() => location.search)).toBe("?q=webhook");
    // A filter chip edits the same text.
    await page.getByRole("combobox", { name: "Date" }).click();
    await page.getByRole("option", { name: "Past 7 days" }).click();
    await expect(field(page)).toHaveValue("webhook since:7d");
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(field(page)).toHaveValue("webhook");
  });

  test("history off with its index still on disk says so, not that the index needs rebuilding", async ({ page }) => {
    // The demo's own index moves while the test runs: its `searchIndex` frames are dropped,
    // so the stubbed status below is the one the page shows.
    await page.addInitScript(() => {
      const add = EventSource.prototype.addEventListener;
      EventSource.prototype.addEventListener = function (this: EventSource, type: string, ...rest: unknown[]) {
        if (type === "searchIndex") return;
        return (add as (...a: unknown[]) => void).call(this, type, ...rest);
      } as typeof add;
    });
    await page.route("**/api/ui/search/status", (route) =>
      route.fulfill({
        json: {
          state: "error",
          sessions: 3,
          messages: 9,
          bytes: 0,
          history: false,
          sources: [],
          error:
            "History search is off, but its index is still on disk: it could not be deleted (EPERM). It is tried again each time the indexer starts, and on Rebuild.",
          historyLeft: true,
          local: true,
        },
      }),
    );
    await openPage(page, "/search");
    const line = page.locator(".sx-status").first();
    await expect(line).toContainText(
      "History search is off, but its index could not be deleted. Rebuild, or restarting the app, tries again.",
    );
    await expect(line).not.toContainText("needs rebuilding");
    await expect(line.getByRole("button", { name: "Rebuild", exact: true })).toBeVisible();
  });

  test("a word nothing has gives the no-result state, and Clear search goes back to idle", async ({ page }) => {
    await openPage(page, "/search?q=zzqqxxnothing");
    await expect(page.getByRole("heading", { name: "No sessions match “zzqqxxnothing”" })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(field(page)).toHaveValue("");
    await expect(page.getByRole("heading", { name: "Search every session" })).toBeVisible();
    // An unknown key is searched as text, and the page says so.
    await typeQuery(page, "foo:bar");
    await expect(page.locator(".sx-note")).toContainText("“foo:” isn't a filter");
  });

  test("⏎ opens the way Settings says, beside on a computer that has not chosen; ⇧⏎ the page, and Back returns; ⌘⏎ beside keeping focus", async ({
    page,
  }) => {
    await openSessionsUnchosen(page);
    const panel = page.locator("aside.panel");
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    await field(page).focus();
    await page.keyboard.press("Enter");
    await expect(panel).toHaveClass(/panel--open/);
    await expect(page).toHaveURL(/\/search\?q=webhook&s=/);

    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    await field(page).focus();
    await page.keyboard.press("Shift+Enter");
    await expect(page).toHaveURL(/\/s\/[^/]+\/[^?#]+/);
    await page.goBack();
    await expect(page).toHaveURL(/\/search\?q=webhook/);
    await expect(rows(page).first()).toBeVisible();

    await field(page).focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(panel).toHaveClass(/panel--open/);
    // Focus stayed on the results' field: the next key still types.
    await expect(field(page)).toBeFocused();
  });

  test("with As a page chosen ⏎ opens the page and ⇧⏎ beside", async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem(
        "sessionpipe-gui.settings",
        JSON.stringify({ mode: "advanced", openSessions: "page", v: 2 }),
      ),
    );
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    await field(page).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/s\/[^/]+\/[^?#]+/);
    await page.goBack();
    await expect(page).toHaveURL(/\/search\?q=webhook/);
    await expect(rows(page).first()).toBeVisible();
    await field(page).focus();
    await page.keyboard.press("Shift+Enter");
    await expect(page.locator("aside.panel")).toHaveClass(/panel--open/);
  });

  test("two plain clicks one after the other: each opens beside on its own hit, the second in the first's place", async ({
    page,
    request,
  }) => {
    // Two live sessions of the test's own whose one hit is in a reply, a row of the timeline
    // of its own (a history-only row names no turn), at two different seqs: a word other
    // sessions on this receiver do not say, so theirs never crowd the list.
    const word = rareWord();
    await postReplySession(request, "Two clicks, first", `The retries now back off; see ${word} in the log.`);
    await postReplySession(request, "Two clicks, second", `Checked ${word} again: the backoff holds.`, 1);
    // The index has both before the page asks (a page shows what it found, then offers New
    // matches; it does not change its rows under the pointer).
    await expect
      .poll(async () => {
        const r = await request.get(`/api/ui/search/sessions?q=${word}&sort=best&live=1&limit=30`);
        return ((await r.json()) as { sessions?: unknown[] }).sessions?.length ?? 0;
      })
      .toBe(2);
    await openSessionsUnchosen(page);
    await openPage(page, `/search?q=${word}`);
    await expect(rows(page)).toHaveCount(2, { timeout: 30_000 });
    const hits: { i: number; seq: string }[] = [];
    for (let i = 0; i < (await rows(page).count()) && hits.length < 2; i++) {
      const row = rows(page).nth(i);
      const seq = /#seq-(\d+)$/.exec((await row.getAttribute("href")) ?? "")?.[1];
      if (seq && (await row.locator('.sx-hit[data-field="reply"]').count()) > 0) hits.push({ i, seq });
    }
    expect(hits).toHaveLength(2);
    expect(hits[0]!.seq).not.toBe(hits[1]!.seq);
    const body = page.locator("aside.panel .panel-body:not(.panel-body--off)");
    for (const { i, seq } of hits) {
      await rows(page).nth(i).click();
      await expect(page.locator("aside.panel")).toHaveClass(/panel--open/);
      await expect(body.locator(`[data-seq="${seq}"]`)).toHaveClass(/is-target/);
      // The hash was the tab's, not the page's: the address keeps none.
      expect(new URL(page.url()).hash).toBe("");
    }
    // The preview tab was replaced, not added to.
    await expect(page.locator("aside.panel .panel-body")).toHaveCount(1);
  });

  test("j/k walk the rows, ⌘C copies the resume line, Space peeks beside with focus kept, `.` opens the row menu", async ({
    page,
  }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    // ↓ in the field walks the rows (the field keeps focus); Tab goes to the one under the
    // cursor; in the list, j/k do.
    const many = (await rows(page).count()) > 1;
    await field(page).focus();
    await page.keyboard.press("ArrowDown");
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(rows(page).nth(many ? 1 : 0)).toBeFocused();
    if (many) {
      await page.keyboard.press("k");
      await expect(rows(page).first()).toBeFocused();
      await page.keyboard.press("j");
      await expect(rows(page).nth(1)).toHaveAttribute("aria-current", "true");
      await page.keyboard.press("k");
    }
    await expect(rows(page).first()).toHaveAttribute("aria-current", "true");
    // ⌘C on the row: its resume line (its ID where the agent has none), and the row keeps the focus.
    const id = ((await rows(page).first().getAttribute("data-key")) ?? "").replace(/^[^:]*:/, "");
    await page.keyboard.press("ControlOrMeta+c");
    await expect(page.getByText(/^Copied (resume command|session ID|conversation ID)$/)).toBeVisible();
    expect(id).not.toBe("");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(id);
    await expect(rows(page).first()).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator("aside.panel")).toHaveClass(/panel--open/);
    await expect(rows(page).first()).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator("aside.panel")).not.toHaveClass(/panel--open/);
    await page.keyboard.press(".");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /^Open/ }).first()).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /Copy (resume command|session ID|conversation ID)/ }).first(),
    ).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Find in this session…" })).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("Tab completes a filter's name first; with rows it goes to the one under the cursor, the list's one tab stop; with none it is the browser's own", async ({
    page,
  }) => {
    await openPage(page, "/search");
    // A filter's name the caret ends: Tab completes it, and the field keeps the focus.
    await typeQuery(page, "ag");
    await expect(page.getByRole("listbox", { name: "Filters" })).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(field(page)).toHaveValue("agent:");
    await expect(field(page)).toBeFocused();
    // No rows: Tab is the browser's own (the next control), never nowhere.
    await typeQuery(page, "zzqqxxnothing");
    await expect(page.getByRole("heading", { name: "No sessions match “zzqqxxnothing”" })).toBeVisible({
      timeout: 15_000,
    });
    await page.keyboard.press("Tab");
    await expect(field(page)).not.toBeFocused();
    expect(await focusedTag(page)).not.toBe("BODY");
    // Rows: one tab stop in the list, the row under the cursor, and Tab goes to it. The
    // page is opened on its query, so its rows are one answer's and no other is on its way
    // (a typed word's last answer can land after its rows show, and resets the cursor).
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    await expect(field(page)).toBeFocused();
    const stop = page.locator("ol.sx-list a.sx-row[tabindex='0']");
    await expect(stop).toHaveCount(1);
    await expect(stop).toHaveAttribute("aria-current", "true");
    await expect(rows(page).first()).toHaveAttribute("tabindex", "0");
    await page.keyboard.press("Tab");
    await expect(rows(page).first()).toBeFocused();
    // ⇧Tab is the browser's own too, back through the page's controls (not out to the
    // sidebar), and Tab from there comes into the list at the same row.
    await page.keyboard.press("Shift+Tab");
    expect(
      await page.evaluate(() => {
        const a = document.activeElement;
        return !!a?.closest(".page.sx") && !a.closest("ol.sx-list");
      }),
    ).toBe(true);
    await page.keyboard.press("Tab");
    await expect(rows(page).first()).toBeFocused();
    // The stop follows the cursor.
    if ((await rows(page).count()) > 1) {
      await page.keyboard.press("j");
      await expect(rows(page).nth(1)).toBeFocused();
      await expect(stop).toHaveCount(1);
      await expect(rows(page).nth(1)).toHaveAttribute("tabindex", "0");
    }
  });

  test("from a row, Esc and the sidebar's Search go back to the field with its text selected; from Sort, j lands on the row under the cursor", async ({
    page,
  }) => {
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    await field(page).focus();
    await page.keyboard.press("Tab");
    await expect(rows(page).first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(field(page)).toBeFocused();
    expect(await selected(page)).toBe("webhook");
    // Focus elsewhere on the page: the first j is the top hit, not the one after it.
    await page.getByRole("radio", { name: "Best match" }).focus();
    await page.keyboard.press("j");
    await expect(rows(page).first()).toBeFocused();
    await expect(rows(page).first()).toHaveAttribute("aria-current", "true");
    // Search clicked while already on Search: no route change, the page's own handler.
    await rail(page, "search").click();
    await expect(field(page)).toBeFocused();
    expect(await selected(page)).toBe("webhook");
  });

  test("Esc on a row closes the panel beside first, then goes to the field, in an engine with no checkVisibility too", async ({
    page,
  }) => {
    // WebKit before 17.4 (macOS 13's): what is drawn is read from the box and `visibility`.
    await page.addInitScript(() => {
      delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
    });
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => typeof document.body.checkVisibility)).toBe("undefined");
    // Beside, the focus kept here; then the row.
    await field(page).focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page.locator("aside.panel")).toHaveClass(/panel--open/);
    await page.keyboard.press("Tab");
    await expect(rows(page).first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("aside.panel")).not.toHaveClass(/panel--open/);
    await expect(rows(page).first()).toBeFocused();
    // Slid out, the panel keeps its Close in the page, hidden: nothing is open now.
    await expect(page.locator("aside.panel")).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(field(page)).toBeFocused();
    expect(await selected(page)).toBe("webhook");
  });

  test("g / and the Board's Search every session land in the field: typed letters are the query, not shortcuts", async ({
    page,
  }) => {
    await warmSearch(page, "board");
    const theme = () => page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    const before = await theme();
    await page.keyboard.press("g");
    await page.keyboard.press("/");
    await expect(page).toHaveURL(/\/search$/);
    // c is New session, t the appearance, l the lens: here they are letters.
    await page.keyboard.type("cache", { delay: 25 });
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue("cache");
    await expect(page.locator("[data-new-session]")).toHaveCount(0);
    expect(await theme()).toBe(before);
    // The Board's own way in, from a filter nothing on it matches.
    await rail(page, "board").click();
    await page.locator("input[data-search]").fill("zzqqxxnothing");
    await page.getByRole("button", { name: "Search every session for “zzqqxxnothing”" }).click();
    await expect(page).toHaveURL(/\/search\?q=zzqqxxnothing$/);
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveValue("zzqqxxnothing");
  });

  test("a row is its best moment: one line, the count of the rest at its right under the time, no event names", async ({
    page,
  }) => {
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    // One moment per row, never a second.
    const counts = await rows(page).evaluateAll((els) => els.map((el) => el.querySelectorAll(".sx-hit").length));
    expect(counts.every((n) => n <= 1)).toBe(true);
    expect(counts.filter((n) => n === 1).length).toBeGreaterThan(0);
    // "N more matches" is plain text on the moment's line, in the right-hand column under
    // the time: its right edge is the time's, its line the moment's.
    const row = rows(page)
      .filter({ has: page.locator(".sx-more") })
      .first();
    await expect(row.locator(".sx-more")).toHaveText(/^(1 more match|[\d,]+ more matches)$/);
    const [more, when, hit] = await Promise.all(
      [".sx-more", ".sx-when", ".sx-hit"].map(async (s) => (await row.locator(s).boundingBox())!),
    );
    expect(Math.abs(more!.x + more!.width - (when!.x + when!.width))).toBeLessThan(1);
    expect(more!.y).toBeGreaterThan(when!.y + when!.height - 1);
    expect(Math.abs(more!.y + more!.height / 2 - (hit!.y + hit!.height / 2))).toBeLessThan(4);
    expect(await row.locator(".sx-more").evaluate((el) => getComputedStyle(el).cursor)).not.toBe("pointer");
    // Three lines a row: about eleven fit in a 1440 × 900 window.
    const tall = (await rows(page).first().boundingBox())!.height;
    expect(tall).toBeLessThan(80);
    // A files.changed line is drawn as the Edit line is: its verb, then the paths.
    await typeQuery(page, "changed in:tool");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".sx-list .sx-verb", { hasText: /^Changed$/ }).first()).toBeVisible();
    await expect(page.locator(".sx-list")).not.toContainText("files.changed");
    await expect(page.locator(".sx-list .sx-snip").first()).not.toHaveText(/^…?Changed /);
  });

  test("the row's right-click menu offers open, copy and narrow", async ({ page }) => {
    await openPage(page, "/search?q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 30_000 });
    // On its title: the row's moment has a menu of its own.
    await rows(page).first().locator(".sx-title").click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "Open beside" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /^More from / }).first()).toBeVisible();
  });

  test("a narrow window with a mouse has the phone's field as before: no Cancel, the clear button its own 22", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 700, height: 800 });
    await page.goto("/search?mock=1&q=webhook");
    await expect(page.locator(".sx--phone .sx-phonefield")).toBeVisible();
    const f = field(page);
    await f.click();
    await expect(f).toBeFocused();
    await expect(page.locator(".sx-cancel")).toHaveCount(0);
    const clear = page.getByRole("button", { name: "Clear the field" });
    const target = await clear.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const takes = (x: number, y: number) => {
        const t = document.elementFromPoint(x, y);
        return !!t && el.contains(t);
      };
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return { size: [r.width, r.height], beside: takes(cx + 15, cy) || takes(cx, cy + 15) };
    });
    expect(target).toEqual({ size: [22, 22], beside: false });
  });

  test("⌘K finds what was said under In transcripts, and ⌘↵ searches all sessions", async ({ page }) => {
    await warmSearch(page, "board");
    await page.keyboard.press("ControlOrMeta+k");
    const pal = page.getByRole("dialog", { name: "Command palette" });
    await expect(pal).toBeVisible();
    await page.keyboard.type("webhook");
    await expect(pal.locator(".pal-section", { hasText: "In transcripts" })).toBeVisible({ timeout: 15_000 });
    await expect(pal.getByRole("option", { name: "Search every session for “webhook”" })).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page).toHaveURL(/\/search\?q=webhook$/);
    await expect(field(page)).toHaveValue("webhook");
    await expect(field(page)).toBeFocused();
  });

  test("Review's `/` goes to Search; ⌘⇧F from anywhere opens it focused", async ({ page }) => {
    await warmSearch(page, "review");
    await expect(page.getByRole("tab", { name: "Files" })).toBeVisible();
    await page.keyboard.press("/");
    await expect(page).toHaveURL(/\/search$/);
    await expect(field(page)).toBeFocused();
    await openPage(page, "/inbox");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page).toHaveURL(/\/search$/);
    await expect(field(page)).toBeFocused();
  });

  test("first paint under 100 ms per keystroke (p95 of 50 queries) and nothing shifts while typing", async ({
    page,
  }) => {
    await openPage(page, "/search");
    await page.evaluate(() => {
      const w = window as unknown as { __cls: number; __clsAll: number };
      w.__cls = 0;
      w.__clsAll = 0;
      new PerformanceObserver((l) => {
        for (const e of l.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
          w.__clsAll += e.value;
          if (!e.hadRecentInput) w.__cls += e.value;
        }
      }).observe({ type: "layout-shift", buffered: false });
    });
    const words = ["webhook", "retry", "stripe", "cache", "test", "deploy", "focus", "token", "build", "queue"];
    const queries: string[] = [];
    for (let i = 0; i < 50; i++)
      queries.push(`${words[i % words.length]}${i >= 10 ? ` ${words[(i * 3) % 10]!.slice(0, 3)}` : ""}`);
    await field(page).click();
    for (const q of queries) {
      const before = await page.evaluate(
        () => (window as unknown as { __spSearchPaints: number[] }).__spSearchPaints.length,
      );
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(q, { delay: 0 });
      await page.waitForFunction(
        (n) => (window as unknown as { __spSearchPaints: number[] }).__spSearchPaints.length > n,
        before,
      );
    }
    const paints = await page.evaluate(() => (window as unknown as { __spSearchPaints: number[] }).__spSearchPaints);
    const sorted = [...paints].sort((a, b) => a - b);
    const p = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
    test.info().annotations.push({
      type: "search-paint",
      description: `n=${paints.length} p50=${p(0.5)}ms p95=${p(0.95)}ms max=${sorted.at(-1)}ms cls=${cls.toFixed(4)}`,
    });
    console.log(`search keystroke→paint n=${paints.length} p50=${p(0.5)} p95=${p(0.95)} cls=${cls}`);
    expect(p(0.95)).toBeLessThan(100);
    expect(cls).toBe(0);
  });
});

test.describe("search: the history transcript (mock)", () => {
  test("opens at the hit with the find bar, steps 2 of N with ⌘G, and offers the resume line", async ({ page }) => {
    await page.goto("/search?mock=1&q=webhook%20409");
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    await field(page).focus();
    await page.keyboard.press("Enter");
    const find = page.getByRole("search", { name: "Find in this session" });
    await expect(find).toBeVisible();
    await expect(find.getByRole("searchbox")).toHaveValue("webhook 409");
    await expect(find.locator(".hx-count")).toHaveText(/^1 of \d+$/);
    await page.keyboard.press("ControlOrMeta+g");
    await expect(find.locator(".hx-count")).toHaveText(/^2 of \d+$/);
    await page.keyboard.press("ControlOrMeta+Shift+g");
    await expect(find.locator(".hx-count")).toHaveText(/^1 of \d+$/);
    // The current hit has the selection fill; the others the text's own ink.
    await expect(page.locator(".hx-current mark.sx-mark").first()).toBeVisible();
    await expect(page.locator(".hx-foot")).toContainText("Resume it in a terminal:");
    await expect(page.locator(".hx-foot code")).toHaveText(/claude --resume /);
    await find.getByRole("button", { name: "Done" }).click();
    await expect(find).toHaveCount(0);
  });

  test("⏎ opens the transcript at the moment the row shows", async ({ page }) => {
    await page.goto("/search?mock=1&q=webhook%20409");
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    const shown = ((await rows(page).first().locator(".sx-snip").textContent()) ?? "").replace(/^…|…$/g, "").trim();
    expect(shown).not.toBe("");
    await field(page).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("search", { name: "Find in this session" })).toBeVisible();
    await expect(page.locator(".hx-msg[data-current]")).toContainText(shown.slice(0, 40));
  });
});

test.describe("search: the phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("Search is a tab, the field is full width, rows clamp, nothing scrolls sideways", async ({ page }) => {
    await page.goto("/?mock=1");
    const bar = page.locator("nav.tabbar");
    await expect(bar.getByRole("link", { name: "Search" })).toBeVisible();
    await bar.getByRole("link", { name: "Search" }).click();
    await expect(page).toHaveURL(/\/search/);
    const f = field(page);
    await f.fill("webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    // The field's row is the page's width (the field shares it with Cancel while in use).
    const box = (await page.locator(".sx-fieldwrap").boundingBox())!;
    expect(box.width).toBeGreaterThan(300);
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
    // One moment per row.
    const shown = await rows(page)
      .first()
      .locator(".sx-hit")
      .evaluateAll((els) => els.filter((el) => getComputedStyle(el).display !== "none").length);
    expect(shown).toBe(1);
    // Tapping a history row pushes its transcript (a live session's row opens its live page,
    // and the mock's live sessions now mention webhooks too). The row says "this Mac's
    // history" on a Mac and "this machine's history" elsewhere (words.ts macWord), so the
    // filter takes either: CI's Chromium is Linux.
    await rows(page)
      .filter({ hasText: /this (Mac|machine)'s history/ })
      .first()
      .tap();
    await expect(page.getByRole("search", { name: "Find in this session" })).toBeVisible();
    // With the tab bar hidden on compact transcripts, .hx-foot sits flush at the viewport edge.
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--safe-bottom", "34px");
      window.scrollTo(0, 120);
    });
    await expect(page.locator(".hx-foot")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const f = document.querySelector(".hx-foot")!.getBoundingClientRect();
          const bottomHit = document.elementFromPoint(f.left + f.width / 2, window.innerHeight - 2);
          return {
            flush: f.bottom >= window.innerHeight - 0.5 && f.bottom <= window.innerHeight + 0.5,
            inFoot: !!bottomHit?.closest(".hx-foot"),
          };
        }),
      )
      .toEqual({ flush: true, inFoot: true });
  });

  test("Cancel beside the field while it is in use ends the search: the words, the keyboard, and the title and the filters back; the clear button takes a finger's 44", async ({
    page,
  }) => {
    // A folding phone's outer display: short enough that the keyboard folds the title away.
    await page.setViewportSize({ width: 466, height: 678 });
    // The keyboard as iOS raises it for the field, and lowers it when the field lets go:
    // lib/keyboardInset.ts reads it from the visual viewport, which a test cannot shrink.
    await page.addInitScript(() => {
      const kb = (on: boolean) => {
        const root = document.documentElement;
        if (on) {
          root.style.setProperty("--kb", "300px");
          root.setAttribute("data-kb", "");
        } else {
          root.style.removeProperty("--kb");
          root.removeAttribute("data-kb");
        }
      };
      document.addEventListener("focusin", (e) => kb(!!(e.target as Element).matches?.("input[data-search]")));
      document.addEventListener("focusout", () => kb(false));
    });
    await page.goto("/search?mock=1");
    const f = field(page);
    const cancel = page.getByRole("button", { name: "Cancel", exact: true });
    const title = page.locator(".sx--phone .bar-large");
    const filters = page.locator(".sx--phone .sx-filters");
    const row = page.locator(".sx-phonefield");
    await expect(f).toBeVisible();
    await expect(title).toBeVisible();
    await expect(cancel).toHaveCount(0);
    const was = (await row.boundingBox())!;
    const wide = (await page.locator(".sx-search").boundingBox())!;
    await f.tap();
    await f.pressSequentially("webhook");
    await expect(cancel).toBeVisible();
    await expect(title).toBeHidden();
    await expect(filters).toBeHidden();
    // The field gives Cancel its room in its own row: nothing under it moves.
    const box = (await f.locator("xpath=ancestor::label").boundingBox())!;
    const c = (await cancel.boundingBox())!;
    const now = (await row.boundingBox())!;
    expect(now.height).toBe(was.height);
    expect(box.width).toBeLessThan(wide.width);
    expect(box.x + box.width).toBeLessThan(c.x);
    expect(Math.abs(c.y + c.height / 2 - (box.y + box.height / 2))).toBeLessThan(1);
    expect(c.height).toBeGreaterThanOrEqual(44);
    // The clear button's glyph keeps its size; a finger anywhere in 44 by 44 round it lands.
    const clear = page.getByRole("button", { name: "Clear the field" });
    const target = await clear.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const glyph = el.querySelector("svg")!.getBoundingClientRect();
      const takes = (x: number, y: number) => {
        const t = document.elementFromPoint(x, y);
        return !!t && el.contains(t);
      };
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return {
        glyph: [glyph.width, glyph.height],
        across: takes(cx - 21.5, cy) && takes(cx + 21.5, cy),
        down: takes(cx, cy - 21.5) && takes(cx, cy + 21.5),
      };
    });
    expect(target).toEqual({ glyph: [14, 14], across: true, down: true });
    // Cancel: no words, the keyboard down, the focus on the page, the title and filters back.
    await cancel.tap();
    await expect(f).toHaveValue("");
    await expect(page.locator("main#main")).toBeFocused();
    await expect(page.locator("html")).not.toHaveAttribute("data-kb");
    await expect(cancel).toHaveCount(0);
    await expect(title).toBeVisible();
    await expect(filters).not.toHaveCSS("display", "none");
    await expect(page).not.toHaveURL(/q=/);
    // Words and no keyboard: Cancel stays while the field holds them, as on iOS.
    await f.tap();
    await f.fill("webhook");
    await f.blur();
    await expect(cancel).toBeVisible();
    await cancel.tap();
    await expect(f).toHaveValue("");
    await expect(cancel).toHaveCount(0);
  });

  test("at 320 wide a range of days keeps its two dates, Cancel and Apply inside its card", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/search?mock=1&q=webhook");
    await expect(rows(page).first()).toBeVisible({ timeout: 15_000 });
    await page.getByRole("combobox", { name: "Date" }).click();
    await page.getByRole("option", { name: "Custom range…" }).click();
    const card = page.getByRole("dialog", { name: "Custom range" });
    await expect(card.getByRole("button", { name: "Apply" })).toBeVisible();
    // Once it has come up whole: it grows as it arrives.
    await card.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    // The card is inside the window, and each part inside the card's own padding: a date
    // field is as wide as its column, not as wide as the engine would have a date be.
    const { ends, parts } = await card.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const pad = Number.parseFloat(getComputedStyle(el).paddingRight);
      return {
        ends: [box.left, innerWidth - box.right],
        parts: Array.from(el.querySelectorAll("input, button"), (part) => {
          const r = part.getBoundingClientRect();
          const name = part.textContent || part.closest("label")?.textContent || "";
          return { name, before: r.left - box.left - pad, after: box.right - pad - r.right };
        }),
      };
    });
    expect(ends).toEqual([8, 8]);
    expect(parts.map((part) => part.name)).toEqual(["From", "To", "Cancel", "Apply"]);
    for (const part of parts) {
      expect(part.before, part.name).toBeGreaterThanOrEqual(0);
      expect(part.after, part.name).toBeGreaterThanOrEqual(0);
    }
  });
});
