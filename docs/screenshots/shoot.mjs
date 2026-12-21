// SPDX-License-Identifier: Apache-2.0
// The README screenshots, from a GUI running in demo mode (see README.md in this folder):
//   node docs/screenshots/shoot.mjs --base http://localhost:7391 \
//     [--themes ../sessionpipe-gui-themes/docs/screenshots] [--out docs/screenshots] [--no-gif] \
//     [--screens DIR] [--scheme dark|light] [--light a.png,b.png] [--only a.png,b.png]
// Desktop shots are 1440 × 900 at 1.5×, phone shots 393 × 852 at 2×, all on the
// default (Machined) skin, which follows the appearance: `--scheme` is the appearance
// every shot gets (dark), `--light` names the shots taken in light instead (by default the
// ones the README shows light), `--only` takes just the named ones. Only demo data ever
// reaches the images: one extra session is posted through the receiver so a permission
// prompt is open for the board, the inbox and the sessions, the demo machine it names is
// enrolled through the test door so its Allow / Deny and New session are live, and search
// reads a generated history home (the server's --search-home), never a real one.
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, devices } from "@playwright/test";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .map((a, i, all) =>
      a.startsWith("--")
        ? [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? true : all[i + 1]]
        : null,
    )
    .filter(Boolean),
);
const BASE = args.base ?? "http://localhost:7391";
if (new URL(BASE).hostname !== "localhost") throw new Error("Use the throwaway demo server on localhost");
const OUT = path.resolve(args.out ?? "docs/screenshots");
const THEMES = args.themes ? path.resolve(args.themes) : null;
const GIF = !args["no-gif"];
const ffmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
if (GIF && !ffmpeg) console.warn("Install ffmpeg to capture the two GIFs");
const DEFAULT_SCHEME = args.scheme === "light" ? "light" : "dark";
const DEFAULT_LIGHT = [
  "board.png",
  "board.gif",
  "shelves.png",
  "project-start.png",
  "triggers.png",
  "devices.png",
  "search.png",
  "session-simple.png",
  "inbox.png",
  "review.png",
  "labels.png",
  "phone-session.png",
];
const LIGHT = new Set(
  typeof args.light === "string"
    ? args.light
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : args.light === true
      ? []
      : DEFAULT_LIGHT,
);
const ONLY =
  typeof args.only === "string"
    ? new Set(
        args.only
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;
const wanted = (file) => !ONLY || ONLY.has(file);
/** The appearance a shot is taken in. */
const schemeOf = (file) => (LIGHT.has(file) ? "light" : DEFAULT_SCHEME);
mkdirSync(OUT, { recursive: true });
if (THEMES) mkdirSync(THEMES, { recursive: true });

const SETUP_SEEN = "sessionpipe-gui.setup.seen";
const SETTINGS = "sessionpipe-gui.settings";
const THEME = "sessionpipe-gui.theme";

const log = (s) => process.stdout.write(`${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- data: one open permission, on a machine the test door paired ----------

const info = await (await fetch(`${BASE}/api/ui/info`)).json();
const CONTROL = `${BASE}/api/sessionpipe/v1/control`;

/** A passkey the pages "hold" and studio-mac trusts, so New session and the composer read as
 *  they do on a paired device. Its public half only: the shots never sign anything. */
const DEMO_KEY = {
  id: "demo_passkey_studio_0000",
  alg: -7,
  spki: generateKeyPairSync("ec", { namedCurve: "P-256" })
    .publicKey.export({ type: "spki", format: "der" })
    .toString("base64url"),
};

async function enrollMachine(name) {
  // The door wants a machine id in the protocol's shape; the hello below gives the row its name.
  const id = `m_${name.replace(/[^A-Za-z0-9_-]/g, "_")}_demo_000000000`;
  const r = await fetch(`${CONTROL}/_test/enroll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ machine: id, key: DEMO_KEY, name: "studio passkey" }),
  });
  if (!r.ok) return null;
  const { machine, token } = await r.json();
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const hello = await fetch(`${CONTROL}/hello`, {
    method: "POST",
    headers: auth,
    // What a sessionpipe 0.9 daemon says: no start options yet (those are 0.10), so New
    // session shows the one line instead of Permission and Model.
    body: JSON.stringify({
      name,
      harnesses: ["claude-code", "codex", "antigravity"],
      modes: ["waiter"],
      mode: "safe",
      folders: ["/work/billing", "/work/search-api", "/work/mobile"],
      files: true,
      keys: [],
      version: "0.9.0",
      waiting: [],
    }),
  });
  if (!hello.ok) throw new Error(await hello.text());
  // A poll keeps the demo machine online for 50 seconds.
  const poll = () =>
    fetch(`${CONTROL}?machine=${encodeURIComponent(machine)}&wait=0`, { headers: auth }).catch(() => {});
  await poll();
  const t = setInterval(poll, 20_000);
  t.unref();
  return machine;
}

