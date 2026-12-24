// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// The GUI never shows state from before. An open session page across a dropped stream:
// what it draws before, while it is down (its rings and clocks stopped, nothing to send
// or stop), and after (the turn that ended, the reply, the message's last word), read
// once, with the composer's draft and the place it was scrolled to kept. The drop is made
// three ways: the device offline, the receiver gone while the browser is online, and a
// stream that is open in name only (a page out of the back/forward cache, a laptop awake
// again, a tab shown after a long time), which nothing but the page coming back reveals.
// Nor does a tool claim to run when it does not: while the session asks the person, once
// it went quiet, or while its computer is offline.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import { E2E_PORT } from "../../playwright.config.js";
import { CONTROL_BASE, fakeDaemon, passkeyPage, seenSetupHere, sinkToken } from "./control-helpers.js";
import { composer, EVENTS, holdBoard, INFO, sessionUrl, ulid } from "./helpers.js";

/** localhost, where the composer is live (the page's origin is one sending works from). */
const BASE = `http://localhost:${E2E_PORT}`;
/** STALE_SHOTS=<dir> also writes what the page looks like down and back, at three sizes. */
const SHOTS = process.env.STALE_SHOTS;
const SIZES = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  phone: { width: 390, height: 844 },
};

declare global {
  interface Window {
    __streams: { cut(): void; mute(): void; say(frame: unknown): void; blip(ms: number): void };
    __firstPage?: (detail: { session: unknown; events: Record<string, unknown>[] }) => void;
  }
}

/** The page's live streams under the test's hand. Chromium's offline mode refuses new
 *  connections and leaves an open EventSource open, so a dropped one is said the way a
 *  dead socket says it (`cut`: closed, its error handler called), and one that is open in
 *  name only by its frames no longer arriving (`mute`: the streams open now, for good; one
 *  opened afterwards hears everything). `say` is a frame arriving, and `blip` a drop that
 *  is over `ms` later: the streams cut, then the last snapshot heard arriving again, as a
 *  reconnect that lands at once would bring it. A page that sets `__firstPage` is called
 *  with a session's first page in the task after it was read. */
async function tapStreams(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    type Stream = EventTarget & { close(): void; onerror: ((e: Event) => void) | null };
    const Real = window.EventSource as unknown as new (url: string | URL, init?: EventSourceInit) => Stream;
    const live = new Set<Stream>();
    const deaf = new WeakSet<Stream>();
    const heard = new Map<string, (e: Event) => void>();
    let snapshot: string | null = null;
    class Tapped extends Real {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        live.add(this);
      }
      addEventListener(
        kind: string,
        fn: EventListenerOrEventListenerObject | null,
        o?: boolean | AddEventListenerOptions,
      ) {
        if (typeof fn === "function") heard.set(kind, fn);
        super.addEventListener(
          kind,
          (e) => {
            if (deaf.has(this) || typeof fn !== "function") return;
            if (kind === "snapshot") snapshot = (e as MessageEvent<string>).data;
            fn(e);
          },
          o,
        );
      }
      close() {
        live.delete(this);
        super.close();
      }
    }
    window.EventSource = Tapped as unknown as typeof EventSource;
    window.__streams = {
      cut() {
        for (const es of [...live]) {
          es.close();
          es.onerror?.(new Event("error"));
        }
      },
      mute() {
        for (const es of live) deaf.add(es);
      },
      say(frame: unknown) {
        const { kind } = frame as { kind: string };
        heard.get(kind)?.(new MessageEvent(kind, { data: JSON.stringify(frame) }));
      },
      blip(ms: number) {
        this.cut();
        setTimeout(() => heard.get("snapshot")?.(new MessageEvent("snapshot", { data: snapshot })), ms);
      },
    };
    const fetched = window.fetch.bind(window);
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const res = await fetched(...args);
      if (!window.__firstPage || !/\/api\/ui\/sessions\/[^/]+\/[^/?]+\?tail=1/.test(res.url)) return res;
      const json = res.json.bind(res);
      res.json = async () => {
        const detail = await json();
        setTimeout(() => window.__firstPage?.(detail), 0);
        return detail;
      };
      return res;
    };
  });
}

/** One Claude Code session's events as a sessionpipe sender stamps them, posted to a
 *  receiver the way a sink posts them. */
class Feed {
  readonly id = randomUUID();
  private seq = 0;
  private clock: number;
  /** Its first event comes `since` ms before now. */
  constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly machine: string,
    readonly title: string,
    since = 600_000,
  ) {
    this.clock = Date.now() - since;
  }
  get url(): string {
    return sessionUrl("claude-code", this.id);
  }
  /** The next event the sender records. Its `time` is when its hook fired: half a second
   *  after the one before, or `ago` ms before now, never before the one before; `early`
   *  is the late-recorded hook, fired this many ms before the last one and recorded after. */
  ev(type: string, data: Record<string, unknown>, hook: string, o: { ago?: number; early?: number } = {}) {
    // What a turn said is dated by the turn (the hook before it), as the sender reads it.
    const said = type === "turn.transcript" || type === "turn.progress";
    if (said) data = { ...data, at: new Date(this.clock).toISOString() };
    if (o.early === undefined)
      this.clock = Math.max(this.clock + 1, o.ago === undefined ? this.clock + 500 : Date.now() - o.ago);
    const time = this.clock - (o.early ?? 0);
    return {
      protocol: 1,
      id: ulid(time),
      type,
      time: new Date(time).toISOString(),
      tier: 3,
      harness: { name: "claude-code", version: "2.1.296", event: hook },
      session: {
        id: this.id,
        seq: this.seq++,
        machine: this.machine,
        cwd: "~/code/billing",
        repo: "github.com/acme/billing",
        branch: "main",
        title: this.title,
        title_source: "custom",
      },
      privacy: { rulesets: ["secrets@1"], pii: false },
      data,
    };
  }
  async post(...events: Record<string, unknown>[]): Promise<void> {
    // A batch is at most 50 events (the receiver's well-known says so).
    for (let i = 0; i < events.length; i += 50) {
      const res = await fetch(`${this.base}${EVENTS}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.token}`,
          "sessionpipe-protocol": "1",
        },
        body: JSON.stringify({ events: events.slice(i, i + 50) }),
      });
      expect(res.status, await res.text()).toBe(202);
    }
  }
  /** A finished exchange: the prompt, one tool, the Stop and the transcript. */
  turn(n: number, user: string, assistant: string) {
    const turn_id = `p${n}`;
    const call_id = `toolu_${n}`;
    return [
      this.ev("turn.started", { turn_id, prompt_chars: user.length, submitted_by: "user" }, "UserPromptSubmit"),
      this.ev(
        "tool.started",
        { tool: "Read", call_id, turn_id, input: { file_path: `src/part${n}.ts` } },
        "PreToolUse",
      ),
      this.ev("tool.ended", { tool: "Read", call_id, turn_id, ok: true, ms: 12 }, "PostToolUse"),
      this.ev("turn.ended", { turn_id, reason: "stop", background: 0 }, "Stop"),
      this.ev("turn.transcript", { turn: n, user, assistant }, "Stop"),
    ];
  }
}

const demoToken = async (): Promise<string> =>
  ((await (await fetch(`${BASE}${INFO}`)).json()) as { sinkToken: string }).sinkToken;

