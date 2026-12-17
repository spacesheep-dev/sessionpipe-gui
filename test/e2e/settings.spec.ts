// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// Settings: the Display popover in the sidebar (appearance, the two shipped skins, text
// size) and the settings window at /settings (the mode, the app-wide tier lens), each
// remembered per device.
import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { EVENTS, INFO, openBoard, openPage, sessionUrl, ulid } from "./helpers.js";

test.describe("quick settings", () => {
  test("skin and text size apply, and persist across a reload", async ({ page }) => {
    await openBoard(page);
    const trigger = page.locator("nav.rail button[aria-label='Quick settings']");
    await trigger.click();
    const pop = page.getByRole("dialog", { name: "Quick settings" });
    await expect(pop).toBeVisible();
    // The shipped skins first, in order, Machined on; Plain (the internal base) is never listed.
    await expect(pop.locator(".qs-theme[data-skin-source='builtin']")).toHaveText([/Machined/, /sessionpipe/, /Paper/]);
    await expect(pop.locator("[data-skin='plain']")).toHaveCount(0);
    await expect(pop.locator("[data-skin='machined']")).toHaveAttribute("aria-pressed", "true");

    await pop.locator("[data-skin='paper']").click();
    const root = page.locator("html");
    await expect(root).toHaveAttribute("data-theme", "light");
    await expect(root).toHaveAttribute("data-skin", "paper");
    const bg = await page.evaluate(() => document.documentElement.style.getPropertyValue("--bg"));
    expect(bg).toBe("#f5f4ef");
    // The body really paints with it (the token is used, not just set).
    const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bodyBg).toMatch(/^(oklch|color|rgb)/);
    // Appearance is the skin's while a single-scheme one is on.
    const appearance = pop.locator("fieldset.seg", { has: page.locator("legend", { hasText: "Appearance" }) });
    await expect(appearance).toHaveJSProperty("disabled", true);

    const before = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    // Four stops on one slider, small A to large A: the third is 110 %.
    const size = pop.getByRole("slider", { name: "Text size" });
    await size.fill("2");
    await expect(size).toHaveAttribute("aria-valuetext", "Large, 110 %");
    const after = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    expect(after / before).toBeCloseTo(1.1, 2);

    await page.reload();
    await expect(page.locator(".conn").first()).toHaveText("live", { timeout: 15_000 });
    await expect(root).toHaveAttribute("data-theme", "light");
    await expect(root).toHaveAttribute("data-skin", "paper");
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--bg"))).toBe("#f5f4ef");
    expect(
      (await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))) / before,
    ).toBeCloseTo(1.1, 2);

    // Back to sessionpipe: its own tokens, the appearance free again; Esc closes the popover.
    await trigger.click();
    await pop.locator("[data-skin='sessionpipe']").click();
    await expect(root).toHaveAttribute("data-skin", "sessionpipe");
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--bg"))).toBe("#ffffff");
    await expect(appearance).toHaveJSProperty("disabled", false);
    await pop.getByRole("slider", { name: "Text size" }).fill("1");
    await page.keyboard.press("Escape");
    await expect(pop).toHaveCount(0);
  });

  test("every skin the server lists is a row but Plain: built-ins, then the installed ones", async ({
    page,
    request,
  }) => {
    const listed = (await (await request.get("/api/ui/skins")).json()) as { skins: { id: string }[] };
    const skins = listed.skins.filter((s) => s.id !== "plain");
    await openBoard(page);
    await page.locator("nav.rail button[aria-label='Quick settings']").click();
    const pop = page.getByRole("dialog", { name: "Quick settings" });
    const rows = pop.locator(".qs-theme");
    await expect(rows).toHaveCount(skins.length);
    for (const s of skins) await expect(pop.locator(`[data-skin='${s.id}']`)).toBeVisible();
  });

  test("with a mouse, the popover stands beside the sidebar's foot, not in the middle as a touch card does", async ({
    page,
  }) => {
    await openBoard(page);
    await expect(page.locator("html")).not.toHaveAttribute("data-size-class", "regular");
    await page.locator("nav.rail button[aria-label='Quick settings']").click();
    const pop = page.getByRole("dialog", { name: "Quick settings" });
    await expect(pop).toBeVisible();
    // The icon rail, where its button is (the sessions column beside it is passed over).
    const rail = (await page.locator("nav.rail .rail-icons").boundingBox())!;
    const height = page.viewportSize()!.height;
    // Its rise ends where it stays: 8 px right of the rail, 12 px over the window's foot.
    await expect
      .poll(async () => {
        const b = (await pop.boundingBox())!;
        return [b.x, b.width, Math.round(b.y + b.height)];
      })
      .toEqual([rail.x + rail.width + 8, 260, height - 12]);
    await page.keyboard.press("Escape");
    await expect(pop).toHaveCount(0);
  });

  test("the popover ends in a row to the Settings window", async ({ page }) => {
    await openBoard(page);
    await page.locator("nav.rail button[aria-label='Quick settings']").click();
    await page.getByRole("dialog", { name: "Quick settings" }).locator("[data-nav='all-settings']").click();
    await expect(dialog(page)).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Quick settings" })).toHaveCount(0);
    await expect(page).toHaveURL(/\/\?settings$/);
  });
});

