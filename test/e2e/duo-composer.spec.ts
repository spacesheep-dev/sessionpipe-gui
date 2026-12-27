// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
import { expect, type Locator, type Page, test } from "@playwright/test";
import { Session } from "../events.js";
import { bandOffenders, DUO_SESSIONS, type DuoBed, duoBed, fakeKeyboard, hitSize, type Insets } from "./duo.js";

function addPermission(b: DuoBed) {
  const command = "cd /tmp/preview && export TMPDIR=/tmp/preview && bash shot.sh a.html a.png; ls -la a.png";
  const session = new Session("s-preview", "claude-code", Date.now() - 60_000);
  const on = {
    session: {
      machine: "studio-mac",
      cwd: "/Users/me/code/app",
      title: "Preview the icon",
      title_source: "custom" as const,
    },
    time: new Date().toISOString(),
  };
  b.ss.push([
    session.ev("session.started", { source: "startup" }, on),
    session.ev("turn.started", { turn_id: "t1" }, on),
    session.ev("tool.started", { tool: "Bash", call_id: "c1", turn_id: "t1", input: { command } }, on),
    session.ev(
      "attention.needed",
      { attention_id: "att_preview", kind: "permission", tool: "Bash", message: command },
      on,
    ),
  ]);
}

async function fingerTarget(button: Locator) {
  await expect
    .poll(
      async () => {
        const { width, height } = await hitSize(button);
        return Math.min(width, height);
      },
      { message: button.toString() },
    )
    .toBeGreaterThanOrEqual(44);
}

async function checkDrawer(page: Page, insets: Insets) {
  const toggle = page.locator("[data-drawer-toggle]");
  await fingerTarget(toggle);
  const edges = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const button = rect("[data-drawer-toggle]");
    const title = rect(".bar-title");
    return [button.left - rect(".bar-back").right, title.left - button.right, rect(".bar-actions").left - title.right];
  });
  for (const gap of edges) expect(gap).toBeGreaterThanOrEqual(0);
  await toggle.tap();
  const drawer = page.locator(".drawer");
  const width = Math.min(320 + insets[3], page.viewportSize()!.width - insets[1] - 48);
  await expect.poll(() => drawer.evaluate((el) => el.getBoundingClientRect().right)).toBe(width);
  await expect(drawer.locator(".drawer-bar")).toHaveCSS("height", "44px");
  await expect(drawer.locator(".drawer-pages")).toHaveCSS("height", `${50 + insets[2]}px`);
  await expect(drawer.locator("[data-tree-row]:not([data-has-kids])").first()).toHaveCSS("height", "44px");
  await expect.poll(() => bandOffenders(page)).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
}

const shapes: [string, Insets][] = [
  ["466x678", [0, 84, 34, 0]],
  ["466x678", [0, 0, 34, 84]],
  ["470x669", [0, 84, 34, 0]],
  ["390x844", [59, 0, 34, 0]],
  ["951x669", [0, 84, 34, 0]],
  ["951x669", [0, 0, 34, 84]],
  ["669x951", [32, 0, 34, 0]],
];