const live = async (page: Page) => expect(page.locator(".conn").first()).toHaveText("live", { timeout: 15_000 });
const down = (page: Page) => expect(page.locator("html")).toHaveAttribute("data-stream", "down");
const up = (page: Page) => expect(page.locator("html")).not.toHaveAttribute("data-stream", "down");
const ring = (page: Page) => page.locator(".page.session h1.sess-title .dot");
const box = composer;
const stop = (page: Page) => page.getByRole("button", { name: "Stop the turn" });
const send = (page: Page) => page.locator(".ctl-send");
const reply = (page: Page) => page.locator(".page.session li.reply").last();
/** The dropped stream as the page bar says it, and its Retry: the one on the page. */
const barConn = (page: Page) => page.locator(".bar .bar-conn");
const retry = (page: Page) => page.getByRole("button", { name: "Retry", exact: true });
/** The sidebar's foot is a dot: a drop puts no words and no button there. */
async function footIsADot(page: Page): Promise<void> {
  await expect(page.locator(".rail .conn-retry")).toHaveCount(0);
  await expect(page.locator(".rail .conn-label")).toHaveCount(0);
  await expect(page.locator(".rail .conn")).toHaveText("");
  await expect(page.locator(".rail .conn button")).toHaveCount(0);
}
/** The device goes offline, and the stream with it. */
async function offline(context: BrowserContext, page: Page): Promise<void> {
  await context.setOffline(true);
  await page.evaluate(() => window.__streams.cut());
  await down(page);
}
/** How many times the page asked for this session's events. */
function reads(page: Page, id: string): { n: number } {
  const count = { n: 0 };
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.endsWith(`/sessions/claude-code/${id}`)) count.n++;
  });
  return count;
}
async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS!, { recursive: true });
  const { width } = page.viewportSize()!;
  const size = Object.entries(SIZES).find(([, v]) => v.width === width)![0];
  // What just landed has been laid out and the view has followed it: two frames on.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.screenshot({ path: path.join(SHOTS!, `${name}-${size}.png`) });
}

const ASK = "The date picker starts weeks on Sunday; make it Monday.";
const DRAFT = "and add a test for the first week of the year";
/** A session twelve exchanges long with a thirteenth running: its prompt, and a Bash call still going. */
async function runningSession(): Promise<Feed> {
  const s = new Feed(BASE, await demoToken(), "lab-mac", "Fix the date picker's week start");
  await s.post(
    s.ev("session.started", { source: "startup" }, "SessionStart"),
    ...Array.from({ length: 12 }, (_, n) => s.turn(n, `Earlier ask ${n}`, `Earlier answer ${n}.`)).flat(),
    s.ev("turn.started", { turn_id: "p12", prompt_chars: ASK.length, submitted_by: "user" }, "UserPromptSubmit", {
      ago: 9000,
    }),
    s.ev("turn.progress", { turn: 12, user: ASK, assistant: "" }, "UserPromptSubmit", { ago: 9000 }),
    s.ev(
      "tool.started",
      { tool: "Bash", call_id: "toolu_run", turn_id: "p12", input: { command: "npm test" } },
      "PreToolUse",
      { ago: 4000 },
    ),
  );
  return s;
}
/** The running turn ends. Its tool's own end, fired before the Stop, is recorded after it. */
const endTurn = (s: Feed) =>
  s.post(
    s.ev("turn.ended", { turn_id: "p12", reason: "stop", background: 0 }, "Stop", { ago: 1000 }),
    s.ev(
      "turn.transcript",
      { turn: 12, user: ASK, assistant: "Done: weeks start on Monday now. 212 tests pass." },
      "Stop",
      { ago: 1000 },
    ),
    s.ev("tool.ended", { tool: "Bash", call_id: "toolu_run", turn_id: "p12", ok: true, ms: 2900 }, "PostToolUse", {
      early: 100,
    }),
  );

/** A paired, trusted machine with the test as its daemon, a session on it, and a message
 *  sent from the page that the machine has taken. `finish` is its reply and final ack. */
async function takenMessage(context: BrowserContext, page: Page) {
  await seenSetupHere(context);
  await tapStreams(context);
  const key = await passkeyPage(context, page);
  const d = await fakeDaemon(
    key,
    { name: `stale-${randomUUID().slice(0, 6)}`, harnesses: ["claude-code"] },
    { offline: true },
  );
  const control = `${CONTROL_BASE}/api/sessionpipe/v1/control`;
  const auth = { authorization: `Bearer ${d.token}`, "content-type": "application/json" };
  const poll = async () => {
    const r = await fetch(`${control}?machine=${d.id}&wait=5`, { headers: auth });
    return r.status === 200 ? ((await r.json()) as { messages: { id: string }[] }).messages : [];
  };
  const ack = (id: string, outcome: string, more: Record<string, unknown> = {}) =>
    fetch(`${control}/ack`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ acks: [{ id, outcome, at: new Date().toISOString(), ...more }] }),
    });
  expect(await poll()).toEqual([]);
  const s = new Feed(CONTROL_BASE, await sinkToken(), d.name, "Run the suite");
  await s.post(
    s.ev("session.started", { source: "startup" }, "SessionStart"),
    ...s.turn(0, "Set up the repo", "Ready."),
  );
  await page.goto(`${CONTROL_BASE}${s.url}`);
  await live(page);
  await expect(box(page)).toBeEnabled();
  await box(page).fill("Run the whole suite");
  await box(page).press("Enter");
  const status = page.locator(".page.session .status-row[data-sent-state]").last();
  await expect(status).toHaveAttribute("data-sent-state", "queued", { timeout: 20_000 });
  const [msg] = await poll();
  await ack(msg!.id, "taken", { mode: "sdk" });
  await expect(status).toHaveAttribute("data-sent-state", "taken");
  await expect(box(page)).toHaveValue("");
  return {
    status,
    async finish() {
      await ack(msg!.id, "progress", { reply: "Running the suite", seq: 1 });
      await ack(msg!.id, "delivered", { mode: "sdk", reply: "All 212 tests pass." });
    },
    stop: () => d.stop(),
  };
}