const dialog = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const mode = (page: Page, which: "Simple" | "Advanced") =>
  dialog(page)
    .locator("fieldset.seg", { has: page.locator("legend", { hasText: "Mode" }) })
    .locator("label.seg-opt", {
      hasText: which,
    });

test.describe("a device that has not chosen", () => {
  // No stored settings at all: Simple is the default; the dialog's General row says so.
  test.use({ storageState: { cookies: [], origins: [] } });
  test("starts in Simple mode, with the switch to Advanced one line away", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("sessionpipe-gui.setup.seen", "1"));
    await openBoard(page);
    await expect(page.locator("nav.rail a[data-nav='feed']")).toHaveCount(0);
    await expect(page.locator("article.card .card-foot")).toHaveCount(0);
    await openPage(page, "/settings");
    await expect(dialog(page).locator(".settings-row").first()).toContainText("Simple mode");
    await expect(dialog(page).locator(".settings-row").first()).toContainText("Switch to Advanced");
    await mode(page, "Advanced").click();
    await expect(page.locator("nav.rail a[data-nav='feed']")).toBeVisible();
    await page.reload();
    await expect(page.locator(".conn").first()).toHaveText("live", { timeout: 15_000 });
    await expect(page.locator("nav.rail a[data-nav='feed']")).toBeVisible();
  });
});