let seqNo = 0;
const ulid = () => {
  const C = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let t = Date.now();
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = C[t % 32] + head;
    t = Math.floor(t / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i++) tail += C[Math.floor(Math.random() * 32)];
  return head + tail;
};

/** A Claude Code session on studio-mac that has just asked before running a deploy. */
async function postNeedsYou() {
  const id = "4f1c2a9e-7d3b-4e8a-9c21-5b6d7e8f9a01";
  const turnId = "01J9ZK3Q7WXYZ0123456789ABC";
  const callId = "toolu_01Deploy7h2k9m4n6p8q";
  const start = Date.now() - 95_000;
  const account = (await snapshot()).find(
    (s) => s.machine === "studio-mac" && s.harness === "claude-code" && s.accountId,
  );
  const session = {
    account_id: account?.accountId,
    id,
    machine: "studio-mac",
    cwd: "/work/search-api",
    repo: "github.com/acme/search-api",
    branch: "perf/bm25-cache",
    model: "claude-fable-5-1",
    title: "Stage BM25",
    title_source: "custom",
  };
  const ev = (type, data, offset, hook) => ({
    protocol: 1,
    id: ulid(),
    type,
    time: new Date(start + offset).toISOString(),
    tier: 3,
    harness: { name: "claude-code", version: "2.1.296", event: hook },
    session: { ...session, seq: seqNo++ },
    privacy: { rulesets: ["secrets@1"], pii: false },
    data,
  });
  const events = [
    ev("session.started", { source: "startup" }, 0, "SessionStart"),
    ev("turn.started", { turn_id: "t1", prompt_chars: 54 }, 2_000, "UserPromptSubmit"),
    ev(
      "tool.started",
      { tool: "Read", call_id: "toolu_01Read0001", turn_id: "t1", input: { file_path: "src/search/bm25.ts" } },
      4_000,
      "PreToolUse",
    ),
    ev(
      "tool.ended",
      {
        tool: "Read",
        call_id: "toolu_01Read0001",
        turn_id: "t1",
        ms: 310,
        ok: true,
        input: { file_path: "src/search/bm25.ts" },
        output: "export class Bm25Cache { … }",
      },
      4_400,
      "PostToolUse",
    ),
    ev(
      "tool.started",
      { tool: "Bash", call_id: "toolu_01Test0002", turn_id: "t1", input: { command: "npm test -- bm25" } },
      6_000,
      "PreToolUse",
    ),
    ev(
      "tool.ended",
      {
        tool: "Bash",
        call_id: "toolu_01Test0002",
        turn_id: "t1",
        ms: 18_400,
        ok: true,
        input: { command: "npm test -- bm25" },
        output: "Tests: 41 passed, 41 total\nTime: 17.9 s",
      },
      24_500,
      "PostToolUse",
    ),
    ev("turn.ended", { turn_id: "t1", reason: "stop" }, 26_000, "Stop"),
    ev(
      "turn.transcript",
      {
        turn: 1,
        user: "How much faster is search with the new cache?",
        assistant: "With the BM25 cache on, p95 fell from 84 ms to 31 ms. All 41 tests passed.",
        at: new Date(start + 27_000).toISOString(),
      },
      27_000,
      "Stop",
    ),
    ev(
      "limits.observed",
      {
        account_id: account?.accountId,
        windows: [
          {
            id: "five_hour",
            used_percent: 28,
            window_minutes: 300,
            resets_at: new Date(Date.now() + 7200000).toISOString(),
          },
        ],
      },
      28_000,
      "StatusLine",
    ),
    ev("turn.started", { turn_id: turnId, prompt_chars: 65 }, 43_000, "UserPromptSubmit"),
    ev(
      "turn.progress",
      {
        turn_id: turnId,
        user: "Ship it to staging and compare it with production.",
        assistant: "I’ll deploy the branch to staging, then run the same queries against both targets.",
      },
      60_000,
      "Progress",
    ),
    ev(
      "tool.started",
      { tool: "Bash", call_id: callId, turn_id: turnId, input: { command: "npm run deploy -- --target staging" } },
      90_000,
      "PreToolUse",
    ),
    ev(
      "attention.needed",
      { attention_id: "att_01Deploy", kind: "permission", tool: "Bash", message: "npm run deploy -- --target staging" },
      90_500,
      "PermissionRequest",
    ),
  ];
  // A previous run left the same session behind: forget it first, so these events are not
  // dropped as duplicates and the prompt is raised after the machine's hello (else the GUI
  // reads it as pre-pairing and Allow / Deny stay off).
  await fetch(`${BASE}/api/ui/sessions/claude-code/${id}/forget`, { method: "POST" }).catch(() => {});
  await sleep(300);
  const arrival = events.splice(-2);
  await send(events);
  return { key: `claude-code:${id}`, ask: () => send(arrival) };
}