test.describe("a session page across a dropped stream", () => {
  test.use({ baseURL: BASE });

  test("a newly working glyph turns, holds offline and respects reduced motion", async ({ page, context }) => {
    await tapStreams(context);
    const s = new Feed(BASE, await demoToken(), "lab-mac", "Watch the build");
    await s.post(s.ev("session.started", { source: "startup" }, "SessionStart"));
    await page.goto(s.url);
    await live(page);
    const dot = ring(page);
    await expect(dot).toHaveClass(/dot--idle/);
    await s.post(
      s.ev("turn.started", { turn_id: "p0", prompt_chars: 7, submitted_by: "user" }, "UserPromptSubmit", { ago: 100 }),
    );
    await expect(dot).toHaveClass(/dot--arrive/);
    await expect(dot).toHaveCSS("animation-name", "spin");
    // A running CSS animation can still paint a fixed angle when another transform wins.
    const angle = () => dot.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).b);
    const turns = async () => {
      const before = await angle();
      await expect.poll(async () => Math.abs((await angle()) - before)).toBeGreaterThan(0.1);
    };
    await turns();
    await offline(context, page);
    await expect(dot).toHaveCSS("animation-play-state", "paused");
    await context.setOffline(false);
    await up(page);
    await turns();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(dot).toHaveCSS("animation-name", "none");
    await expect(dot.locator("svg")).toHaveCSS("animation-name", "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await turns();
  });

  test("the panel header and both tabs hold with the session while disconnected", async ({ page, context }) => {
    await tapStreams(context);
    const first = await runningSession();
    const second = await runningSession();
    await page.goto(`/?s=claude-code:${first.id},claude-code:${second.id}`);
    await live(page);
    const dots = page.locator(".panel-head .dot--working, .tab .dot--working");
    await expect(dots).toHaveCount(3);
    const playback = () => dots.evaluateAll((els) => els.map((el) => getComputedStyle(el).animationPlayState));
    await offline(context, page);
    await expect.poll(playback).toEqual(["paused", "paused", "paused"]);
    await context.setOffline(false);
    await up(page);
    await expect.poll(playback).toEqual(["running", "running", "running"]);
  });

  test("mid-turn, the device offline: stopped and said while down; back, the turn that ended, read once, the draft and the scroll kept", async ({
    context,
    page,
  }) => {
    await tapStreams(context);
    await page.clock.install();
    const s = await runningSession();
    const asked = reads(page, s.id);
    await page.goto(s.url);
    await live(page);

    // Before: a turn is running, and the page says so; its clock runs.
    await expect(ring(page)).toHaveClass(/dot--working/);
    const turn = page.locator(".page.session .turn--live");
    await expect(turn).toHaveCount(1);
    await expect(turn.locator(".tool-status.is-run")).toHaveCount(1);
    await expect(stop(page)).toBeEnabled();
    await expect(box(page)).toBeEnabled();
    expect(asked.n, "the open reads the session once").toBe(1);
    const clock = turn.locator(".turn-dur");
    const ran = await clock.textContent();
    await page.clock.fastForward(3000);
    await expect(clock).not.toHaveText(ran!);
    // A draft in the composer, and the view scrolled up to an earlier turn.
    await box(page).fill(DRAFT);
    const row = page.locator('.page.session .turn-head[data-seq="31"]');
    await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const at = async () => ({ y: await page.evaluate(() => window.scrollY), top: (await row.boundingBox())!.y });
    const before = await at();
    await page.evaluate(() => {
      (document.querySelector(".page.session .timeline") as HTMLElement & { kept?: boolean }).kept = true;
    });

    await offline(context, page);
    // Said once, in the page bar, in the place of the session's machine and repo.
    await expect(barConn(page)).toContainText("Offline");
    await expect(barConn(page).getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    await expect(retry(page)).toHaveCount(1);
    await expect(page.locator(".bar .bar-meta")).toHaveCount(0);
    await expect(page.locator(".rail .conn")).toHaveAttribute("data-tip", "Offline");
    await footIsADot(page);
    // Nothing is offered as if connected, and the draft is still there.
    await expect(box(page)).toBeDisabled();
    await expect(box(page)).toHaveValue(DRAFT);
    await expect(send(page)).toBeDisabled();
    await expect(stop(page)).toBeDisabled();
    // Nothing claims the turn is running now: its rings stand still, and so do its clocks.
    await expect(ring(page)).toHaveCSS("animation-play-state", "paused");
    await expect(turn.locator(".spinner").first()).toHaveCSS("animation-play-state", "paused");
    const stood = await clock.textContent();
    await page.clock.fastForward(3000);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(clock).toHaveText(stood!);

    // Meanwhile the turn ends, and the receiver reads the session idle, late tool and all.
    await endTurn(s);
    const res = await fetch(`${BASE}/api/ui/sessions/claude-code/${s.id}?tail=1&limit=1&slim=1`);
    expect(((await res.json()) as { session: { state: string } }).session.state).toBe("idle");
    // The page has heard none of it, and says only what it knew, stopped.
    await expect(ring(page)).toHaveClass(/dot--working/);
    expect(asked.n).toBe(1);

    // Back online: what is true now, read once, with nothing drawn again from scratch.
    await context.setOffline(false);
    await up(page);
    await live(page);
    await expect(barConn(page)).toHaveCount(0);
    await expect(page.locator(".bar .bar-meta")).toHaveCount(1);
    await expect(ring(page)).toHaveClass(/dot--idle/);
    await expect(page.locator(".page.session .turn--live")).toHaveCount(0);
    await expect(page.locator(".page.session .tool-status.is-run")).toHaveCount(0);
    await expect(reply(page)).toContainText("212 tests pass");
    await expect(stop(page)).toHaveCount(0);
    await expect(box(page)).toBeEnabled();
    await expect(box(page)).toHaveValue(DRAFT);
    expect(
      await page.evaluate(
        () => (document.querySelector(".page.session .timeline") as HTMLElement & { kept?: boolean }).kept,
      ),
      "the timeline is the one that was there",
    ).toBe(true);
    const after = await at();
    expect(after.y, "scroll position").toBe(before.y);
    expect(Math.abs(after.top - before.top), "the row on screen stayed where it was").toBeLessThanOrEqual(1);
    expect(asked.n, "one read after the drop").toBe(2);
  });

  test("an event that arrives the instant the first page lands is in the timeline", async ({ context, page }) => {
    await tapStreams(context);
    const s = new Feed(BASE, await demoToken(), "lab-mac", "Between the page and the stream");
    await s.post(s.ev("session.started", { source: "startup" }, "SessionStart"), ...s.turn(0, "First", "Done."));
    // The page's own read has landed and nothing has been drawn yet: the stream speaks.
    await page.addInitScript(() => {
      window.__firstPage = (d) => {
        const last = d.events[d.events.length - 1]!;
        const session = last.session as { seq: number };
        const event = {
          ...last,
          id: "01JSTALE0000000000000000GAP",
          type: "tool.started",
          time: new Date().toISOString(),
          session: { ...session, seq: session.seq + 1 },
          data: { tool: "Arrived", call_id: "toolu_gap" },
        };
        window.__streams.say({ kind: "event", event, session: d.session });
      };
    });
    await page.goto(s.url);
    await live(page);
    await expect(reply(page)).toContainText("Done.");
    await expect(page.locator(".page.session .tool-name", { hasText: "Arrived" })).toHaveCount(1);
  });

  test("at rest, the receiver gone while the browser is online: Reconnecting, then the turn it missed; a late-recorded event leaves it idle", async ({
    context,
    page,
  }) => {
    await tapStreams(context);
    const s = new Feed(BASE, await demoToken(), "lab-mac", "Tidy the changelog");
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      ...s.turn(0, "Tidy the changelog", "Tidied."),
    );
    const asked = reads(page, s.id);
    await page.goto(s.url);
    await live(page);
    await expect(ring(page)).toHaveClass(/dot--idle/);
    await expect(page.locator(".page.session .turn")).toHaveCount(1);
    await expect(reply(page)).toContainText("Tidied.");
    await box(page).fill("next: the release notes");

    // The receiver stops answering; the browser itself is online.
    await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
    await page.evaluate(() => window.__streams.cut());
    await down(page);
    await expect(barConn(page)).toContainText("Reconnecting…");
    await expect(retry(page)).toHaveCount(1);
    await footIsADot(page);
    await expect(box(page)).toBeDisabled();
    await expect(send(page)).toBeDisabled();
    await expect(ring(page)).toHaveClass(/dot--idle/);
    // The bar's Retry asks at once, however long the backoff has grown.
    const again = page.waitForRequest((r) => r.url().includes("/api/ui/stream"), { timeout: 700 });
    await barConn(page).getByRole("button", { name: "Retry", exact: true }).click();
    await again;
    await expect(barConn(page)).toContainText("Reconnecting…");

    // A whole turn happens meanwhile; one of its tools is recorded after its Stop.
    const ask = "Write the release notes for 0.7.6";
    await s.post(
      s.ev("turn.started", { turn_id: "p1", prompt_chars: ask.length, submitted_by: "user" }, "UserPromptSubmit", {
        ago: 8000,
      }),
      s.ev(
        "tool.started",
        { tool: "Read", call_id: "toolu_a", turn_id: "p1", input: { file_path: "CHANGELOG.md" } },
        "PreToolUse",
        { ago: 7000 },
      ),
      s.ev("turn.ended", { turn_id: "p1", reason: "stop", background: 0 }, "Stop", { ago: 3000 }),
      s.ev("turn.transcript", { turn: 1, user: ask, assistant: "The notes are in docs/release-0.7.6.md." }, "Stop", {
        ago: 3000,
      }),
      s.ev("tool.ended", { tool: "Read", call_id: "toolu_a", turn_id: "p1", ok: true, ms: 9 }, "PostToolUse", {
        early: 100,
      }),
    );
    await expect(page.locator(".page.session .turn")).toHaveCount(1);
    expect(asked.n).toBe(1);

    // The receiver is back. Retry asks at once; the transport's own backoff may get
    // there first, and then there is no button left to press.
    await page.unroute("**/api/ui/stream");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".bar-conn button")?.click());
    await up(page);
    await live(page);
    await expect(barConn(page)).toHaveCount(0);
    await expect(reply(page)).toContainText("docs/release-0.7.6.md");
    await expect(page.locator(".page.session .turn")).toHaveCount(2);
    await expect(ring(page)).toHaveClass(/dot--idle/);
    await expect(page.locator(".page.session .turn--live")).toHaveCount(0);
    await expect(page.locator(".page.session .tool-status.is-run")).toHaveCount(0);
    await expect(stop(page)).toHaveCount(0);
    await expect(box(page)).toHaveValue("next: the release notes");
    expect(asked.n).toBe(2);
  });

  test("in a column too narrow for its title and the bar's words, the title gives way: nothing is drawn over the bar's buttons, nothing is shown in part, and the bar keeps its height", async ({
    context,
    page,
  }) => {
    await tapStreams(context);
    const token = await demoToken();
    const s = new Feed(
      BASE,
      token,
      "lab-mac",
      "Make the webhook sender retry with backoff and say which attempt failed",
    );
    const beside = new Feed(BASE, token, "lab-mac", "Short one");
    for (const f of [s, beside])
      await f.post(f.ev("session.started", { source: "startup" }, "SessionStart"), ...f.turn(0, "Check it", "Done."));
    // A session beside the page, in a window half a laptop's screen wide (rail only, since
    // the sessions column + panel covers under the one-open rule at 1000 px).
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.goto(`${s.url}?s=${encodeURIComponent(`claude-code:${beside.id}`)}`);
    await live(page);
    await page.locator("[data-tree-toggle]").click();
    await expect(page.locator("#tree-col")).toHaveCount(0);
    await expect(page.locator(".panel")).toBeVisible();
    const bar = page.locator(".main .sess-bar");
    const title = bar.locator(".bar-title");
    const conn = bar.locator(".bar-conn");
    const words = conn.locator(".bar-conn-label");
    const actions = bar.locator(".bar-actions");
    const edges = (el: Locator) =>
      el.evaluate((e) => {
        const b = e.getBoundingClientRect();
        return { left: b.left, right: b.right, wide: Math.round(b.width), tall: Math.round(b.height) };
      });
    /** Whether the element's text is cut (an ellipsis stands in for some of it). */
    const cut = (el: Locator) => el.evaluate((e) => e.scrollWidth > e.clientWidth);
    /** The status ends before the bar's own buttons begin, and the bar is one row. */
    const clear = async () => {
      expect((await edges(conn)).right).toBeLessThanOrEqual((await edges(actions)).left);
      expect((await edges(bar)).tall, "the bar is as tall as it was").toBe(before.bar.tall);
    };
    await expect(bar.locator(".bar-meta")).toBeVisible();
    const before = { bar: await edges(bar), title: await edges(title) };
    const cutStream = async () => {
      await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
      await page.evaluate(() => window.__streams.cut());
      await down(page);
      await expect(conn).toBeVisible();
    };
    const back = async () => {
      await page.unroute("**/api/ui/stream");
      await page.evaluate(() => document.querySelector<HTMLButtonElement>(".bar-conn button")?.click());
      await up(page);
      await expect(conn).toHaveCount(0);
    };

    await cutStream();
    // The words and Retry are whole and end before the bar's own buttons; the title made the room.
    await expect(words).toHaveText("Reconnecting…");
    expect(await cut(words), "the words are whole").toBe(false);
    await expect(retry(page)).toBeVisible();
    expect((await edges(conn.getByRole("button"))).right).toBeLessThanOrEqual((await edges(actions)).left);
    await clear();
    const narrowed = (await edges(title)).wide;
    expect(narrowed).toBeLessThan(before.title.wide);
    expect(narrowed).toBeGreaterThan(40);

    // The narrowest window a mouse has: what is left for the title is less than its glyph
    // and a letter, so it steps aside whole. The words and Retry are still whole.
    await page.setViewportSize({ width: 845, height: 800 });
    await expect.poll(async () => (await edges(title)).wide).toBe(0);
    expect(await cut(words)).toBe(false);
    await expect(retry(page)).toBeVisible();
    await clear();
    await page.setViewportSize({ width: 1000, height: 800 });
    await back();
    await expect(bar.locator(".bar-meta")).toBeVisible();
    expect((await edges(title)).wide).toBe(before.title.wide);

    // The Files drawer open too, in a laptop's window: the column has no room for Retry,
    // nor for a syllable of the words. The dot stands alone, and nothing lands on the buttons.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("[data-tree-toggle]").click();
    await expect(page.locator("#tree-col")).toBeVisible();
    await bar.getByRole("button", { name: "Files" }).click();
    await expect(page.locator(".page.session > .files")).toBeVisible();
    await expect.poll(async () => (await edges(bar)).wide).toBeLessThan(200);
    await cutStream();
    await expect(conn.locator(".conn-dot")).toBeVisible();
    await expect(conn.getByRole("button")).toHaveCount(0);
    await expect(words).toBeHidden();
    await clear();
    // Room again: the words and Retry are back while it is still down.
    await bar.getByRole("button", { name: "Files" }).click();
    await expect(retry(page)).toBeVisible();
    await expect(words).toBeVisible();
    expect(await cut(words)).toBe(false);
    await clear();
    await back();
  });

  test("a stream open in name only: out of the back/forward cache, awake again, shown after a long time, the page asks", async ({
    context,
    page,
  }) => {
    await tapStreams(context);
    await page.clock.install();
    const s = new Feed(BASE, await demoToken(), "lab-mac", "Three long builds");
    await s.post(s.ev("session.started", { source: "startup" }, "SessionStart"));
    const asked = reads(page, s.id);
    await page.goto(s.url);
    await live(page);
    // The stream can be live before the initial timeline read. That read must miss Build 0 too.
    await expect(page.locator(".page.session .sess-where")).toHaveAttribute("data-events", "1");
    const turns = page.locator(".page.session .turn");
    /** Frames stop arriving with nobody told, and a turn starts that the page never hears of. */
    const missed = async (n: number) => {
      await page.evaluate(() => window.__streams.mute());
      await s.post(
        s.ev("turn.started", { turn_id: `p${n}`, prompt_chars: 7, submitted_by: "user" }, "UserPromptSubmit", {
          ago: 300,
        }),
        s.ev("turn.progress", { turn: n, user: `Build ${n}`, assistant: "" }, "UserPromptSubmit", { ago: 300 }),
        s.ev("tool.started", { tool: "Bash", call_id: `toolu_${n}`, turn_id: `p${n}` }, "PreToolUse", { ago: 100 }),
      );
      // The page reads idle still, and still calls itself live.
      await expect(ring(page)).toHaveClass(/dot--idle/);
      await expect(turns).toHaveCount(n);
      await expect(page.locator(".conn").first()).toHaveText("live");
    };
    const caughtUp = async (n: number) => {
      await expect(ring(page)).toHaveClass(/dot--working/);
      await expect(turns).toHaveCount(n + 1);
      await expect(page.locator(".page.session .turn--live")).toContainText(`Build ${n}`);
      expect(asked.n, "one read each time the page comes back").toBe(n + 2);
      await s.post(
        s.ev("turn.ended", { turn_id: `p${n}`, reason: "stop", background: 0 }, "Stop", { ago: 0 }),
        s.ev("turn.transcript", { turn: n, user: `Build ${n}`, assistant: `Build ${n} passed.` }, "Stop", { ago: 0 }),
      );
      await expect(ring(page)).toHaveClass(/dot--idle/);
      await expect(reply(page)).toContainText(`Build ${n} passed.`);
    };

    // Restored from the back/forward cache.
    await missed(0);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await caughtUp(0);

    // The laptop slept for an hour with the tab in front.
    await missed(1);
    await page.clock.fastForward("01:00:00");
    await caughtUp(1);

    // The tab was hidden for five minutes, then shown.
    await missed(2);
    const visible = (state: "hidden" | "visible") =>
      page.evaluate((v) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
        document.dispatchEvent(new Event("visibilitychange"));
      }, state);
    await visible("hidden");
    await page.clock.fastForward("05:00");
    await expect(turns).toHaveCount(2);
    await visible("visible");
    await caughtUp(2);
  });
});