for (const [size, [top, right, , left]] of shapes) {
  for (const bottom of [20, 34]) {
    const insets: Insets = [top, right, bottom, left];
    test(`composer at ${size}, insets ${insets}`, { tag: "@webkit" }, async ({ browser }) => {
      const b = await duoBed(browser, size, { insets });
      const { page } = b;
      try {
        Object.assign(b.ss.machines[0]!, {
          ask: true,
          handoff: true,
          files: true,
          prompt_files: true,
          cli_version: "sessionpipe 0.17.0",
        });
        addPermission(b);
        const { width, height } = page.viewportSize()!;
        const dock = page.locator(".sess-ctl");
        const ask = dock.locator(".ctl-ask > [data-ctl-ask]");
        const check = async (expected: number, tolerance: number) => {
          await expect(page.locator(".tabbar")).toBeHidden();
          await expect(dock.locator(".ctl-foot [data-ctl-ask]")).toHaveCount(0);
          await expect.poll(() => bandOffenders(page)).toEqual([]);
          // Playwright WebKit defaults to a 13px rem. Compare the hardware measurements
          // at the same 16px text setting in both engines.
          await page.evaluate(() => {
            document.documentElement.style.fontSize = "16px";
          });
          await expect(page.locator("html")).toHaveCSS("font-size", "16px");
          await page.evaluate(() => document.fonts.ready.then(() => {}));
          const box = (await dock.boundingBox())!;
          expect(box.y + box.height).toBeCloseTo(height, 0);
          expect(Math.abs(box.height - expected)).toBeLessThanOrEqual(tolerance);
          await expect.poll(() => bandOffenders(page)).toEqual([]);
          if (width < 600) await checkDrawer(page, insets);
          else await expect(page.locator("[data-drawer-toggle]")).toHaveCount(0);
        };
        await page.goto(b.server.url + DUO_SESSIONS.done);
        await expect(dock.locator(".ctl-foot a")).toBeVisible();
        await expect(ask).toHaveAccessibleName("Ask another agent…");
        await fingerTarget(ask);
        await check(92 + bottom, 2);
        await b.approve();
        await page.reload();
        const field = dock.locator("textarea");
        await expect(field).toBeEnabled();
        await expect(dock.locator(".ctl-foot")).toHaveCount(0);
        await fingerTarget(ask);
        await check(55 + bottom, 1);
        const geometry = () =>
          dock.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return [r.bottom, r.height, document.documentElement.style.getPropertyValue("--sess-ctl-h")];
          });
        const down = [height, 55 + bottom, `${55 + bottom}px`];
        await expect.poll(geometry).toEqual(down);
        await field.focus();
        await fakeKeyboard(page, 300);
        await expect.poll(geometry).toEqual([height - 300, 63, "63px"]);
        await fingerTarget(ask);
        await field.blur();
        await fakeKeyboard(page, 0);
        await expect.poll(geometry).toEqual(down);

        await page.goto(`${b.server.url}/s/claude-code/s-preview`);
        await expect(dock.locator(".ctl-cmd-block > div")).toHaveCount(4);
        await expect(dock.locator(".att-btn")).toBeVisible();
        await expect(dock.locator(".ctl-cancel")).toBeVisible();
        await expect(ask).toHaveCount(1);
        if ((await dock.locator(".ctl").boundingBox())!.width <= 420) await expect(ask).toBeHidden();
        else await fingerTarget(ask);
        await check(216 + bottom, 3);
        expect((await dock.boundingBox())!.height / height).toBeLessThanOrEqual(0.38);
        const question = (await dock.locator(".ctl-q-text").boundingBox())!;
        const pill = (await dock.locator(".ctl-q > .ctl-risk-tag").boundingBox())!;
        expect(pill.x).toBeGreaterThan(question.x + question.width);
        expect(pill.y).toBeCloseTo(question.y, 0);
        expect(await field.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
        const buttons = await dock
          .locator(".ctl-answer-btns button")
          .evaluateAll((nodes) => nodes.map((el) => [el.clientWidth, el.getBoundingClientRect().height]));
        expect(buttons).toEqual([
          [expect.any(Number), 44],
          [buttons[0]?.[0], 44],
        ]);
      } finally {
        await b.close();
      }
    });
  }
}

test("compact session boot hides tabs before React, other pages keep tabs and the drawer at 320", {
  tag: "@webkit",
}, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.goto(DUO_SESSIONS.done);
  await expect(page.locator(".boot .session")).toBeVisible();
  await expect(page.locator(".boot .tabbar")).toHaveCSS("display", "none");
  await page.unroute("**/assets/*.js");
  for (const url of ["/", "/inbox", "/search", "/feed", "/review", "/machines", "/workflows"]) {
    await page.goto(url);
    await expect(page.locator("nav.tabbar")).toBeVisible();
    await fingerTarget(page.locator("[data-drawer-toggle]"));
  }
  await page.goto("/");
  await page.locator("article.card a.card-link").first().click();
  await expect(page.locator(".sess-bar")).toBeVisible();
  await page.evaluate(() => document.documentElement.style.setProperty("--safe-bottom", "20px"));
  await checkDrawer(page, [0, 0, 20, 0]);
});

