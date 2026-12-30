// SPDX-License-Identifier: Apache-2.0
import "../native/test-env";
import { ROUTES, type SessionSummary } from "@shared/api";
import type { SessionIconOverride } from "@shared/sessionIcons";
import { afterEach, expect, it, vi } from "vitest";

const KEY = "sessionpipe-gui.session-icons.v1";
const automatic = { enabled: true, lens: null };
const recipe = { id: "orbit", label: "Orbit", tone: "teal", shapes: [{ kind: "circle", cx: 8, cy: 8, r: 6 }] };
const ok = () => Response.json({ status: "ok", cached: false, recipe });

function session(title = "Map the planets", key = "codex:one"): SessionSummary {
  const at = "2026-11-01T10:00:00Z";
  return {
    key,
    id: key,
    harness: "codex",
    title,
    state: "done",
    stateSince: at,
    startedAt: at,
    lastAt: at,
    maxTier: 3,
    backfilled: false,
    source: "http",
    counts: {
      events: 1,
      turns: 0,
      tools: 0,
      toolErrors: 0,
      subagents: 0,
      compactions: 0,
      filesChanged: 0,
      attentions: 0,
      agentsRunning: 0,
    },
    openAttentions: [],
    children: 0,
    agents: [],
    recentTools: [],
    flags: [],
    turnStats: { count: 0 },
  };
}

async function load() {
  vi.resetModules();
  return (await import("./sessionIcons")).resolveSessionIcon;
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(KEY);
});

it("locks the first confident match across turns and reloads without storing the prompt", async () => {
  const resolve = await load();
  const first = resolve(session("Voice dictation"), automatic);
  expect(first.icon).toMatchObject({ kind: "builtin", id: "mic" });
  first.commit?.();
  const next = session("Database migration");
  expect(resolve(next, automatic).icon).toEqual(first.icon);
  await Promise.resolve();
  expect(localStorage.getItem(KEY)).not.toContain("dictation");
  const reloaded = await load();
  expect(reloaded(next, automatic).icon).toEqual(first.icon);
  expect(reloaded(next, { ...automatic, lens: 0 }).icon.kind).toBe("harness");
  expect(reloaded({ ...next, maxTier: 1 }, automatic).icon.kind).toBe("harness");
  const limited = reloaded({ ...next, repo: "auth" }, { ...automatic, lens: 1 });
  expect(limited.icon).toMatchObject({ kind: "builtin", id: "lock" });
  limited.commit?.();
  expect(reloaded(next, automatic).icon).toEqual(first.icon);
});

it.each([
  { hint: { currentTool: { tool: "WebSearch", since: "" } }, id: "search" },
  { hint: { currentTool: { tool: "shell", since: "" } }, id: "terminal" },
  { hint: { currentTool: { tool: "Bash", since: "" } }, id: "terminal" },
  { hint: { repo: "acme/ios-app", currentTool: { tool: "Bash", since: "" } }, id: "phone" },
  { hint: { repo: "acme/ios-app", branch: "fix/ios", currentTool: { tool: "Mobile", since: "" } }, id: "phone" },
])("upgrades provisional $id metadata when the first title arrives", async ({ hint, id }) => {
  const resolve = await load();
  const early = { ...session(""), ...hint };
  const plan = resolve(early, automatic);
  expect(plan.icon).toMatchObject({ id });
  plan.commit?.();
  const titled = resolve({ ...early, title: "Refresh expired OAuth tokens" }, automatic);
  expect(titled.icon).toMatchObject({ id: "lock" });
  titled.commit?.();
  await Promise.resolve();
  const reloaded = await load();
  expect(reloaded(session("Voice input"), automatic).icon).toMatchObject({ id: "lock" });
  expect(reloaded(early, { ...automatic, lens: 1 }).icon).toMatchObject({ id });
});

it("upgrades old tier 1 cache entries, even when the title agrees with the early hint", async () => {
  const s = { ...session("Voice input"), branch: "feat/voice" };
  localStorage.setItem(
    KEY,
    JSON.stringify({ [`${location.origin}|${s.key}`]: { tier: 1, icon: { kind: "builtin", id: "phone" } } }),
  );
  const resolve = await load();
  const next = resolve(s, automatic);
  expect(next.icon).toMatchObject({ id: "mic" });
  next.commit?.();
  expect(resolve(session("Database"), automatic).icon).toMatchObject({ id: "mic" });
  expect(resolve(session(), { ...automatic, lens: 1 }).icon.kind).toBe("harness");
});

it("lets a forged subject replace a temporary repo hint", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ok()),
  );
  const resolve = await load();
  const s = { ...session(), repo: "acme/ios-app" };
  const plan = resolve(s, automatic);
  expect(plan.icon).toMatchObject({ id: "phone" });
  plan.commit?.();
  await vi.waitFor(() => expect(resolve(s, automatic).icon.kind).toBe("forged"));
  expect(resolve(s, { ...automatic, lens: 1 }).icon).toMatchObject({ id: "phone" });
});