test.describe("a message across a dropped stream", () => {
  test.use({ baseURL: CONTROL_BASE });

  test("taken before the drop, delivered during it: back, it reads delivered with its reply, and the composer waited", async ({
    context,
    page,
  }) => {
    const m = await takenMessage(context, page);
    await box(page).fill("then tag the release");

    await offline(context, page);
    // No prompt is open: the line under the field says what follows here, once, and holds
    // no action (the state and its Retry are the bar's).
    const foot = page.locator(".ctl-foot[data-reason=stream]");
    await expect(foot.locator(".ctl-hint")).toHaveText("You can send once the connection is back.");
    await expect(foot.locator("button, a")).toHaveCount(0);
    await expect(page.getByText("connection is back")).toHaveCount(1);
    await expect(barConn(page)).toContainText("Offline");
    await expect(retry(page)).toHaveCount(1);
    await expect(box(page)).toBeDisabled();
    await expect(box(page)).toHaveValue("then tag the release");
    await expect(send(page)).toBeDisabled();
    await expect(m.status.locator(".spinner")).toHaveCSS("animation-play-state", "paused");

    // The machine answers and finishes while the page hears nothing.
    await m.finish();
    await expect(m.status).toHaveAttribute("data-sent-state", "taken");

    await context.setOffline(false);
    await up(page);
    await live(page);
    await expect(m.status).toHaveAttribute("data-sent-state", "delivered");
    await expect(reply(page)).toContainText("All 212 tests pass.");
    await expect(page.locator(".ctl-foot[data-reason=stream]")).toHaveCount(0);
    await expect(box(page)).toBeEnabled();
    await expect(box(page)).toHaveValue("then tag the release");
    await m.stop();
  });
});