test.describe("settings dialog", () => {
  test("opens from the gear and at /settings, with its sections", async ({ page }) => {
    await openBoard(page);
    await page.locator("nav.rail a[aria-label='Settings']").click();
    await expect(dialog(page)).toBeVisible();
    await expect(page).toHaveURL(/\/\?settings$/);
    await expect(dialog(page).getByRole("tab", { selected: true })).toHaveText("General");
    for (const s of ["Tier lens", "Notifications", "Keyboard", "Views & skins", "Data", "About"]) {
      await dialog(page).getByRole("tab", { name: s }).click();
      await expect(dialog(page).getByRole("tabpanel")).toBeVisible();
    }
    // Data knows the receiver's storage; About its version.
    await dialog(page).getByRole("tab", { name: "Data" }).click();
    await expect(dialog(page).locator("[data-storage]")).toHaveText(/\d/);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);
    // Straight to a section by URL.
    await openPage(page, "/?settings=data");
    await expect(dialog(page).getByRole("tab", { selected: true })).toHaveText("Data");
  });

  // The spacesheep account is an option, so its Connect… is a row button like the others,
  // under a one-word heading and one sentence that says what it keeps, with its policy.
  test("Data: the spacesheep account is a quiet option, said in one sentence with its privacy policy", async ({
    page,
  }) => {
    await openPage(page, "/?settings=data");
    const d = dialog(page);
    const group = d.getByRole("region", { name: "spacesheep", exact: true });
    await expect(group.getByRole("heading", { name: "spacesheep", exact: true })).toBeVisible();
    await expect(group.getByText("Use a spacesheep account")).toBeVisible();
    await expect(group.getByText("which keeps them")).toBeVisible();
    await expect(d.getByText("not the default")).toHaveCount(0);
    await expect(group.getByRole("link", { name: "Privacy policy" })).toHaveAttribute(
      "href",
      "https://spacesheep.dev/privacy",
    );
    await expect(group.getByRole("button", { name: "Connect…" })).toBeVisible();
    await expect(d.locator(".btn--primary")).toHaveCount(0);
  });

  // In a browser the page is the receiver's: its version, what it is in one line, and
  // nothing about updates, which only the desktop app does for itself.
  test("About says the receiver's version and what this is, and nothing about updates", async ({ page, request }) => {
    const { version } = (await (await request.get("/api/ui/info")).json()) as { version: string };
    const asked: string[] = [];
    page.on("request", (r) => asked.push(new URL(r.url()).pathname));
    await openPage(page, "/settings?section=about");
    const pane = dialog(page).getByRole("tabpanel", { name: "About" });
    await expect(pane.getByRole("heading", { name: "sessionpipe gui" })).toBeVisible();
    await expect(pane.getByText(`Version ${version}`, { exact: true })).toBeVisible();
    await expect(pane.getByText("Every coding agent you run, on one board.")).toBeVisible();
    await expect(pane.locator(".about-foot")).toHaveText("Apache-2.0");
    await expect(pane.getByText(/update/i)).toHaveCount(0);
    await expect(pane.getByText(/ runs /)).toHaveCount(0);
    await expect(pane.getByRole("button")).toHaveCount(0);
    await expect(pane.getByRole("switch")).toHaveCount(0);
    await expect(pane.getByRole("link", { name: "Release notes" })).toBeVisible();
    expect(asked.filter((p) => p.startsWith("/api/ui/update"))).toEqual([]);
    // The sidebar's Settings button is plain: no update to mark.
    const settings = page.locator("nav.rail a[data-nav='settings']");
    await expect(settings).toHaveAttribute("aria-label", "Settings");
    await expect(settings.locator(".nav-dot")).toHaveCount(0);
  });

  test("Simple mode hides Feed and Review from the rail and the card footers, and persists", async ({ page }) => {
    // The counts are Advanced's "Show counts" (off by default): on, so Simple has some to hide.
    await page.addInitScript(() => localStorage.setItem("sessionpipe-gui.board.counts", "1"));
    await openBoard(page);
    await expect(page.locator("nav.rail a[data-nav='feed']")).toBeVisible();
    await expect(page.locator("article.card .card-foot").first()).toBeVisible();
    await openPage(page, "/settings");
    await mode(page, "Simple").click();
    await expect(page.locator("nav.rail a[data-nav='feed']")).toHaveCount(0);
    await expect(page.locator("nav.rail a[data-nav='review']")).toHaveCount(0);
    await expect(page.locator("nav.rail a[data-nav='inbox']")).toBeVisible();
    await expect(page.locator("article.card .card-foot")).toHaveCount(0);
    // The lens chip is gone with it.
    await expect(page.locator(".lens-chip")).toHaveCount(0);

    await page.reload();
    await expect(page.locator(".conn").first()).toHaveText("live", { timeout: 15_000 });
    await expect(page.locator("nav.rail a[data-nav='feed']")).toHaveCount(0);
    await expect(page.locator("article.card .card-foot")).toHaveCount(0);
    // Feed is still a page (⌘K and the URL reach it).
    await openPage(page, "/feed");
    await expect(page.locator(".page.feed")).toBeVisible();

    await openPage(page, "/settings");
    await mode(page, "Advanced").click();
    await expect(page.locator("nav.rail a[data-nav='feed']")).toBeVisible();
  });

  test("the rail's groups are set off by hairlines, its pages named by tooltips, and Settings' tabs are 13 px regular", async ({
    page,
  }) => {
    // The rows and the hairlines, in order, the views' own aside.
    const order = () =>
      page
        .locator("nav.rail .rail-nav > :is(a, hr)")
        .evaluateAll((els) =>
          els
            .map((el) => (el.tagName === "HR" ? "hr" : el.getAttribute("data-nav")))
            .filter((k) => !k?.startsWith("t:")),
        );
    await openBoard(page);
    expect((await order()).slice(0, 12)).toEqual([
      "board",
      "inbox",
      "search",
      "hr",
      "feed",
      "review",
      "hr",
      "workflows",
      "triggers",
      "skills",
      "machines",
      "hr",
    ]);
    await expect(page.locator("nav.rail a[data-nav='connect']")).toHaveCount(0);
    // Simple is Advanced less its middle group: no row stands alone between two lines.
    await page.evaluate(() => localStorage.setItem("sessionpipe-gui.settings", JSON.stringify({ mode: "simple" })));
    await openBoard(page);
    expect((await order()).slice(0, 9)).toEqual([
      "board",
      "inbox",
      "search",
      "hr",
      "workflows",
      "triggers",
      "skills",
      "machines",
      "hr",
    ]);
    // The icon rail: 20 px glyphs, each page named by its tooltip, its label kept for
    // assistive tech only.
    const type = await page.locator("nav.rail .rail-nav > a.nav-link").evaluateAll((els) =>
      els.map((el) => {
        const glyph = el.querySelector(".nav-glyph")!.getBoundingClientRect();
        const label = el.querySelector(".nav-label")!.getBoundingClientRect();
        return `${glyph.width}x${glyph.height} ${label.width} ${el.hasAttribute("data-tip")}`;
      }),
    );
    expect(new Set(type)).toEqual(new Set(["20x20 1 true"]));
    await expect(page.locator("nav.rail a[data-nav='board']")).toHaveAttribute("aria-current", "page");
    // So is the Settings window's section list.
    await openPage(page, "/settings");
    const tabs = await dialog(page)
      .getByRole("tab")
      .evaluateAll((els) => els.map((el) => `${getComputedStyle(el).fontSize} ${getComputedStyle(el).fontWeight}`));
    expect(new Set(tabs)).toEqual(new Set(["13px 400"]));
  });

  test("the lens chip picks from a menu; at lens 1 the board hides snippets and says so", async ({ page }) => {
    await openBoard(page);
    const chip = page.locator(".lens-chip-btn");
    const pick = async (name: RegExp) => {
      await chip.click();
      await page.getByRole("menuitemradio", { name }).click();
    };
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: All tiers");
    await expect(page.locator("article.card .card-text").first()).toBeVisible();
    await pick(/^Tier 0/);
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: Tier 0");
    await pick(/^Tier 1/);
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: Tier 1");
    await expect(page.locator("article.card .card-text")).toHaveCount(0);
    const note = page.locator("[data-lens-note]");
    await expect(note).toHaveText(/^Showing presence and actions · \d+ hidden/);
    // `l` steps through the tiers too.
    await page.keyboard.press("l");
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: Tier 2");
    await expect(page.locator("article.card .card-text").first()).toBeVisible();
    await pick(/^All tiers/);
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: All tiers");
  });

  test("the session page's lens and the board's chip stay in sync", async ({ page }) => {
    await openBoard(page);
    const chip = page.locator(".lens-chip-btn");
    await chip.click();
    await page.getByRole("menuitemradio", { name: /^Tier 1/ }).click();
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: Tier 1");
    await page.locator("article.card a.card-link").first().click();
    await expect(page.locator(".page.session")).toBeVisible();
    // A session page has its own lens line instead of the chip.
    await expect(chip).toHaveCount(0);
    const seg = page.locator(".lens fieldset.seg");
    await expect(seg.locator(".seg-on")).toHaveText("1");
    await expect(page.locator(".lens-hint")).toContainText("Actions");
    await seg.locator("label.seg-opt", { hasText: /^2$/ }).click();
    await page.goBack();
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: Tier 2");
    // Picked from the settings section as well.
    await openPage(page, "/settings?section=lens");
    await dialog(page).locator("label.seg-opt", { hasText: /^All$/ }).click();
    await page.keyboard.press("Escape");
    await expect(chip).toHaveAttribute("aria-label", "Tier lens: All tiers");
  });

  test("a view route has no lens chip and nothing covers the view's own controls", async ({ page }) => {
    await openPage(page, "/t/e2e-counter");
    await expect(page.locator(".lens-chip")).toHaveCount(0);
    const button = page.locator("[data-theme-id='e2e-counter'] button").first();
    await expect(button).toBeVisible();
    expect(
      await button.evaluate((el) => {
        const b = el.getBoundingClientRect();
        return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === el;
      }),
    ).toBe(true);
  });

  test("an unknown path says so, with a way to the board; /settings opens over the split panel", async ({ page }) => {
    await openPage(page, "/nothing-here");
    await expect(page.locator("[data-missing]")).toContainText("No page at /nothing-here");
    await expect(page.getByRole("link", { name: "Go to Board" })).toBeVisible();
    await openPage(page, "/");
    await expect(page.locator("section.group").first()).toBeVisible();
    const href = (await page.locator("article.card a.card-link").first().getAttribute("href"))!;
    const key = href.replace(/^\/s\//, "").replace("/", ":");
    await openPage(page, `/settings?section=notifications&s=${encodeURIComponent(key)}`);
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole("tab", { selected: true })).toHaveText("Notifications");
    await expect(page.locator("aside.panel")).toHaveClass(/panel--open/);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/^[^?]*\/\?s=/);
  });

  test("Simple mode shows a session as a chat", async ({ page }) => {
    await openPage(page, "/settings");
    await mode(page, "Simple").click();
    await page.keyboard.press("Escape");
    await expect(page.locator("section.group").first()).toBeVisible();
    await page.locator("article.card a.card-link").first().click();
    const view = page.locator(".page.session");
    await expect(view).toHaveAttribute("data-ui", "simple");
    await expect(view.locator(".sess-counts")).toHaveCount(0);
    await expect(view.locator(".lens")).toHaveCount(0);
    await expect(view.locator("ol.timeline--chat")).toBeVisible();
    // A turn as a chat, or (a session that has only just started) the chat's empty state.
    await expect(view.locator(".turn--chat, ol.timeline--chat > li.state").first()).toBeVisible();
    await expect(view.locator(".ctl--chat textarea")).toHaveAttribute("placeholder", "Message this session…");
    // The suite runs on 127.0.0.1, never the rp id's origin: the one reason under the field
    // is where sending works (it comes before pairing, which needs that address too), and
    // never "Add it" (phone.spec.ts covers the guard itself).
    await expect(view.locator(".ctl-context")).toContainText("Sending works from");
    await expect(view.getByRole("link", { name: /Add this device|Add it/ })).toHaveCount(0);
    await openPage(page, "/settings");
    await mode(page, "Advanced").click();
  });
});