async function send(events) {
  const r = await fetch(`${BASE}/api/sessionpipe/v1/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${info.sinkToken}`, "content-type": "application/json" },
    body: JSON.stringify({ events }),
  });
  if (!r.ok) throw new Error(await r.text());
}

// ---------- browser helpers ----------

const browser = await chromium.launch();

/** A context of one kind (desktop / phone), one mode (advanced / simple) and one appearance. */
async function context(kind, mode, scheme = "dark", extra = {}) {
  const base =
    kind === "phone"
      ? {
          ...devices["iPhone 13"],
          viewport: { width: 393, height: 852 },
          deviceScaleFactor: 2,
          browserName: undefined,
          defaultBrowserType: undefined,
        }
      : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 };
  const ctx = await browser.newContext({
    ...base,
    colorScheme: scheme,
    locale: "en-US",
    timezoneId: "UTC",
    ignoreHTTPSErrors: true,
    ...extra,
  });
  await ctx.addInitScript(
    ({ SETUP_SEEN, SETTINGS, THEME, mode, scheme, key }) => {
      try {
        localStorage.setItem(SETUP_SEEN, "1");
        localStorage.setItem(SETTINGS, JSON.stringify({ mode, v: 2, usageInSidebar: false }));
        localStorage.setItem(THEME, scheme);
        localStorage.setItem(
          "sessionpipe.passkeys:localhost",
          JSON.stringify([{ ...key, name: "Demo", createdAt: new Date().toISOString() }]),
        );
      } catch {}
    },
    { SETUP_SEEN, SETTINGS, THEME, mode, scheme, key: DEMO_KEY },
  );
  return ctx;
}

async function open(page, url) {
  await page.goto(url.startsWith("http") ? url : `${BASE}${url}`);
  // The pill is in the DOM on every device but visible only on the rail; its class says the state.
  await page.locator(".conn").first().waitFor({ state: "attached", timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector(".conn")?.classList.contains("conn--live"), null, {
    timeout: 20_000,
  });
}

async function settle(page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
}

/** The live demo raises prompts while we work; their toasts would cover a shot. */
async function clearToasts(page) {
  for (const x of await page.locator(".toasts .toast-x").all()) await x.click().catch(() => {});
}

async function shot(page, file, opts = {}) {
  if (!opts.keepToasts) await clearToasts(page);
  await page.evaluate(() => document.fonts.ready);
  await settle(page);
  await page.locator(".conn--live").first().waitFor({ state: "attached" });
  const target = opts.themes ? path.join(THEMES ?? OUT, file) : path.join(OUT, file);
  await (opts.locator ?? page).screenshot({
    path: target,
    animations: "disabled",
    ...(opts.locator ? {} : { fullPage: false }),
    ...(opts.clip ? { clip: opts.clip } : {}),
  });
  const kb = Math.round(statSync(target).size / 1024);
  log(`${path.relative(process.cwd(), target)}  ${kb} KB  ${opts.themes ? "" : schemeOf(file)}`);
}

const sessionPath = (key) => {
  const i = key.indexOf(":");
  return `/s/${encodeURIComponent(key.slice(0, i))}/${encodeURIComponent(key.slice(i + 1))}`;
};

// ---------- the shots, one function each, so a shot can run in either appearance ----------

const machineId = await enrollMachine("studio-mac");
if (!machineId) throw new Error("Start a fresh demo receiver with --test-door");
const { key: needsKey, ask } = await postNeedsYou();
const stars = await fetch(`${BASE}/api/ui/arrangement`, {
  method: "PATCH",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    starredProjects: {
      "repo:acme/search-api": true,
      "repo:acme/billing": true,
      "repo:acme/mobile": true,
    },
  }),
});
if (!stars.ok) throw new Error(await stars.text());
await labelSome();
await sleep(1500);