test.describe("a prompt across a dropped stream", () => {
  test.use({ baseURL: CONTROL_BASE });

  test("a blip changes nothing; a drop is said once: the bar's words and Retry, one sentence on the card, and nothing offered that would be refused", async ({
    context,
    page,
  }) => {
    await seenSetupHere(context);
    await tapStreams(context);
    const key = await passkeyPage(context, page);
    const d = await fakeDaemon(key, {
      name: `ask-${randomUUID().slice(0, 6)}`,
      harnesses: ["claude-code", "codex"],
      ask: true,
      handoff: true,
    });
    const s = await askingSession(new Feed(CONTROL_BASE, await sinkToken(), d.name, "Deploy the webhook fix"));
    await page.goto(`${CONTROL_BASE}${s.url}`);
    await live(page);
    const card = page.locator('.ctl-answer[data-attention="att_deploy"]');
    const allow = card.locator(".btn--allow");
    const deny = card.locator(".btn--deny");
    const note = card.locator(".ctl-answer-note");
    const ask = page.locator("[data-ctl-ask]");
    await expect(allow).toBeEnabled();
    await expect(deny).toBeEnabled();
    await expect(box(page)).toBeEnabled();
    await expect(ask).toBeVisible();

    // A drop that is over in 200 ms: nothing is said and nothing turns off, at any moment.
    await page.evaluate(() => {
      const seen = new Set<string>();
      (window as unknown as { __seen: Set<string> }).__seen = seen;
      const look = () => {
        if (document.querySelector(".bar-conn")) seen.add("the bar says it");
        if (document.querySelector(".ctl-foot[data-reason=stream], .ctl-answer-note")) seen.add("the strip says it");
        if (!document.querySelector("[data-ctl-ask]")) seen.add("Ask another agent went");
        if (document.querySelector<HTMLButtonElement>(".ctl .btn--allow")?.disabled) seen.add("Allow is off");
        if (document.querySelector<HTMLTextAreaElement>(".ctl-ask textarea")?.disabled) seen.add("the field is off");
        if (document.documentElement.dataset.stream) seen.add("the page is marked down");
      };
      new MutationObserver(look).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      window.__streams.blip(200);
    });
    // The blip, the grace it stayed inside, and the transport's own reopen a second later.
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => [...(window as unknown as { __seen: Set<string> }).__seen])).toEqual([]);
    await expect(page.locator("[data-conn-announcer]")).toHaveText("");

    // The receiver stops answering.
    await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
    await page.evaluate(() => window.__streams.cut());
    await down(page);
    // The bar says which state it is and holds the one Retry.
    await expect(barConn(page)).toContainText("Reconnecting…");
    await expect(retry(page)).toHaveCount(1);
    await footIsADot(page);
    // The card says what follows from it, once; Allow and Deny wait and are described by it.
    await expect(note).toHaveText("You can answer once the connection is back.");
    await expect(page.getByText("connection is back")).toHaveCount(1);
    const noteId = (await note.getAttribute("id"))!;
    await expect(allow).toBeDisabled();
    await expect(deny).toBeDisabled();
    await expect(allow).toHaveAttribute("aria-describedby", noteId);
    await expect(deny).toHaveAttribute("aria-describedby", noteId);
    // Nothing under the field repeats it, and nothing is offered that would only be refused.
    await expect(page.locator(".ctl-foot[data-reason=stream]")).toHaveCount(0);
    await expect(page.locator(".ctl-foot")).toHaveCount(0);
    await expect(ask).toHaveCount(0);
    await expect(box(page)).toBeDisabled();
    // The session's menu says the same of its Allow.
    await page.locator(".sess-bar").getByRole("button", { name: "More actions" }).click();
    const item = page.getByRole("menuitem", { name: /^Allow/ });
    await expect(item).toHaveAttribute("aria-disabled", "true");
    await expect(item).toHaveAttribute("aria-description", "You can answer once the connection is back.");
    await page.keyboard.press("Escape");

    // Back: the card is the prompt's again, and so is everything under it.
    await page.unroute("**/api/ui/stream");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".bar-conn button")?.click());
    await up(page);
    await expect(barConn(page)).toHaveCount(0);
    await expect(note).toHaveCount(0);
    await expect(allow).toBeEnabled();
    await expect(deny).toBeEnabled();
    await expect(box(page)).toBeEnabled();
    await expect(ask).toBeVisible();
    await d.stop();
  });

  test("Ask another agent, open when the stream drops, waits for it and says so", async ({ context, page }) => {
    await seenSetupHere(context);
    await tapStreams(context);
    const key = await passkeyPage(context, page);
    // A machine that asks, with a folder a new session may start in.
    const d = await fakeDaemon(key, {
      name: `ask-${randomUUID().slice(0, 6)}`,
      harnesses: ["claude-code", "codex"],
      folders: ["/Users/e2e/code"],
      mode: "auto",
      ask: true,
      handoff: true,
    });
    const s = new Feed(CONTROL_BASE, await sinkToken(), d.name, "Check the refund rounding");
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      ...s.turn(0, "Check the rounding", "It floors."),
    );
    await page.goto(`${CONTROL_BASE}${s.url}`);
    await live(page);
    await page.locator("[data-ctl-ask]").click();
    const sheet = page.getByRole("dialog", { name: "Ask another agent" });
    await expect(sheet).toBeVisible();
    await sheet.locator("[data-hs-text]").fill("Is flooring right here?");
    const start = sheet.locator(".ns-start");
    await expect(start).toBeEnabled();
    await expect(sheet.locator(".ns-status")).toHaveText(`${d.name} is listening.`);

    await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
    await page.evaluate(() => window.__streams.cut());
    await down(page);
    await expect(start).toBeDisabled();
    await expect(sheet.locator(".ns-status")).toHaveText("You can ask once the connection is back.");

    await page.unroute("**/api/ui/stream");
    await up(page);
    await expect(start).toBeEnabled();
    await expect(sheet.locator(".ns-status")).toHaveText(`${d.name} is listening.`);
    await d.stop();
  });

  test("with no prompt open, the sentence stands where Ask another agent… stood, and the field holds still", async ({
    context,
    page,
  }) => {
    await seenSetupHere(context);
    await tapStreams(context);
    const key = await passkeyPage(context, page);
    const d = await fakeDaemon(key, {
      name: `ask-${randomUUID().slice(0, 6)}`,
      harnesses: ["claude-code", "codex"],
      ask: true,
      handoff: true,
    });
    const s = new Feed(CONTROL_BASE, await sinkToken(), d.name, "Check the refund rounding");
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      ...s.turn(0, "Check the rounding", "It floors."),
    );
    await page.goto(`${CONTROL_BASE}${s.url}`);
    await live(page);
    const ask = page.locator("[data-ctl-ask]");
    const foot = page.locator(".ctl-foot");
    await expect(ask).toBeVisible();
    await expect(box(page)).toBeEnabled();
    const at = async () => {
      const field = (await box(page).boundingBox())!;
      const line = (await foot.boundingBox())!;
      return { field: Math.round(field.y), line: Math.round(line.height) };
    };
    const before = await at();

    await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
    await page.evaluate(() => window.__streams.cut());
    await down(page);
    await expect(foot.locator(".ctl-hint")).toHaveText("You can send once the connection is back.");
    await expect(ask).toHaveCount(0);
    await expect(foot.locator("button, a")).toHaveCount(0);
    expect(await at()).toEqual(before);

    await page.unroute("**/api/ui/stream");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".bar-conn button")?.click());
    await up(page);
    await expect(ask).toBeVisible();
    await expect(page.locator(".ctl-foot[data-reason=stream]")).toHaveCount(0);
    expect(await at()).toEqual(before);
    await d.stop();
  });
});