test("with Stop in a narrow field, the session menu and Shift+A still open Ask", { tag: "@webkit" }, async ({
  browser,
}) => {
  const b = await duoBed(browser, "390x844", { insets: [59, 0, 34, 0] });
  const { page } = b;
  try {
    Object.assign(b.ss.machines[0]!, { ask: true, handoff: true });
    await page.goto(b.server.url);
    await expect(page.getByText("Release notes for 0.8.3").first()).toBeVisible();
    await b.approve();
    await page.goto(b.server.url + DUO_SESSIONS.prompt);
    await expect(page.locator(".ctl-cancel")).toBeVisible();
    await expect(page.locator("[data-ctl-ask]")).toHaveCSS("display", "none");
    await page.getByRole("button", { name: "More actions" }).tap();
    await page.getByRole("menuitem", { name: /Ask another agent/ }).tap();
    const sheet = page.locator("[data-handoff]");
    await expect(sheet).toBeVisible();
    await sheet.locator("[data-hs-cancel]").tap();
    await expect(sheet).toHaveCount(0);
    await page.keyboard.press("Shift+a");
    await expect(sheet).toBeVisible();
  } finally {
    await b.close();
  }
});

test("compact transcript footer reaches the bottom edge and long workflow titles clear Run", {
  tag: "@webkit",
}, async ({ page }) => {
  for (const [width, height, safeRight, safeTop] of [
    [466, 678, 84, 0],
    [390, 844, 0, 59],
  ] as const) {
    await page.setViewportSize({ width, height });
    const setInsets = () =>
      page.evaluate(
        ([t, r]) => {
          const s = document.documentElement.style;
          s.setProperty("--safe-top", `${t}px`);
          s.setProperty("--safe-right", `${r}px`);
          s.setProperty("--safe-bottom", "34px");
          s.setProperty("--safe-left", "0px");
        },
        [safeTop, safeRight] as const,
      );

    // Compact transcript opened from Search drops the tab bar; .hx-foot must sit flush at the bottom.
    await page.goto("/search?mock=1");
    await setInsets();
    await page.locator("input[data-search]").fill("webhook");
    const historyRow = page
      .locator(".sx-row")
      .filter({ hasText: /this (Mac|machine)'s history/ })
      .first();
    await expect(historyRow).toBeVisible({ timeout: 15_000 });
    await historyRow.tap();
    const foot = page.locator(".hx-foot");
    await expect(foot).toBeVisible();
    await setInsets();
    await page.evaluate(() => window.scrollTo(0, 120));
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

    // Workflow editor with a long name: .bar-title must end before .bar-actions (Run).
    await page.goto("/workflows");
    await setInsets();
    await page.locator("[data-wf-new]").tap();
    const nameInput = page.locator("[data-wf-name]");
    await expect(nameInput).toBeVisible();
    await setInsets();
    const longName = "Deploy production canary across every active cluster";
    await nameInput.fill(longName);
    await expect(page.locator(".bar-title")).toHaveText(longName);
    const wfCheck = await page.evaluate(() => {
      const rect = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      return {
        toggleRight: rect("[data-drawer-toggle]").right,
        titleLeft: rect(".bar-title").left,
        titleRight: rect(".bar-title").right,
        actionsLeft: rect(".bar-actions").left,
      };
    });
    expect(wfCheck.titleLeft).toBeGreaterThanOrEqual(wfCheck.toggleRight - 0.5);
    expect(wfCheck.titleRight).toBeLessThanOrEqual(wfCheck.actionsLeft + 0.5);
  }
});

test.describe("desktop composer", () => {
  test.use({ hasTouch: false, isMobile: false, deviceScaleFactor: 1 });
  test("the risk pill moves beside the question and Ask keeps its text button", async ({ browser }) => {
    const b = await duoBed(browser, "1440x900");
    const { page } = b;
    try {
      Object.assign(b.ss.machines[0]!, { ask: true, handoff: true });
      addPermission(b);
      await page.goto(b.server.url);
      await expect(page.getByText("Release notes for 0.8.3").first()).toBeVisible();
      await b.approve();
      await page.goto(`${b.server.url}/s/claude-code/s-preview`);
      await expect(page.locator(".ctl-q-text + .ctl-risk-tag")).toHaveText("Risk unclassified");
      await expect(page.locator(".ctl-foot > [data-ctl-ask]")).toHaveText("Ask another agent…");
      await expect(page.locator(".ctl-ask [data-ctl-ask], [data-drawer-toggle], .drawer")).toHaveCount(0);
      await expect(page.locator(".rail")).toBeVisible();
    } finally {
      await b.close();
    }
  });
});