/** The demo's sessions right now (it restarts its scenes, so keys change between runs). */
async function snapshot() {
  return (await (await fetch(`${BASE}/api/ui/snapshot`)).json()).sessions ?? [];
}

/** Colour labels on four rows that hold still (stale ones), so the board shows a few dots. */
async function labelSome() {
  const stale = (await snapshot()).filter((x) => x.state === "stale").slice(0, 4);
  const colors = ["red", "orange", "blue", "green"];
  const sessions = Object.fromEntries(stale.map((x, i) => [x.key, colors[i]]));
  const r = await fetch(`${BASE}/api/ui/labels`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessions, names: { red: "Ship today", blue: "Waiting on review" } }),
  });
  if (!r.ok) throw new Error(await r.text());
  return stale[1]?.title;
}

/** Waits for the board's needs-you and working rows (the demo raises them within a minute). */
async function boardReady(page) {
  await page.locator("article.card").first().waitFor();
  await page
    .locator("article.card--needs_you")
    .first()
    .waitFor({ timeout: 30_000 })
    .catch(() => log("board: no needs-you row in time"));
  await page
    .locator("article.card--working")
    .first()
    .waitFor({ timeout: 60_000 })
    .catch(() => log("board: no working row in time"));
}

/** Takes the focus ring and hover off a page whose field was just used. */
const blur = (page) =>
  page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : null));

const projectPrompt = "Add a chart comparing staging and production search latency.";
const addSearch = (page) => page.getByRole("button", { name: "New session in search-api", exact: true });
async function chooseExcerpt(page) {
  await page.locator("[data-ns-text]").fill(projectPrompt);
  await page.locator(".ns-context summary").click();
  await page.getByRole("checkbox", { name: "Stage BM25" }).check();
  await page.locator(".ns-context summary").click();
  await page.locator("[data-ns-preview]").filter({ hasText: "84 ms" }).waitFor();
  await blur(page);
  await page.mouse.move(8, 8);
  await sleep(300);
}