test.describe("the board across a dropped stream", () => {
  test("the rows and the line for an offline machine keep their place and go quiet together", async ({
    context,
    page,
  }) => {
    await seenSetupHere(context);
    await tapStreams(context);
    const key = await passkeyPage(context, page);
    // A paired machine that stopped polling, with a turn running on it: the board's quiet line.
    const d = await fakeDaemon(
      key,
      { name: `gone-${randomUUID().slice(0, 6)}`, harnesses: ["claude-code"] },
      { offline: true },
    );
    const s = new Feed(CONTROL_BASE, await sinkToken(), d.name, "Run the suite", 20_000);
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      s.ev("turn.started", { turn_id: "p0", prompt_chars: 20, submitted_by: "user" }, "UserPromptSubmit"),
      s.ev("turn.progress", { turn: 0, user: "Run the whole suite.", assistant: "" }, "UserPromptSubmit"),
    );
    await page.goto(`${CONTROL_BASE}/`);
    await live(page);
    const line = page.locator(".offline-line");
    const words = line.locator(".offline-line-text");
    const row = page.locator("article.card").first();
    await expect(line).toBeVisible();
    await expect(row).toBeVisible();
    // Held still under the pointer, as a board being read is (other tests' sessions land
    // here too), and read once its rows have settled in.
    await holdBoard(page);
    await page.locator(".board-list").evaluate((list) =>
      Promise.all(
        list
          .getAnimations({ subtree: true })
          .filter((a) => a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
          .map((a) => a.finished.catch(() => null)),
      ).then(() => null),
    );
    const at = async () => ({
      line: Math.round((await line.boundingBox())!.y),
      row: Math.round((await row.boundingBox())!.y),
    });
    const before = await at();
    const lit = await words.evaluate((el) => getComputedStyle(el).color);

    await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
    await page.evaluate(() => window.__streams.cut());
    await down(page);
    await expect(page.locator(".page.board")).toHaveClass(/board--down/);
    await expect(barConn(page)).toContainText("Reconnecting…");
    // The line is the last thing known, like the rows: still there, in their quiet tier.
    await expect(line).toBeVisible();
    const quiet = await row.locator(".card-title").evaluate((el) => getComputedStyle(el).color);
    expect(quiet).not.toBe(lit);
    await expect(words).toHaveCSS("color", quiet);
    expect(await at()).toEqual(before);

    await page.unroute("**/api/ui/stream");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".bar-conn button")?.click());
    await up(page);
    await expect(words).toHaveCSS("color", lit);
    expect(await at()).toEqual(before);
    await d.stop();
  });

  test("in a window too tight for the bar's words and its tools, the search gives them its room and the bar keeps its height", async ({
    context,
    page,
  }) => {
    await tapStreams(context);
    // A window near its narrowest: the compact rail, and a bar whose search and filters fill its row.
    await page.setViewportSize({ width: 760, height: 800 });
    await page.goto(`${BASE}/`);
    await live(page);
    await expect(page.locator("section.group").first()).toBeVisible();
    const bar = page.locator(".page.board > .bar");
    const search = bar.locator(".bar-tools > .search");
    await expect(bar.locator(".bar-tools .lens-chip")).toBeVisible();
    await expect(bar.locator(".bar-tools .filter-btn:not(.board-group-menu)")).toBeVisible();
    const tall = async () => Math.round((await bar.boundingBox())!.height);
    const wide = async () => Math.round((await search.boundingBox())!.width);
    const before = { tall: await tall(), wide: await wide() };

    await page.route("**/api/ui/stream", (route) => route.abort("connectionrefused"));
    await page.evaluate(() => window.__streams.cut());
    await down(page);
    await expect(barConn(page)).toBeVisible();
    await expect(barConn(page)).toContainText("Reconnecting…");
    expect(await tall(), "the bar is as tall as it was").toBe(before.tall);
    expect(await wide(), "the search made the room").toBeLessThan(before.wide);
    // Still a field: its glyph, and room to type once it has the focus.
    expect(await wide()).toBeGreaterThanOrEqual(54);

    await page.unroute("**/api/ui/stream");
    await page.evaluate(() => document.querySelector<HTMLButtonElement>(".bar-conn button")?.click());
    await up(page);
    await expect(barConn(page)).toHaveCount(0);
    expect(await tall()).toBe(before.tall);
    await expect.poll(wide).toBe(before.wide);
  });
});