// Settings is a window over the page you are on, not a page of its own: `?settings=` on
// that page's address, which stays mounted under it, and goes when Settings closes.
test.describe("settings over the page", () => {
  const gear = (page: Page) => page.locator("nav.rail a[data-nav='settings']");

  test("opens over Machines and closes onto the same page, at the same place", async ({ page }) => {
    // Short enough for Machines to scroll.
    await page.setViewportSize({ width: 1440, height: 420 });
    await openPage(page, "/machines");
    const heading = page.locator(".page .bar-title", { hasText: "Machines" });
    await expect(heading).toBeVisible();
    await heading.evaluate((el) => {
      (window as unknown as { __page: Element }).__page = el;
    });
    const y = await page.evaluate(() => {
      window.scrollTo({ top: 120 });
      return window.scrollY;
    });
    await gear(page).click();
    await expect(dialog(page)).toBeVisible();
    await expect(page).toHaveURL(/\/machines\?settings$/);
    // The page is still there under it, its row lit; no board is drawn in its place.
    await expect(heading).toBeAttached();
    await expect(page.locator("nav.rail a[data-nav='machines']")).toHaveAttribute("aria-current", "page");
    await expect(page.locator(".board-list")).toHaveCount(0);
    expect(await page.title()).toMatch(/^(\(\d+\) )?Machines · /);
    // The sliders are lit and say they opened a dialog, not a page.
    await expect(gear(page)).toHaveClass(/nav-link--on/);
    await expect(gear(page)).toHaveAttribute("aria-expanded", "true");
    await expect(gear(page)).not.toHaveAttribute("aria-current", /./);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/machines$/);
    expect(await heading.evaluate((el) => el === (window as unknown as { __page: Element }).__page)).toBe(true);
    expect(await page.evaluate(() => window.scrollY)).toBe(y);
    await expect(gear(page)).toHaveAttribute("aria-expanded", "false");
  });

  /** A session that read one file, src/outbox.ts, so its page can open it in the drawer. */
  async function sessionWithFile(request: APIRequestContext): Promise<string> {
    const { sinkToken } = (await (await request.get(INFO)).json()) as { sinkToken: string };
    const id = randomUUID();
    const cwd = "/Users/dev/code/e2e";
    let seq = 0;
    let clock = Date.now() - 60_000;
    const ev = (type: string, data: Record<string, unknown>) => {
      clock += 1000;
      return {
        protocol: 1,
        id: ulid(clock),
        type,
        time: new Date(clock).toISOString(),
        tier: 3,
        harness: { name: "claude-code", version: "2.1.296" },
        session: { id, seq: seq++, machine: "e2e-box", cwd, title: `E2E settings ${id.slice(0, 8)}` },
        privacy: { rulesets: ["secrets@1"], pii: false },
        data,
      };
    };
    const file = `${cwd}/src/outbox.ts`;
    const input = { file_path: file };
    const output = { type: "text", file: { filePath: file, content: "export {};\n", numLines: 1, startLine: 1 } };
    const events = [
      ev("session.started", { source: "startup" }),
      ev("turn.started", { turn_id: "t1", prompt_chars: 4 }),
      ev("tool.started", { tool: "Read", call_id: "c1", turn_id: "t1", input }),
      ev("tool.ended", { tool: "Read", call_id: "c1", turn_id: "t1", input, output, ok: true, ms: 20 }),
      ev("turn.ended", { turn_id: "t1", reason: "stop", ms: 2000 }),
    ];
    const res = await request.post(EVENTS, {
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sinkToken}`,
        "sessionpipe-protocol": "1",
      },
      data: { events },
    });
    expect(res.status()).toBe(202);
    return sessionUrl("claude-code", id);
  }

  test("over a session with a file open, the file stays in the address and the drawer", async ({ page, request }) => {
    const session = await sessionWithFile(request);
    await openPage(page, `${session}?file=src%2Foutbox.ts`);
    await expect(page.locator("[data-files-open]")).toBeVisible();
    await expect(page).toHaveURL((u) => u.searchParams.get("file") === "src/outbox.ts");
    const seen: string[] = [];
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame()) seen.push(f.url());
    });
    await page.evaluate(() => {
      const w = window as unknown as { __urls: string[] };
      w.__urls = [];
      for (const k of ["pushState", "replaceState"] as const) {
        const orig = history[k].bind(history);
        history[k] = (s: unknown, t: string, u?: string | URL | null) => {
          w.__urls.push(String(u));
          orig(s, t, u);
        };
      }
    });
    await gear(page).click();
    await expect(dialog(page)).toBeVisible();
    await expect(page).toHaveURL((u) => u.pathname === session && u.searchParams.get("file") === "src/outbox.ts");
    await dialog(page).getByRole("tab", { name: "Data" }).click();
    await expect(page).toHaveURL(/[?&]settings=data$/);
    // Esc closes Settings, not the file under it.
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator("[data-files-open]")).toBeVisible();
    await expect(page).toHaveURL((u) => u.pathname === session && u.search === "?file=src%2Foutbox.ts");
    const urls = await page.evaluate(() => (window as unknown as { __urls: string[] }).__urls);
    expect(urls.filter((u) => u.startsWith("/settings"))).toEqual([]);
    expect(seen.filter((u) => new URL(u).pathname === "/settings")).toEqual([]);
  });

  test("its old address opens it over the page Open on names, on the section asked for", async ({ page }) => {
    await openPage(page, "/settings?section=data");
    await expect(dialog(page).getByRole("tab", { selected: true })).toHaveText("Data");
    await expect(page).toHaveURL(/\/\?settings=data$/);
    await openPage(page, "/settings#notifications");
    await expect(dialog(page).getByRole("tab", { selected: true })).toHaveText("Notifications");
    await expect(page).toHaveURL(/\/\?settings=notifications$/);
    // Opened by its address, it closes onto the same page without it.
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator("section.group").first()).toBeVisible();
  });

  test("a link inside it goes to its page and leaves Settings behind", async ({ page }) => {
    await openPage(page, "/machines?settings=keyboard");
    await dialog(page).getByRole("link", { name: "Customize shortcuts…" }).click();
    await expect(page).toHaveURL(/\/shortcuts$/);
    await expect(dialog(page)).toHaveCount(0);
  });

  test("one height per window: 720 px in a large one, all but a margin in a short one", async ({ page }) => {
    await openPage(page, "/?settings=general");
    const sheet = page.locator(".settings");
    const height = async () => (await sheet.boundingBox())!.height;
    // Measured once its zoom-in has played.
    await expect.poll(height).toBe(720);
    // Switching section never makes it jump.
    await dialog(page).getByRole("tab", { name: "About" }).click();
    expect(await height()).toBe(720);
    // A window under 600 px tall (the app's smallest is 480): 16 px clear above and below.
    await page.setViewportSize({ width: 720, height: 480 });
    await expect.poll(height).toBe(448);
  });

  test("the scrim is the one light token every dialog shares", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await openBoard(page);
    await page.keyboard.press("ControlOrMeta+k");
    const scrim = page.locator(".pal-scrim");
    await expect(scrim).toBeVisible();
    const [painted, token] = await scrim.evaluate((el) => {
      const probe = document.createElement("div");
      // The token itself, as the build writes it (Vite 8's minifier turns oklch() into lab()).
      probe.style.background = "var(--scrim)";
      document.body.append(probe);
      const want = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return [getComputedStyle(el).backgroundColor, want];
    });
    expect(painted).toBe(token);
  });
});

// The phone keeps its full-screen sheet and its stack: the list, a section pushed over it.
test.describe("settings on a phone", () => {
  test.use({ viewport: { width: 393, height: 852 } });
  test("list › section is pushed, Back is the list, Done is the page it was opened on", async ({ page }) => {
    await openPage(page, "/machines");
    await page.locator("[data-nav=more]").first().click();
    await page.locator(".more-sheet [data-nav='settings']").click();
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator(".more-sheet")).toHaveCount(0);
    await expect(page).toHaveURL(/\/machines\?settings$/);
    await expect(dialog(page)).toHaveAttribute("data-view", "list");
    await dialog(page).getByRole("tab", { name: "Data" }).click();
    await expect(dialog(page)).toHaveAttribute("data-view", "pane");
    await expect(page).toHaveURL(/\/machines\?settings=data$/);
    await dialog(page).locator(".settings-back").click();
    await expect(dialog(page)).toHaveAttribute("data-view", "list");
    await expect(page).toHaveURL(/\/machines\?settings$/);
    await dialog(page).getByRole("tab", { name: "About" }).click();
    await dialog(page).locator(".settings-bar .settings-done").click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/machines$/);
  });
});

test("General switches the session list to one project and remembers the picker", async ({ page }) => {
  await openPage(page, "/settings");
  await dialog(page).getByRole("combobox", { name: "Session list" }).click();
  await page.locator(".sel-opt", { hasText: "One project at a time" }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".stree-shelf")).toHaveCount(1);
  const picker = page.getByLabel("Focused project", { exact: true });
  await expect(picker).toHaveClass(/\bsel\b/);
  await expect(page.locator(".stree-focus select")).toHaveCount(0);
  await picker.click();
  const option = page.locator(".sel-opt").nth(1);
  const chosen = (await option.getAttribute("data-value"))!;
  await page.locator(`.sel-opt[data-value="${chosen}"]`).click();
  await expect(picker).toHaveAttribute("data-value", chosen);
  await page.reload();
  await expect(picker).toHaveAttribute("data-value", chosen);
  await expect(page.locator(".stree-shelf .stree-project-row")).toHaveAttribute("data-project-key", chosen);
  await expect(page.locator(".stree-new")).toBeVisible();
});