const desktopSimple = {
  "shelves.png": async (page) => {
    await open(page, "/");
    await boardReady(page);
    await page.locator(".stree-decisions").click();
    await page.locator(".stree-decision").first().waitFor();
    await page.mouse.move(8, 8);
    await shot(page, "shelves.png");
  },
  "focus.png": async (page) => {
    await open(page, "/settings");
    await page.getByRole("combobox", { name: "Session list" }).click();
    await page.locator(".sel-opt", { hasText: "One project at a time" }).click();
    await page.keyboard.press("Escape");
    await page.locator('.stree-favorites [data-project-key="repo:acme/billing"]').click();
    await page.locator('.stree-project-row[data-project-key="repo:acme/billing"]').waitFor();
    await page.mouse.move(8, 8);
    await blur(page);
    await boardReady(page);
    await shot(page, "focus.png");
  },
  "project-start.png": async (page) => {
    await open(page, "/");
    await addSearch(page).click();
    await chooseExcerpt(page);
    await shot(page, "project-start.png");
  },
  "board.png": async (page) => {
    await open(page, "/");
    await boardReady(page);
    await shot(page, "board.png");
  },
  "search.png": async (page) => {
    await open(page, "/search?q=webhook");
    await page.locator(".sx-row").first().waitFor({ timeout: 20_000 });
    await sleep(600);
    await blur(page);
    await page.mouse.move(5, 880);
    await shot(page, "search.png");
  },
  "search-palette.png": async (page) => {
    await open(page, "/");
    await page.locator("article.card").first().waitFor();
    await clearToasts(page);
    await page.keyboard.press("Meta+k");
    await page.locator(".pal input").waitFor();
    await page.keyboard.type("webhook", { delay: 30 });
    await page.locator(".pal-section", { hasText: "In transcripts" }).waitFor({ timeout: 20_000 });
    await sleep(300);
    // The first row of "In transcripts", so its preview shows the matched moment.
    const n = await page
      .locator(".pal-row")
      .evaluateAll((els) => els.findIndex((e) => e.dataset.section === "In transcripts"));
    for (let i = 0; i < n; i++) await page.keyboard.press("ArrowDown");
    await sleep(400);
    await shot(page, "search-palette.png");
    await page.keyboard.press("Escape");
  },
  "session-simple.png": async (page) => {
    await open(page, sessionPath(needsKey));
    await page.locator(".timeline--chat").waitFor({ timeout: 20_000 });
    await page.locator(".chat-card, .chat-bubble").first().waitFor({ timeout: 20_000 });
    await page
      .getByText(/p95 fell/)
      .first()
      .waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "session-simple.png");
  },
  "new-session.png": async (page) => {
    await open(page, "/");
    await page.locator("article.card").first().waitFor();
    await clearToasts(page);
    await page.keyboard.press("c");
    const sheet = page.locator("[data-new-session]");
    await sheet.waitFor();
    const pick = async (row, label) => {
      await sheet.locator(`[data-ns-row=${row}] button.sel`).click();
      await page.locator(".sel-opt", { hasText: label }).first().click();
    };
    if (!(await sheet.locator("[data-ns-row=machine]").textContent()).includes("studio-mac"))
      await pick("machine", "studio-mac");
    if (!(await sheet.locator("[data-ns-row=agent]").textContent()).includes("Claude Code"))
      await pick("agent", "Claude Code");
    if (!(await sheet.locator("[data-ns-row=folder]").textContent()).includes("search-api"))
      await pick("folder", "search-api");
    await sheet
      .locator("textarea")
      .fill("Add a p95 latency panel for the BM25 cache to the staging dashboard, then open a PR.");
    await sleep(400);
    await shot(page, "new-session.png");
    await page.keyboard.press("Escape");
  },
  "inbox.png": async (page) => {
    await open(page, "/inbox");
    await page.locator(".inbox-row").first().waitFor({ timeout: 30_000 });
    // The top of the page: the rows are all there is; the empty rest says nothing.
    await shot(page, "inbox.png", { clip: { x: 0, y: 0, width: 1440, height: 420 } });
  },
  "labels.png": async (page) => {
    const title = await labelSome();
    await open(page, "/");
    await boardReady(page);
    await clearToasts(page);
    const row = page.locator("article.card", { hasText: title ?? "" }).first();
    await row.click({ button: "right", position: { x: 260, y: 14 } });
    const item = page.getByRole("menuitem", { name: /^Label/ }).first();
    await item.waitFor();
    await item.hover();
    await sleep(500);
    await shot(page, "labels.png");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  },
  "subagents.png": async (page) => {
    // The newest run of the demo's subagent scene that has its agents, as a page.
    const s = (await snapshot())
      .filter((x) => (x.agents?.length ?? 0) >= 3)
      .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt))[0];
    if (!s) throw new Error("Wait for the demo subagents before capturing");
    await open(page, sessionPath(s.key));
    await page.locator(".agent-block").first().waitFor({ timeout: 20_000 });
    await page.locator(".agent-block").first().scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      const b = document.querySelector(".agent-block");
      if (b) window.scrollBy(0, b.getBoundingClientRect().top - 220);
    });
    await sleep(400);
    await shot(page, "subagents.png");
  },
};

const desktopAdvanced = {
  "triggers.png": async (page) => {
    await open(page, "/triggers");
    await page.getByRole("button", { name: "Test rule" }).click();
    await page.getByText("Would run").first().waitFor();
    await shot(page, "triggers.png");
  },
  "review.png": async (page) => {
    await open(page, "/review");
    await page.getByText("7 days", { exact: true }).click();
    await sleep(1200);
    await shot(page, "review.png");
  },
  "canvas.png": async (page) => {
    await open(page, "/t/canvas");
    // The preset bar's "Machine": one window group per machine.
    await page.locator(".cv-view").first().waitFor({ state: "attached" });
    await page.keyboard.press("2");
    await page.locator('[data-view="machine"][aria-checked="true"]').waitFor({ state: "attached" });
    await sleep(600);
    await page.keyboard.press("f");
    await sleep(600);
    await shot(page, "canvas.png");
    if (THEMES) await shot(page, "canvas.png", { themes: true });
  },
};