/** A turn whose Bash call waits on the person's Allow: Claude Code fires PreToolUse before
 *  it asks, so the call has started and has not run. */
async function askingSession(on?: Feed): Promise<Feed> {
  const s = on ?? new Feed(BASE, await demoToken(), "lab-mac", "Deploy the webhook fix");
  await s.post(
    s.ev("session.started", { source: "startup" }, "SessionStart"),
    s.ev("turn.started", { turn_id: "p0", prompt_chars: 30, submitted_by: "user" }, "UserPromptSubmit"),
    s.ev("turn.progress", { turn: 0, user: "Fix the webhook, then deploy.", assistant: "" }, "UserPromptSubmit"),
    s.ev(
      "tool.started",
      { tool: "Read", call_id: "toolu_r", turn_id: "p0", input: { file_path: "src/a.ts" } },
      "PreToolUse",
    ),
    s.ev("tool.ended", { tool: "Read", call_id: "toolu_r", turn_id: "p0", ok: true, ms: 40 }, "PostToolUse"),
    s.ev(
      "tool.started",
      { tool: "Bash", call_id: "toolu_d", turn_id: "p0", input: { command: "npm run deploy" } },
      "PreToolUse",
      { ago: 6000 },
    ),
    s.ev(
      "attention.needed",
      { attention_id: "att_deploy", kind: "permission", tool: "Bash", message: "npm run deploy" },
      "PermissionRequest",
      { ago: 5000 },
    ),
  );
  return s;
}
/** The page in Simple mode (the suite starts every device in Advanced), read again. */
async function simple(page: Page): Promise<void> {
  await page.evaluate(() => localStorage.setItem("sessionpipe-gui.settings", JSON.stringify({ mode: "simple" })));
  await page.reload();
  await live(page);
}
/** Where the tools line's words start. */
const wordsAt = async (line: Locator): Promise<number> =>
  (await line.locator(":scope > span:not([class])").boundingBox())!.x;
/** Turn p0 ends, and its call with no end with it. */
const endP0 = (s: Feed, tool: string, call: string) =>
  s.post(
    s.ev("tool.ended", { tool, call_id: call, turn_id: "p0", ok: true, ms: 900 }, "PostToolUse"),
    s.ev("turn.ended", { turn_id: "p0", reason: "stop", background: 0 }, "Stop"),
  );

test.describe("a tool with no end, while nothing runs it", () => {
  test.use({ baseURL: BASE });

  test("waiting on the person's Allow, it is asking: no spinner, no clock, and the line says so", async ({ page }) => {
    await page.clock.install();
    const s = await askingSession();
    await page.goto(s.url);
    await live(page);
    await expect(ring(page)).toHaveClass(/dot--needs_you/);
    const view = page.locator(".page.session");
    // The full interface: the row's glyph is the needs-you disc, and it counts no time.
    const row = view.locator(".turn--live li.tool").last();
    await expect(row.locator(".tool-status")).toHaveAttribute("aria-label", "asking");
    await expect(view.locator(".tool-status.is-run")).toHaveCount(0);
    await expect(row.locator(".tool-dur")).toHaveCount(0);
    await page.clock.fastForward(5000);
    await expect(row.locator(".tool-dur")).toHaveCount(0);

    // Simple: the tools line asks too, its glyph in the chevron's place.
    await simple(page);
    const line = view.locator(".chat-tools-sum").last();
    await expect(line).toHaveText("Asking to run Bash");
    await expect(line.locator(".dot--needs_you")).toHaveCount(1);
    await expect(line.locator(".spinner, .chev")).toHaveCount(0);
    await expect(view.locator(".tool-status.is-run")).toHaveCount(0);
    const asking = await wordsAt(line);
    await line.click();
    const opened = view.locator(".chat-tools li.tool").last();
    await expect(opened).toBeVisible();
    await expect(opened.locator(".tool-status")).toHaveAttribute("aria-label", "asking");
    // No time, and no empty column for one: the chevron ends the row.
    await expect(opened.locator(".tool-dur")).toHaveCount(0);
    await page.clock.fastForward(5000);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(opened.locator(".tool-dur")).toHaveCount(0);
    // Its chevron ends the row where the Read row's does, after that row's time.
    const read = view.locator(".chat-tools li.tool").first();
    await expect(read.locator(".tool-dur")).toHaveCount(1);
    const [readChev, chev] = await Promise.all([
      read.locator("summary .chev").boundingBox(),
      opened.locator("summary .chev").boundingBox(),
    ]);
    expect(Math.round(chev!.x)).toBe(Math.round(readChev!.x));

    // Allowed, the call runs and the turn ends: the words stay where they were.
    await s.post(s.ev("attention.cleared", { attention_id: "att_deploy", how: "answered" }, "PreToolUse"));
    await endP0(s, "Bash", "toolu_d");
    await expect(line).toHaveText("Ran 2 tools");
    expect(Math.abs((await wordsAt(line)) - asking), "the words did not move").toBeLessThanOrEqual(1);
  });

  test("in a session gone quiet, it is quiet for as long as nothing came", async ({ page }) => {
    const s = new Feed(BASE, await demoToken(), "lab-mac", "Build the release", 40 * 60_000);
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      s.ev("turn.started", { turn_id: "p0", prompt_chars: 20, submitted_by: "user" }, "UserPromptSubmit"),
      s.ev("turn.progress", { turn: 0, user: "Build the release.", assistant: "" }, "UserPromptSubmit"),
      s.ev(
        "tool.started",
        { tool: "Bash", call_id: "toolu_b", turn_id: "p0", input: { command: "npm run build" } },
        "PreToolUse",
      ),
    );
    await page.goto(s.url);
    await live(page);
    await expect(ring(page)).toHaveClass(/dot--stale/);
    const view = page.locator(".page.session");
    await expect(view.locator(".tool-status.is-run")).toHaveCount(0);
    await expect(view.locator(".turn--live li.tool").last().locator(".tool-status")).toHaveAttribute(
      "aria-label",
      "quiet",
    );
    await simple(page);
    const line = view.locator(".chat-tools-sum").last();
    await expect(line).toHaveText(/^Bash · quiet for \d+ m/);
    await expect(line.locator(".dot--stale")).toHaveCount(1);
    await expect(line.locator(".spinner")).toHaveCount(0);
    const quiet = await wordsAt(line);
    await endP0(s, "Bash", "toolu_b");
    await expect(line).toHaveText("Ran 1 tool");
    expect(Math.abs((await wordsAt(line)) - quiet), "the words did not move").toBeLessThanOrEqual(1);
  });

  test("in a stopped turn, a subagent's call stops with it, unless the agent was heard from since", async ({
    page,
  }) => {
    const s = new Feed(BASE, await demoToken(), "lab-mac", "Survey the cache paths", 60_000);
    const agentTool = (agent: string, tool: string, call: string, o?: { ago: number }) =>
      s.ev("tool.started", { tool, call_id: call, turn_id: "p0", agent_id: agent, input: {} }, "PreToolUse", o);
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      s.ev("turn.started", { turn_id: "p0", prompt_chars: 24, submitted_by: "user" }, "UserPromptSubmit"),
      s.ev("turn.progress", { turn: 0, user: "Survey the cache paths.", assistant: "" }, "UserPromptSubmit"),
      s.ev("subagent.started", { agent_type: "Explore", agent_id: "ag_fg", turn_id: "p0" }, "SubagentStart"),
      agentTool("ag_fg", "Grep", "toolu_g"),
      s.ev("subagent.started", { agent_type: "general-purpose", agent_id: "ag_bg", turn_id: "p0" }, "SubagentStart"),
      s.ev("turn.ended", { turn_id: "p0", reason: "interrupt", background: 1 }, "Stop", { ago: 3000 }),
      // One in the background works on after the Esc.
      agentTool("ag_bg", "Read", "toolu_b", { ago: 2000 }),
    );
    await page.goto(s.url);
    await live(page);
    const view = page.locator(".page.session");
    const status = (agent: string) => view.locator(`.agent-block[data-agent="${agent}"] li.tool .tool-status`);
    await expect(status("ag_bg")).toHaveAttribute("aria-label", "running");
    await expect(status("ag_fg")).toHaveAttribute("aria-label", "stopped");
    await expect(view.locator(".tool-status.is-run")).toHaveCount(1);
  });

  test("on a machine with no control, a working session's tool still runs, and the line starts where it will once it ran", async ({
    page,
  }) => {
    const s = await runningSession();
    await page.goto(s.url);
    await live(page);
    await simple(page);
    const view = page.locator(".page.session");
    // An event-only machine has no heartbeat: it is never offline, so nothing stands still.
    await expect(view).not.toHaveAttribute("data-machine", /./);
    const line = view.locator(".chat-tools-sum").last();
    await expect(line).toHaveText("Running Bash");
    await expect(line.locator(".spinner")).toHaveCSS("animation-play-state", "running");
    await expect(view.locator(".turn--live .tool-status.is-run")).toHaveCount(1);
    const running = await wordsAt(line);
    await endTurn(s);
    await expect(line).toHaveText("Ran 1 tool");
    await expect(line.locator(".spinner")).toHaveCount(0);
    expect(Math.abs((await wordsAt(line)) - running), "the words did not move").toBeLessThanOrEqual(1);
  });
});