it("uses visible metadata at Tier 1 and gives settings and overrides precedence", async () => {
  const resolve = await load();
  const s = { ...session("Voice dictation"), branch: "feat/voice" };
  resolve(s, automatic).commit?.();
  expect(resolve(s, { ...automatic, lens: 1 }).icon).toMatchObject({ id: "mic" });
  const manual = { kind: "builtin", id: "cloud" } satisfies SessionIconOverride;
  expect(resolve(s, { ...automatic, override: manual }).icon).toMatchObject(manual);
  expect(resolve(s, { ...automatic, override: { kind: "harness" } }).icon.kind).toBe("harness");
  expect(resolve(s, { ...automatic, override: manual, enabled: false }).icon.kind).toBe("harness");
  expect(resolve(s, automatic).icon).toMatchObject({ id: "mic" });
});

it("coalesces misses, sends only the subject text and freezes the validated recipe for each session", async () => {
  const send = vi.fn(async () => ok());
  vi.stubGlobal("fetch", send);
  const resolve = await load();
  const sessions = [session(), session("Map the planets", "codex:two")];
  for (const s of sessions) {
    const plan = resolve(s, automatic);
    expect(plan.icon.kind).toBe("harness");
    plan.commit?.();
  }
  expect(send).toHaveBeenCalledExactlyOnceWith(
    ROUTES.ui.iconForge,
    expect.objectContaining({
      method: "POST",
      body: expect.stringMatching(/^\{"fingerprint":"[\w-]+","prompt":"Map the planets"\}$/),
    }),
  );
  await vi.waitFor(() => {
    for (const s of sessions) expect(resolve(s, automatic).icon).toEqual({ kind: "forged", recipe });
  });
  expect(resolve(session(), { ...automatic, lens: 1 }).icon.kind).toBe("harness");
  expect((await load())(session(), automatic).icon).toEqual({ kind: "forged", recipe });
});

it.each([{ status: "unavailable" }, { status: "ok", recipe: "<svg/>" }])(
  "remembers a negative response ($status) and stays on the harness",
  async (body) => {
    const send = vi.fn(async () => Response.json(body));
    vi.stubGlobal("fetch", send);
    const resolve = await load();
    resolve(session(), automatic).commit?.();
    await vi.waitFor(() => expect(resolve(session(), automatic).commit).toBeUndefined());
    const again = resolve(session(), automatic);
    again.commit?.();
    expect(again.icon.kind).toBe("harness");
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it("skips the forge on low tiers, generic prompts, disabled icons and accounts", async () => {
  const send = vi.fn(async () => ok());
  vi.stubGlobal("fetch", send);
  const resolve = await load();
  resolve(session(), { ...automatic, lens: 1 }).commit?.();
  resolve({ ...session(), maxTier: 1 }, automatic).commit?.();
  resolve(session("New session"), automatic).commit?.();
  resolve(session(), { ...automatic, enabled: false }).commit?.();
  vi.stubGlobal("sessionpipeShell", { rxBase: "rx://test", receiver: { kind: "spacesheep" } });
  (await load())(session(), automatic).commit?.();
  expect(send).not.toHaveBeenCalled();
});

it("bounds concurrent calls and drops abandoned requests before sending their prompts", async () => {
  let release = () => {};
  const wait = new Promise<void>((done) => {
    release = done;
  });
  const send = vi.fn(async () => {
    await wait;
    return ok();
  });
  vi.stubGlobal("fetch", send);
  const resolve = await load();
  const sessions = Array.from({ length: 5 }, (_, i) => session(`Map planet number ${i}`, `codex:${i}`));
  const cancel = sessions.map((s) => resolve(s, automatic).commit?.());
  expect(send).toHaveBeenCalledTimes(3);
  cancel[0]?.();
  cancel[3]?.();
  release();
  await vi.waitFor(() =>
    expect(resolve(session("Map planet number 4", "codex:4"), automatic).icon.kind).toBe("forged"),
  );
  expect(send).toHaveBeenCalledTimes(4);
  expect(resolve(session("Map planet number 0", "codex:0"), automatic).icon.kind).toBe("harness");
});

it("evicts the oldest entries after 600 and scopes session keys to the receiver", async () => {
  const resolve = await load();
  for (let i = 0; i <= 600; i++) resolve(session("Voice dictation", `codex:${i}`), automatic).commit?.();
  await Promise.resolve();
  const reloaded = await load();
  expect(reloaded(session("Database migration", "codex:0"), automatic).icon).toMatchObject({ id: "database" });
  expect(reloaded(session("Database migration", "codex:1"), automatic).icon).toMatchObject({ id: "mic" });
  vi.stubGlobal("sessionpipeShell", { rxBase: "rx://other", receiver: { origin: "https://other.example" } });
  expect((await load())(session("Database migration", "codex:1"), automatic).icon).toMatchObject({ id: "database" });
});

it("ignores untrusted cache entries and never treats forged icons as metadata", async () => {
  const s = session("Voice dictation");
  const key = `${location.origin}|${s.key}`;
  for (const entry of [
    { tier: 1, icon: { kind: "forged", recipe } },
    { tier: 2, icon: { kind: "forged", recipe: "<svg/>" } },
    { tier: 1, icon: { kind: "builtin", id: "constructor" } },
  ]) {
    localStorage.setItem(KEY, JSON.stringify({ [key]: entry }));
    expect((await load())(s, automatic).icon).toMatchObject({ id: "mic" });
  }
});