/** The themes repo's own shots: Office both ways, and the plugin's settings form. */
async function themesExtras(page) {
  await open(page, "/t/office");
  await page.locator("section.room").first().waitFor({ timeout: 20_000 });
  await sleep(1500);
  await shot(page, "office-iso.png", { themes: true });
  await page
    .getByRole("button", { name: "figures", exact: true })
    .click()
    .catch(async () => {
      await page.getByText("figures", { exact: true }).click();
    });
  await sleep(1500);
  await shot(page, "office-figures.png", { themes: true });
  await open(page, "/themes");
  // The settings form alone: the row above it prints the plugin's source path on this machine.
  const form = page.locator("section.plugins form").first();
  await form.waitFor({ timeout: 20_000 });
  await form.scrollIntoViewIfNeeded();
  await sleep(500);
  await shot(page, "ping-a-human.png", { themes: true, locator: form });
}

const phoneSimple = {
  "phone-board.png": async (page) => {
    await open(page, "/");
    await page.locator("article.card").first().waitFor();
    await shot(page, "phone-board.png");
  },
  "phone-session.png": async (page) => {
    await open(page, sessionPath(needsKey));
    await page.locator(".timeline--chat").waitFor({ timeout: 20_000 });
    await page
      .getByText(/p95 fell/)
      .first()
      .waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(page, "phone-session.png");
  },
  "phone-wifi-phone.png": (page) => phoneShot(page, "phone-wifi-phone.png", "wifi", "phone"),
};

// ---------- /phone: a lane state from demo data, the routes answered in the page ----------

/** PhoneInfo for one state of the page (the same scenes web/src/mock/phone.ts knows). */
function phoneInfo(scene) {
  const serving = scene === "serving";
  const ts = scene === "tailscale" || serving;
  return {
    lan: { url: "http://192.168.1.20:7373/?k=uik_demo0000000000000000", qr: `${BASE}/api/ui/qr.svg` },
    rpId: serving ? "studio-mac.tail1234.ts.net" : "studio-mac.local",
    tls: true,
    publicUrl: serving ? "https://studio-mac.tail1234.ts.net" : null,
    tailscale: ts
      ? { installed: true, running: true, name: "studio-mac.tail1234.ts.net", serving }
      : { installed: false, running: false, name: null, serving: false },
    trusted: [],
    pending: [],
  };
}

/** Answers the phone routes in the page with one scene; `side: "phone"` makes the page read
 *  as the phone's own view (the setup status says "not this machine"). */
async function stubPhone(page, scene, side = "laptop") {
  const info = phoneInfo(scene);
  const origin = info.publicUrl ?? "https://studio-mac.local:7373";
  await page.route("**/api/ui/phone", (r) => r.fulfill({ json: info }));
  await page.route("**/api/ui/info", async (r) => {
    const real = await (await r.fetch()).json();
    await r.fulfill({ json: { ...real, control: { ...real.control, rpId: info.rpId, origins: [origin] } } });
  });
  await page.route("**/api/ui/control/devices", (r) => r.fulfill({ json: { devices: [] } }));
  if (side === "phone")
    await page.route("**/api/ui/setup/status", (r) => r.fulfill({ status: 403, json: { reason: "not_this_machine" } }));
}

async function phoneShot(page, file, scene, side) {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await stubPhone(page, scene, side);
  await open(page, "/phone");
  await page.locator(".phone-page .steps").first().waitFor({ timeout: 20_000 });
  await sleep(600);
  await shot(page, file);
}

/** Runs each group's shots, one context per appearance that any of them wants. */
async function runGroup(kind, mode, shots, after) {
  for (const scheme of ["dark", "light"]) {
    const names = Object.keys(shots).filter((f) => schemeOf(f) === scheme && wanted(f));
    const extras = after && scheme === DEFAULT_SCHEME && !ONLY;
    if (names.length === 0 && !extras) continue;
    const ctx = await context(kind, mode, scheme);
    for (const f of names) {
      const page = await ctx.newPage();
      page.setDefaultTimeout(7500);
      log(f);
      await shots[f](page);
      await page.close();
    }
    if (extras) await after(await ctx.newPage());
    await ctx.close();
  }
}

if (GIF && wanted("board.gif") && ffmpeg) {
  await record("board.gif", async (page, hold) => {
    await hold(20);
    await ask();
    await page.locator("article.card--needs_you").filter({ hasText: "Stage BM25" }).waitFor();
    await hold(16);
    await clearToasts(page);
    await page.mouse.move(8, 8);
    await hold(26);
  });
} else await ask();