test.describe("a tool with no end, its computer offline", () => {
  test.use({ baseURL: CONTROL_BASE });

  test("its ring stands still and it shows no time; the control below still moves", async ({ context, page }) => {
    await seenSetupHere(context);
    const key = await passkeyPage(context, page);
    const d = await fakeDaemon(
      key,
      { name: `quiet-${randomUUID().slice(0, 6)}`, harnesses: ["claude-code"] },
      { offline: true },
    );
    const s = new Feed(CONTROL_BASE, await sinkToken(), d.name, "Run the suite");
    await s.post(
      s.ev("session.started", { source: "startup" }, "SessionStart"),
      s.ev("turn.started", { turn_id: "p0", prompt_chars: 20, submitted_by: "user" }, "UserPromptSubmit"),
      s.ev("turn.progress", { turn: 0, user: "Run the whole suite.", assistant: "" }, "UserPromptSubmit"),
      s.ev(
        "tool.started",
        { tool: "Bash", call_id: "toolu_t", turn_id: "p0", input: { command: "npm test" } },
        "PreToolUse",
        { ago: 4000 },
      ),
    );
    await page.clock.install();
    await page.goto(`${CONTROL_BASE}${s.url}`);
    await live(page);
    const view = page.locator(".page.session");
    await expect(page.locator(".ctl-foot")).toContainText("is offline");
    await expect(view).toHaveAttribute("data-machine", "offline");
    const row = view.locator(".turn--live li.tool").last();
    await expect(row.locator(".tool-status.is-run .spinner")).toHaveCSS("animation-play-state", "paused");
    await expect(ring(page)).toHaveCSS("animation-play-state", "paused");
    // The last heard of the call is its own start: a time held there would read "<0.1 s".
    await expect(row.locator(".tool-dur")).toHaveCount(0);
    await page.clock.fastForward(5000);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(row.locator(".tool-dur")).toHaveCount(0);

    // It asks. The title's disc settles in (an arrival is not held) and stands dimmed with
    // the session's rings; Allow still works (the answer waits for the computer), so the
    // card's disc is not dimmed, nor would a press's spinner stand still.
    await s.post(
      s.ev(
        "attention.needed",
        { attention_id: "att_t", kind: "permission", tool: "Bash", message: "npm test" },
        "PermissionRequest",
      ),
    );
    await expect(ring(page)).toHaveClass(/dot--needs_you/);
    await expect(ring(page)).toHaveCSS("opacity", "0.55");
    const disc = page.locator(".sess-ctl .ctl-q .dot--needs_you");
    await expect(disc).toBeVisible();
    await expect(disc).toHaveCSS("opacity", "1");
    await expect(disc).toHaveCSS("animation-play-state", "running");

    // Over, the session has nothing that runs: nothing of it is dimmed.
    await s.post(s.ev("attention.cleared", { attention_id: "att_t", how: "answered" }, "PreToolUse"));
    await endP0(s, "Bash", "toolu_t");
    await expect(view).not.toHaveAttribute("data-machine", /./);
    await expect(ring(page)).toHaveCSS("opacity", "1");
    await d.stop();
  });
});

// The same two drops as pictures (STALE_SHOTS=<dir>): the page down, and back, at each size.
for (const [size, viewport] of Object.entries(SIZES)) {
  test.describe(`pictures, ${size}`, () => {
    test.skip(!SHOTS, "STALE_SHOTS=<dir> writes them");
    test.use({ viewport });

    test("a turn running: offline, then back", async ({ context, page }) => {
      await tapStreams(context);
      const s = await runningSession();
      await page.goto(`${BASE}${s.url}`);
      await live(page);
      await expect(page.locator(".page.session .turn--live .tool-status.is-run")).toHaveCount(1);
      await box(page).fill(DRAFT);
      await offline(context, page);
      await shot(page, "offline-mid-turn");
      await endTurn(s);
      await context.setOffline(false);
      await up(page);
      await expect(reply(page)).toContainText("212 tests pass");
      await expect(ring(page)).toHaveClass(/dot--idle/);
      await shot(page, "recovered-mid-turn");
    });

    test("a message taken: offline, then back, delivered", async ({ context, page }) => {
      const m = await takenMessage(context, page);
      await box(page).fill("then tag the release");
      await offline(context, page);
      await shot(page, "offline-message");
      await m.finish();
      await context.setOffline(false);
      await up(page);
      await expect(m.status).toHaveAttribute("data-sent-state", "delivered");
      await expect(reply(page)).toContainText("All 212 tests pass.");
      await shot(page, "recovered-message");
      await m.stop();
    });
  });
}