await runGroup("desktop", "simple", desktopSimple);
await runGroup("desktop", "advanced", desktopAdvanced, THEMES ? themesExtras : null);
await runGroup("phone", "simple", phoneSimple);

// Viewports and system bands in points, in the same order as test/e2e/duo.ts.
const screens = [
  ["iphone", "iPhone", 393, 852, [0, 0, 0, 0], "light"],
  ["android", "Android", 412, 915, [0, 0, 0, 0], "dark"],
  ["ipad", "iPad", 820, 1180, [24, 0, 20, 0], "light"],
  ["ipad-wide", "iPad · Landscape", 1180, 820, [24, 0, 20, 0], "dark"],
  ["duo-outer", "iPhone Duo · Outer", 466, 678, [0, 84, 20, 0], "dark"],
  ["duo-inner", "Duo · Inner", 669, 951, [32, 0, 20, 0], "light"],
  ["duo-wide", "Duo · Landscape", 951, 669, [0, 84, 20, 0], "dark"],
  ["duo-split", "Duo · Split View", 470, 669, [0, 84, 20, 0], "light"],
];

async function lineup() {
  const frames = [];
  for (const [id, label, width, height, insets, theme] of screens) {
    const preset = id === "android" ? "Pixel 7" : id.startsWith("ipad") ? "iPad Pro 11" : "iPhone 13";
    const scheme = args.scheme || args.light ? schemeOf("devices.png") : theme;
    const ctx = await context("phone", "simple", scheme, {
      ...devices[preset],
      defaultBrowserType: undefined,
      viewport: { width, height },
      deviceScaleFactor: 2,
    });
    const page = await ctx.newPage();
    await page.addInitScript((bands) => {
      const apply = () => {
        if (!document.documentElement) return;
        ["top", "right", "bottom", "left"].forEach((side, i) => {
          document.documentElement.style.setProperty(`--safe-${side}`, `${bands[i]}px`);
        });
        observer.disconnect();
      };
      const observer = new MutationObserver(apply);
      observer.observe(document, { childList: true });
      apply();
    }, insets);
    await open(page, sessionPath(needsKey));
    await page
      .getByText(/p95 fell/)
      .first()
      .waitFor();
    await page.getByRole("button", { name: "Allow", exact: true }).first().waitFor();
    await clearToasts(page);
    await page.evaluate(() => document.fonts.ready);
    await settle(page);
    if (id === "duo-wide") await page.evaluate(() => window.scrollTo(0, 0));
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
      throw new Error(`${id} overflows`);
    const png = await page.screenshot({ animations: "disabled" });
    if (args.screens) {
      mkdirSync(args.screens, { recursive: true });
      writeFileSync(path.join(args.screens, `${id}.png`), png);
    }
    await ctx.close();
    const scale = Math.min(910 / height, 1.12);
    frames.push(`<figure style="color:${scheme === "dark" ? "#dde4ed" : "#28323f"}">
      <div style="width:${Math.round(width * scale)}px">
        <img src="data:image/png;base64,${png.toString("base64")}" alt="">
        ${insets[1] ? "<span>9:41</span>" : ""}
      </div>
      <figcaption>${label}</figcaption></figure>`);
  }
  const page = await browser.newPage({ viewport: { width: 3180, height: 2240 } });
  await page.setContent(`<!doctype html><style>
    body{margin:0;background:linear-gradient(150deg,#e9eff6,#f8fafc 47%,#dfe7f1);font:500 38px -apple-system,system-ui,sans-serif}
    main{display:flex;align-items:center;justify-content:space-evenly;height:1120px}
    figure{margin:0;text-align:center}
    div{position:relative;border:13px solid #151b23;outline:3px solid #667485;border-radius:46px;overflow:hidden;box-shadow:0 14px 28px #102c4d20,0 3px 6px #14203040}
    img{display:block;width:100%}figcaption{margin-top:34px;color:#27374e;letter-spacing:-1px}
    span{position:absolute;right:2.8%;top:5%;font:bold 17px system-ui;writing-mode:vertical-rl}
  </style><main>${frames.slice(0, 4).join("")}</main><main>${frames.slice(4).join("")}</main>`);
  await page.screenshot({ path: path.join(OUT, "devices.png") });
  await page.close();
}
if (wanted("devices.png")) await lineup();

if (GIF && wanted("shelves.gif") && ffmpeg) await record("shelves.gif", shelfTour);
await browser.close();

// A lossless frame sequence keeps small type sharp through the palette pass.
async function record(file, act) {
  const dir = mkdtempSync(path.join(OUT, ".frames-"));
  const ctx = await context("desktop", "simple", schemeOf(file), {
    deviceScaleFactor: 1,
    viewport: { width: 968, height: 720 },
  });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(4500);
    await open(page, "/");
    await page.locator("article.card--working").first().waitFor();
    await page.locator(".stree-shelf").first().waitFor();
    await clearToasts(page);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot();
    await clearToasts(page);
    let stop = false;
    let count = 0;
    const hold = async (frames) => {
      const end = count + frames;
      while (count < end) await sleep(25);
    };
    const frames = async () => {
      const start = Date.now();
      while (!stop) {
        await page.screenshot({ path: path.join(dir, `${String(count).padStart(4, "0")}.png`) });
        count++;
        await sleep(Math.max(0, start + count * 100 - Date.now()));
      }
    };
    const recording = frames();
    try {
      await Promise.race([act(page, hold), recording]);
    } finally {
      stop = true;
      await recording;
    }
    await page.locator(".conn--live").first().waitFor({ state: "attached" });
    const dest = path.join(OUT, file);
    // Chromium can switch PNG pixel formats during an overlay. A stable input
    // keeps ffmpeg from resetting the palette filter and losing earlier frames.
    const movie = path.join(dir, "frames.mkv");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-y",
      "-framerate",
      "10",
      "-i",
      path.join(dir, "%04d.png"),
      "-pix_fmt",
      "bgr0",
      "-c:v",
      "ffv1",
      movie,
    ]);
    const filter =
      "scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", movie, "-filter_complex", filter, "-loop", "0", dest]);
    const encoded = Number(
      execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", dest]),
    );
    if (encoded !== count) throw new Error(`${file}: encoded ${encoded} of ${count} frames`);
    log(`${file}  ${Math.round(statSync(dest).size / 1024)} KB`);
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function shelfTour(page) {
  // Chromium screenshots omit the system cursor. Follow the actual mouse events.
  await page.evaluate(() => {
    const cursor = document.createElement("div");
    cursor.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;filter:drop-shadow(0 1px 2px #0006)";
    cursor.innerHTML =
      '<svg width="24" height="28" viewBox="0 0 24 28"><path d="M2 2L3 23L9 17L14 26L18 24L13 15L22 15Z" fill="#101826" stroke="white" stroke-width="1.7" stroke-linejoin="round"/></svg>';
    document.addEventListener("mousemove", (e) => {
      if (!cursor.isConnected) document.body.append(cursor);
      cursor.style.left = `${e.clientX - 2}px`;
      cursor.style.top = `${e.clientY - 2}px`;
    });
    document.addEventListener("pointerdown", () =>
      cursor.animate([{ scale: 1 }, { scale: 0.7 }, { scale: 1 }], { duration: 260 }),
    );
  });
  const click = async (el) => {
    await el.waitFor();
    const box = await el.boundingBox();
    await page.mouse.move(box.x + Math.min(58, box.width / 2), box.y + box.height / 2, { steps: 14 });
    await sleep(160);
    await el.click({ position: { x: Math.min(58, box.width / 2), y: box.height / 2 } });
    await sleep(590);
  };
  await sleep(800);
  await click(page.locator('.stree-project-row[data-project-key="repo:acme/billing"]'));
  await click(page.locator(".stree-decisions"));
  await sleep(550);
  await click(page.locator(".stree-decision").filter({ hasText: "Stage BM25" }));
  await page
    .getByText(/p95 fell/)
    .first()
    .waitFor();
  await sleep(550);
  await click(addSearch(page));
  await page.mouse.move(850, 625, { steps: 15 });
  await page.locator("[data-ns-text]").pressSequentially("Chart staging and production latency.", { delay: 32 });
  await click(page.locator(".ns-context summary"));
  await click(page.locator(".ns-context label").filter({ hasText: "Stage BM25" }));
  await click(page.locator(".ns-context summary"));
  await page.mouse.move(876, 660, { steps: 12 });
  await page.locator("[data-ns-preview]").filter({ hasText: "84 ms" }).waitFor();
  await sleep(1300);
}
