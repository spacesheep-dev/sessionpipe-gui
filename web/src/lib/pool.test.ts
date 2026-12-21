// SPDX-License-Identifier: Apache-2.0
// The pool's words (UX-SPEC §2): names, status words from the hello, the room count, the
// swap and served-by sentences, the picker's line, and the readings of a session's events.
import type { ControlActivity, LimitsEntry, MachinePoolAccount, ProtocolEvent } from "@shared/api";
import { describe, expect, it } from "vitest";
import { MemoryControl } from "../../../server/control/remote";
import { type MessageRow, type PoolCommand, toActivity } from "../../../server/control/rows";
import {
  accountSentence,
  commandNote,
  eventWindows,
  firstBack,
  leftBecause,
  loginFailure,
  loginFromDetail,
  moveIn,
  offlineNotice,
  poolAgentWords,
  pooledIds,
  pooling,
  poolPickerWords,
  poolTip,
  removeConfirm,
  roomWords,
  rowTitle,
  sentenceName,
  servedBy,
  servedWords,
  signInLead,
  signInPlan,
  statusWords,
  stillSaving,
  swaps,
  swapWords,
  switchHint,
  turningOn,
} from "./pool";

const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);
const MIN = 60_000;
const H = 60 * MIN;
const acc = (over: Partial<MachinePoolAccount> & { id: string }): MachinePoolAccount => ({
  enabled: true,
  status: "ready",
  current: false,
  ...over,
});
const misha = acc({ id: "a", email: "misha@example.com", label: "Misha", current: true });
const fiction = acc({ id: "b", email: "fiction@example.com", label: "Fiction" });
const sheep = acc({
  id: "c",
  email: "spacesheep@example.com",
  status: "limited",
  until: new Date(NOW + 2 * H + 10 * MIN).toISOString(),
});

describe("names", () => {
  it("titles a row by its label with the email muted, else the email, never the id", () => {
    expect(rowTitle(misha)).toEqual({ title: "Misha", muted: "misha@example.com" });
    expect(rowTitle(sheep)).toEqual({ title: "spacesheep@example.com" });
    expect(rowTitle({ label: "Old" })).toEqual({ title: "Old" });
    expect(rowTitle({})).toEqual({ title: "Claude account" });
  });
  it("names an account in a sentence by its label, else the email's local part unless shared", () => {
    expect(sentenceName(misha)).toBe("Misha");
    expect(sentenceName(sheep)).toBe("spacesheep");
    const twin = acc({ id: "d", email: "spacesheep@other.example" });
    expect(sentenceName(sheep, [misha, sheep, twin])).toBe("spacesheep@example.com");
    expect(sentenceName(acc({ id: "e" }))).toBe("Claude account");
  });
});

describe("status words", () => {
  it("come from the hello alone", () => {
    expect(statusWords(misha, true, NOW)).toEqual({ word: "In use", tone: "fg" });
    expect(statusWords(misha, false, NOW)).toEqual({ word: "Has room", tone: "fg-2" });
    expect(statusWords(fiction, true, NOW)).toEqual({ word: "Has room", tone: "fg-2" });
    expect(statusWords(sheep, true, NOW)).toEqual({ word: "Used up", tone: "needs", after: " · resets in 2 h 10 m" });
    expect(statusWords({ ...sheep, until: undefined }, true, NOW)).toEqual({ word: "Used up", tone: "needs" });
    expect(statusWords({ ...sheep, until: new Date(NOW - MIN).toISOString() }, true, NOW)).toEqual({
      word: "Used up",
      tone: "needs",
    });
    expect(statusWords(acc({ id: "x", status: "error" }), true, NOW)).toEqual({
      word: "Sign in again…",
      tone: "fg-2",
      action: "sign-in",
    });
    expect(statusWords(acc({ id: "x", status: "disabled", enabled: false }), true, NOW)).toEqual({
      word: "Off",
      tone: "fg-3",
    });
    expect(statusWords(acc({ id: "x", enabled: false, current: true }), true, NOW)).toEqual({
      word: "Off",
      tone: "fg-3",
    });
  });
});

describe("the room count", () => {
  it("counts every account, and only ready ones as room", () => {
    expect(roomWords([misha, fiction, sheep], NOW)).toBe("3 accounts, 2 with room");
    expect(roomWords([misha, acc({ id: "x", status: "error" }), sheep], NOW)).toBe("3 accounts, 1 with room");
    expect(
      roomWords([sheep, acc({ id: "x", status: "error" }), acc({ id: "y", enabled: false, status: "disabled" })], NOW),
    ).toBe("3 accounts, none with room · first back in 2 h 10 m");
    expect(roomWords([sheep, acc({ id: "x", status: "error" })], NOW, false)).toBe("2 accounts, none with room");
    expect(roomWords([acc({ id: "x", status: "limited" }), acc({ id: "y", status: "error" })], NOW)).toBe(
      "2 accounts, none with room",
    );
    expect(roomWords([misha], NOW)).toBe("1 account");
    expect(roomWords([], NOW)).toBe("No accounts");
    expect(firstBack([sheep, { until: new Date(NOW + 30 * MIN).toISOString() }, { until: "bad" }], NOW)).toBe(
      "first back in 30 m",
    );
    expect(firstBack([{ until: new Date(NOW - 1).toISOString() }], NOW)).toBeNull();
  });
  it("words the switch's hint by state", () => {
    expect(switchHint(true, "lab-mac")).toMatch(
      /^Requests go to the first account .* Claude Code on lab-mac sends through sessionpipe while this is on\.$/,
    );
    expect(switchHint(false, "lab-mac")).toMatch(/Claude Code on lab-mac uses its own login\.$/);
  });
});

describe("the swap sentence", () => {
  const entry = (windows: LimitsEntry["windows"]): Pick<LimitsEntry, "windows"> => ({ windows });
  const later = new Date(NOW + H).toISOString();
  it("says why the account was left, from the hello's word or the account's tightest window", () => {
    expect(leftBecause({ limitedBy: "seven_day" }, NOW)).toBe("week is used up");
    expect(leftBecause({ limitedBy: "five_hour" }, NOW)).toBe("5 hours are used up");
    expect(leftBecause({ limitedBy: "seven_day_fable" }, NOW)).toBe("week for Fable is used up");
    expect(leftBecause({ limitedBy: "spend_limit" }, NOW)).toBe("spend limit is reached");
    expect(leftBecause({ status: "error" }, NOW)).toBe("needs to sign in again");
    expect(leftBecause({ limitedBy: "error" }, NOW)).toBe("needs to sign in again");
    expect(leftBecause({ limitedBy: "rejected" }, NOW)).toBe("is used up");
    expect(leftBecause({ limitedBy: "mystery" }, NOW)).toBe("is used up");
    expect(
      leftBecause(
        {
          entry: entry([
            { id: "five_hour", usedPercent: 40, resetsAt: later },
            { id: "seven_day", usedPercent: 98.5, resetsAt: later },
          ]),
        },
        NOW,
      ),
    ).toBe("week is used up");
    expect(leftBecause({ entry: entry([{ id: "five_hour", usedPercent: 100, resetsAt: later }]) }, NOW)).toBe(
      "5 hours are used up",
    );
    expect(leftBecause({ entry: entry([{ id: "spend_limit", usedPercent: 112 }]) }, NOW)).toBe(
      "spend limit is reached",
    );
    expect(
      leftBecause({ status: "limited", entry: entry([{ id: "five_hour", usedPercent: 40, resetsAt: later }]) }, NOW),
    ).toBe("5 hours are used up");
    expect(leftBecause({ entry: entry([{ id: "five_hour", usedPercent: 40, resetsAt: later }]) }, NOW)).toBeNull();
    expect(leftBecause({ status: "limited" }, NOW)).toBe("is used up");
    expect(leftBecause({}, NOW)).toBeNull();
  });
  it("reads as the spec writes it", () => {
    expect(swapWords("Fiction", "Misha", "week is used up")).toBe("Switched to Fiction: Misha's week is used up");
    expect(swapWords("Fiction", undefined, "week is used up")).toBe(
      "Switched to Fiction: its own account's week is used up",
    );
    expect(swapWords("Fiction", "Misha", null)).toBe("Switched to Fiction");
    expect(swapWords("Fiction", undefined, null)).toBe("Switched to Fiction from its own account");
  });
});

describe("served by", () => {
  it("names the account and the clock time", () => {
    const d = new Date(2026, 9, 29, 14, 2, 0);
    expect(servedWords("Fiction", d.toISOString())).toBe("Served by Fiction since 14:02");
    expect(servedWords("Fiction", "bad")).toBe("Served by Fiction since ");
  });
});

describe("a session's events", () => {
  const ev = (seq: number, data: Record<string, unknown>, type = "limits.observed"): ProtocolEvent => ({
    protocol: 1,
    id: `01${String(seq).padStart(24, "0")}`,
    type,
    time: new Date(NOW + seq * MIN).toISOString(),
    tier: 1,
    harness: { name: "claude-code" },
    session: { id: "s", seq },
    privacy: { rulesets: ["secrets@1"], pii: false },
    data,
  });
  const w = [{ id: "five_hour", used_percent: 10 }];
  it("finds each switch in seq order, from the session's own account", () => {
    const events = [
      ev(5, { windows: w, account_id: "fiction" }),
      ev(1, { windows: w }),
      ev(2, { windows: w, account_id: "own" }),
      ev(3, { windows: w, account_id: "fiction" }),
      ev(4, { windows: w }, "turn.ended"),
      ev(6, { windows: w, account_id: "own" }),
      ev(7, { windows: w, account_id: 7 }),
    ];
    const all = { fromStart: true };
    expect(swaps(events, { accountId: "own" }, all)).toEqual([
      { seq: 3, at: new Date(NOW + 3 * MIN).toISOString(), from: "own", to: "fiction" },
      { seq: 6, at: new Date(NOW + 6 * MIN).toISOString(), from: "fiction", to: "own" },
    ]);
    expect(swaps(events, {}, all)).toMatchObject([
      { seq: 2, to: "own" },
      { seq: 3, from: "own", to: "fiction" },
      { seq: 6, to: "own" },
    ]);
    expect(servedBy(events, { accountId: "own" }, all)).toBeNull();
    expect(servedBy(events.slice(0, 4), { accountId: "own" }, all)).toEqual({
      accountId: "fiction",
      since: new Date(NOW + 3 * MIN).toISOString(),
    });
    expect(servedBy([], { accountId: "own" }, all)).toBeNull();
  });

  it("puts no switch at the first report of a window that begins after the session's start", () => {
    // The newest page of a long session: the switch to Fiction was turns ago, in an older
    // page; its first report here only says who serves it, not that it moved then.
    const page = [
      ev(40, { windows: w, account_id: "fiction" }),
      ev(44, { windows: w, account_id: "fiction" }),
      ev(48, { windows: w, account_id: "own" }),
    ];
    expect(swaps(page, { accountId: "own" })).toEqual([
      { seq: 48, at: new Date(NOW + 48 * MIN).toISOString(), from: "fiction", to: "own" },
    ]);
    expect(swaps(page.slice(0, 2), { accountId: "own" })).toEqual([]);
    expect(servedBy(page.slice(0, 2), { accountId: "own" })).toBeNull();
    // From the start, the same page's first report is the switch.
    expect(swaps(page.slice(0, 2), { accountId: "own" }, { fromStart: true })).toMatchObject([
      { seq: 40, from: "own", to: "fiction" },
    ]);
  });
});

describe("the picker and the machines", () => {
  const pool = { on: true, harness: "claude-code", accounts: [misha, fiction, sheep] };
  const entries = new Map<string, LimitsEntry>([
    [
      "a",
      {
        key: "claude-code a:a",
        harness: "claude-code",
        accountId: "a",
        machine: "lab-mac",
        machines: ["lab-mac"],
        windows: [
          {
            id: "five_hour",
            usedPercent: 38,
            windowMinutes: 300,
            resetsAt: new Date(NOW + 2 * H + 21 * MIN).toISOString(),
          },
          {
            id: "seven_day",
            usedPercent: 20,
            windowMinutes: 10_080,
            resetsAt: new Date(NOW + 3 * 24 * H).toISOString(),
          },
        ],
        observedAt: new Date(NOW).toISOString(),
      },
    ],
  ]);
  it("says the room count and the current account's tightest window", () => {
    expect(poolAgentWords(pool, (id) => entries.get(id), NOW)).toEqual({
      hint: "3 accounts, 2 with room",
      detail: "Misha, 5 hours 62% left, resets in 2 h 21 m",
    });
    expect(poolAgentWords({ ...pool, accounts: [fiction, misha] }, () => undefined, NOW)).toEqual({
      hint: "2 accounts, 2 with room",
      detail: "Misha",
    });
    expect(
      poolAgentWords({ ...pool, accounts: [sheep, acc({ id: "x", status: "error" })] }, () => undefined, NOW),
    ).toEqual({
      hint: "2 accounts, none with room · first back in 2 h 10 m",
      out: true,
    });
    expect(poolAgentWords({ ...pool, accounts: [] }, () => undefined, NOW)).toEqual({
      hint: "No accounts",
      out: false,
    });
  });
  it("knows which ids some machine pools, and which machines pool", () => {
    const lab = { name: "lab-mac", control: { machineId: "m", online: true, keys: [], queued: 0, pool } };
    const desk = {
      name: "desk-pc",
      control: { machineId: "m2", online: true, keys: [], queued: 0, pool: { ...pool, on: false, accounts: [misha] } },
    };
    const plain: { name: string; control?: undefined } = { name: "studio-mac" };
    expect(pooledIds([lab, desk, plain, lab])).toEqual(
      new Map([
        ["a", ["lab-mac", "desk-pc"]],
        ["b", ["lab-mac"]],
        ["c", ["lab-mac"]],
      ]),
    );
    expect([lab, desk, plain, undefined].map(pooling)).toEqual([true, false, false, false]);
  });
});

describe("a login.begin's detail", () => {
  it('reads the pending id and the URL out of "<id> <URL>"', () => {
    expect(loginFromDetail("login_8f3k2m https://claude.ai/oauth/authorize?code=true&state=abc")).toEqual({
      url: "https://claude.ai/oauth/authorize?code=true&state=abc",
      pendingId: "login_8f3k2m",
      text: "",
    });
    expect(loginFromDetail("lg.1:a https://claude.ai/x. then paste the code")).toEqual({
      url: "https://claude.ai/x",
      pendingId: "lg.1:a",
      text: ". then paste the code",
    });
    expect(loginFromDetail("https://claude.ai/x")).toEqual({ url: "https://claude.ai/x", pendingId: null, text: "" });
    expect(loginFromDetail("nothing here")).toEqual({ url: null, pendingId: null, text: "nothing here" });
    expect(loginFromDetail(undefined)).toEqual({ url: null, pendingId: null, text: "" });
  });

  /** The link as the core's sign-in builds it (450 characters), after the pending id. */
  const signIn = () => {
    const u = new URL("https://claude.com/cai/oauth/authorize");
    u.searchParams.append("code", "true");
    u.searchParams.append("client_id", "00000000-0000-4000-8000-000000000000");
    u.searchParams.append("response_type", "code");
    u.searchParams.append("redirect_uri", "https://platform.claude.com/oauth/code/callback");
    u.searchParams.append(
      "scope",
      "user:inference user:profile org:create_api_key user:sessions:claude_code user:mcp_servers user:file_upload",
    );
    u.searchParams.append("code_challenge", "c".repeat(43));
    u.searchParams.append("code_challenge_method", "S256");
    u.searchParams.append("state", "s".repeat(43));
    return { url: u.toString(), note: `0a1b2c3d ${u}` };
  };

  it("a computer reached through spacesheep: the whole link, as the row hands the job's note on", () => {
    const { url, note } = signIn();
    expect(url).toHaveLength(450);
    expect(note).toHaveLength(459);
    // The row as the slice keeps it: spacesheep's job, its note as the detail.
    const row: MessageRow = {
      id: "01J0000000000000000000000A",
      machineId: "m_0123456789abcdefghij",
      kind: "pool",
      session: "sessionpipe:pool",
      poolAction: "login.begin",
      at: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:10:00.000Z",
      remoteJob: 41,
      outcome: "delivered",
      detail: note,
    } as MessageRow;
    expect(loginFromDetail(toActivity(row).detail)).toEqual({ url, pendingId: "0a1b2c3d", text: "" });
    // A detail as long as a daemon may make it (500): still the link it wrote, to the last character.
    const longest = `${url}&${"x".repeat(500 - note.length - 1)}`;
    const full = `0a1b2c3d ${longest}`;
    expect(full).toHaveLength(500);
    expect(loginFromDetail(toActivity({ ...row, detail: full }).detail).url).toBe(longest);
  });

  it("the same link through a page's own control, from the send to the row it reads", () => {
    const { url, note } = signIn();
    const control = new MemoryControl();
    control.remote.setRemoteAccount({ origin: "https://spacesheep.test", email: "me@example.com" });
    control.remote.upsertRemoteMachines(
      [{ id: "m_0123456789abcdefghij", name: "lab-mac", online: true, passkey_ids: ["k1"] }] as never,
      { via: "spacesheep", origin: "https://spacesheep.test", rpId: "spacesheep.test" },
    );
    const m = control.machine("m_0123456789abcdefghij")!;
    const cmd: PoolCommand = {
      v: 1,
      t: "sessionpipe.control",
      machine: m.id,
      kind: "pool",
      session: "sessionpipe:pool",
      pool_action: "login.begin",
      nonce: "n-login",
      iat: 1,
    };
    const sent = control.remote.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 41);
    control.remote.applyRemoteJobs([{ id: 41, status: "done", note, done_at: Date.now(), created_at: 1 }]);
    const a = control.activityById(sent.id)!;
    expect(a.outcome).toBe("delivered");
    expect(loginFromDetail(a.detail)).toEqual({ url, pendingId: "0a1b2c3d", text: "" });
  });

  it("is a link only when it parses as an https URL", () => {
    // Outside text: what starts like a link and is none is not put on the button.
    for (const not of [
      "https://[",
      "https://[::1",
      "https://%zz",
      "https://:443/x",
      "https://^",
      "https://999.999.999.999/",
    ])
      expect(loginFromDetail(`lg1 ${not}`), not).toEqual({ url: null, pendingId: null, text: `lg1 ${not}` });
    expect(loginFromDetail("lg1 http://claude.ai/x").url).toBeNull();
    expect(loginFromDetail("lg1 javascript:alert(1)//https://x").url).toBe("https://x");
    expect(loginFromDetail("lg1 HTTPS://claude.ai/x").url).toBeNull();
    // What parses is handed on as it was written, not as the parser would write it.
    expect(loginFromDetail("lg1 https://claude.ai/a%2Fb?x=1#y").url).toBe("https://claude.ai/a%2Fb?x=1#y");
  });
});

describe("the Agent menu's pooled line (UX-SPEC §6)", () => {
  const pool = { on: true, harness: "claude-code", accounts: [misha, fiction, sheep] };
  const fresh: LimitsEntry = {
    key: "claude-code a:a",
    harness: "claude-code",
    accountId: "a",
    machine: "lab-mac",
    machines: ["lab-mac"],
    windows: [
      {
        id: "five_hour",
        usedPercent: 38,
        windowMinutes: 300,
        resetsAt: new Date(NOW + 2 * H + 21 * MIN).toISOString(),
      },
      { id: "seven_day", usedPercent: 20, windowMinutes: 10_080, resetsAt: new Date(NOW + 3 * 24 * H).toISOString() },
    ],
    observedAt: new Date(NOW).toISOString(),
  };
  it("puts the value at the right, calm readiness aside, and never alarms when failover has room", () => {
    expect(poolPickerWords(pool, () => fresh, NOW, "lab-mac")).toEqual({
      hint: "62% left",
      detail: "3 accounts, 2 with room · Misha, 5 hours, resets in 2 h 21 m",
      out: false,
      tone: "neutral",
      aside: "62% left · 2 of 3 ready",
      asideTip: poolTip(pool, "lab-mac", fresh, NOW),
    });
    // Single enabled account healthy: no redundant "1 of 1 ready" suffix.
    expect(poolPickerWords({ ...pool, accounts: [misha] }, () => fresh, NOW)).toEqual({
      hint: "62% left",
      detail: "1 account · Misha, 5 hours, resets in 2 h 21 m",
      out: false,
      tone: "neutral",
      aside: "62% left",
    });
    expect(poolPickerWords(pool, () => undefined, NOW)).toEqual({
      detail: "3 accounts, 2 with room · Misha",
      tone: "neutral",
      aside: "2 of 3 accounts ready",
    });
    // Every window of the current account reset since: calm readiness, no bare "Reset".
    const reset = {
      ...fresh,
      windows: fresh.windows.map((w) => ({ ...w, resetsAt: new Date(NOW - H).toISOString() })),
    };
    expect(poolPickerWords(pool, () => reset, NOW)).toEqual({
      detail: "3 accounts, 2 with room · Misha",
      tone: "neutral",
      aside: "2 of 3 accounts ready",
    });
    // Current account low (<=20%) WITH another ready account: calm neutral, NOT orange!
    const low = { ...fresh, windows: [{ ...fresh.windows[0]!, usedPercent: 88 }] };
    expect(poolPickerWords(pool, (id) => (id === "a" ? low : undefined), NOW, "lab-mac")).toEqual({
      hint: "2 with room",
      detail: "3 accounts, 2 with room · Misha, 5 hours, resets in 2 h 21 m",
      out: false,
      tone: "neutral",
      aside: "2 of 3 accounts ready",
      asideTip: poolTip(pool, "lab-mac", low, NOW),
    });
    // Current account exhausted (100%) WITH another ready account: calm neutral failover, NEVER orange!
    const exhausted = { ...fresh, windows: [{ ...fresh.windows[0]!, usedPercent: 100 }] };
    expect(poolPickerWords(pool, (id) => (id === "a" ? exhausted : undefined), NOW, "lab-mac")).toEqual({
      hint: "1 with room",
      detail: "3 accounts, 2 with room · Misha, 5 hours, resets in 2 h 21 m",
      out: false,
      tone: "neutral",
      aside: "1 of 3 accounts ready",
      asideTip: poolTip(pool, "lab-mac", exhausted, NOW),
    });
    // Single remaining ready account is low (<=20%, >0%): muted "low" tone, NOT orange!
    const lastAccountPool = { ...pool, accounts: [misha, sheep, acc({ id: "d", status: "limited" })] };
    expect(poolPickerWords(lastAccountPool, (id) => (id === "a" ? low : undefined), NOW)).toEqual({
      hint: "12% left",
      detail: "3 accounts, 1 with room · Misha, 5 hours, resets in 2 h 21 m",
      out: false,
      tone: "low",
      aside: "12% left · last account",
    });
    // Stale entry keeps staleness note in detail.
    expect(poolPickerWords(pool, () => ({ ...fresh, observedAt: new Date(NOW - 3 * H).toISOString() }), NOW)).toEqual({
      hint: "62% left",
      detail: "3 accounts, 2 with room · Misha, 5 hours, resets in 2 h 21 m, numbers as of 3 h ago",
      out: false,
      tone: "neutral",
      aside: "62% left · 2 of 3 ready",
    });
  });
  it("says Pool used up when no account has room, and stays calm when every one is off or in error", () => {
    const err = acc({ id: "x", status: "error" });
    expect(poolPickerWords({ ...pool, accounts: [sheep, err] }, () => undefined, NOW)).toEqual({
      hint: "None left",
      detail: "2 accounts, none with room · first back in 2 h 10 m",
      out: true,
      tone: "out",
      aside: "Pool used up · first back in 2 h 10 m",
    });
    expect(poolPickerWords({ ...pool, accounts: [{ ...sheep, until: undefined }, err] }, () => undefined, NOW)).toEqual(
      {
        hint: "None left",
        detail: "2 accounts, none with room",
        out: true,
        tone: "out",
        aside: "Pool used up",
      },
    );
    expect(
      poolPickerWords({ ...pool, accounts: [err, acc({ id: "y", enabled: false })] }, () => undefined, NOW),
    ).toEqual({ detail: "2 accounts, none with room", tone: "neutral" });
    // Current marked limited in hello while another account still has room: calm neutral.
    const failoverHello = {
      ...pool,
      accounts: [{ ...sheep, current: true }, fiction, acc({ id: "z", status: "limited" })],
    };
    expect(poolPickerWords(failoverHello, () => undefined, NOW)).toEqual({
      hint: "1 with room",
      detail: "3 accounts, 1 with room",
      out: false,
      tone: "neutral",
      aside: "1 of 3 accounts ready",
    });
  });
  it("words the sidebar's tooltip a sentence a line", () => {
    expect(accountSentence(fiction, pool.accounts, NOW)).toBe("Fiction has room.");
    expect(accountSentence(sheep, pool.accounts, NOW)).toBe("spacesheep is used up, resets in 2 h 10 m.");
    expect(accountSentence(acc({ id: "x", label: "Old", enabled: false }), [], NOW)).toBe("Old is off.");
    expect(accountSentence(acc({ id: "x", label: "Misha", status: "error" }), [], NOW)).toBe(
      "Misha needs to sign in again.",
    );
    expect(poolTip(pool, "lab-mac", { ...fresh, observedAt: new Date(NOW - 2 * MIN).toISOString() }, NOW)).toBe(
      [
        "Misha, Claude Code on lab-mac, in use.",
        "5 hours: 62% left, resets in 2 h 21 m.",
        "This week, all models: 80% left, resets in 3 d.",
        "Fiction has room.",
        "spacesheep is used up, resets in 2 h 10 m.",
        "As of 2 m ago.",
      ].join("\n"),
    );
    expect(poolTip({ ...pool, accounts: [sheep] }, "lab-mac", undefined, NOW)).toBe(
      "Claude Code on lab-mac: 1 account.\nspacesheep is used up, resets in 2 h 10 m.",
    );
  });
  it("reads a report's windows into the page's shape", () => {
    expect(
      eventWindows({
        data: {
          windows: [
            { id: "five_hour", used_percent: 99.2, window_minutes: 300, resets_at: "2026-10-29T14:10:00Z" },
            { id: "bad" },
            null,
          ],
        },
      }),
    ).toEqual([{ id: "five_hour", usedPercent: 99.2, windowMinutes: 300, resetsAt: "2026-10-29T14:10:00Z" }]);
    expect(eventWindows({ data: {} })).toEqual([]);
  });
});

describe("the section's words", () => {
  const refusal = (code: string | undefined) => `words for ${code}`;
  it("says where a command stands, in the page's words", () => {
    expect(commandNote({}, "lab-mac", true, refusal)).toEqual({ text: "Sending to lab-mac…", err: false });
    expect(commandNote({}, "lab-mac", false, refusal)?.text).toBe("Waiting for lab-mac to come online.");
    expect(commandNote({ outcome: "delivered" }, "lab-mac", true, refusal)).toBeNull();
    expect(commandNote({ outcome: "refused", code: "pool_off" }, "lab-mac", true, refusal)).toEqual({
      text: "lab-mac refused it: words for pool_off.",
      err: true,
    });
    expect(commandNote({ outcome: "unsupported" }, "lab-mac", true, refusal)).toEqual({
      text: "lab-mac's sessionpipe is older than account switching. Update it there.",
      err: true,
      sticky: true,
    });
    expect(commandNote({ outcome: "failed", detail: "socket closed" }, "lab-mac", true, refusal)?.text).toBe(
      "It didn't reach lab-mac: socket closed.",
    );
    expect(commandNote({ outcome: "expired" }, "lab-mac", true, refusal)?.text).toBe("lab-mac didn't take it in time.");
    // No word of the end: the computer took it, or (no job named) nobody knows that it did.
    expect(commandNote({ outcome: "unconfirmed" }, "lab-mac", true, refusal)).toEqual({
      text: "No word from lab-mac since it took this. Check lab-mac to see how it went.",
      err: true,
    });
    expect(commandNote({ outcome: "unconfirmed" }, "lab-mac", true, refusal, "spacesheep.dev")).toEqual({
      text: "No word from lab-mac since it took this. Check spacesheep.dev to see how it went.",
      err: true,
    });
    expect(commandNote({ outcome: "unconfirmed", code: "no_job" }, "lab-mac", true, refusal)).toEqual({
      text: "Sent, but this app can't follow it. Check spacesheep.dev to see how it went.",
      err: true,
    });
    // The account's own host, where the caller knows it.
    expect(
      commandNote({ outcome: "unconfirmed", code: "no_job" }, "lab-mac", true, refusal, "sheep.example.org")?.text,
    ).toBe("Sent, but this app can't follow it. Check sheep.example.org to see how it went.");
  });
  it("words a sign-in's failures by the §4.2 table", () => {
    const complete = (over: Partial<ControlActivity>) =>
      loginFailure({ poolAction: "login.complete", outcome: "refused", ...over }, "lab-mac", refusal)?.text;
    expect(complete({ code: "expired" })).toBe("The sign-in took too long. Start over to get a new link.");
    expect(complete({ code: "pool_account", detail: "the login expired" })).toBe(
      "The sign-in took too long. Start over to get a new link.",
    );
    expect(complete({ code: "pool_account", detail: "fiction@example.com is already in the pool" })).toBe(
      "fiction@example.com is already on lab-mac.",
    );
    expect(complete({ code: "login", detail: "bad code" })).toBe(
      "lab-mac couldn't finish the sign-in: bad code. Check the code and try again.",
    );
    expect(loginFailure({ poolAction: "login.begin", outcome: "unsupported" }, "lab-mac", refusal)).toEqual({
      text: "lab-mac's sessionpipe can't sign in from here. Use the command below.",
      err: true,
      sticky: true,
    });
    expect(loginFailure({ poolAction: "login.begin" }, "lab-mac", refusal)?.text).toBe("Sending to lab-mac…");
    expect(loginFailure({ poolAction: "login.begin", outcome: "delivered" }, "lab-mac", refusal)).toBeNull();
  });
  it("plans the sign-in from the hello: the pool off is turned on first, never refused", () => {
    // On: one command, the plain lead.
    expect(signInPlan({ on: true }, "lab-mac")).toEqual({
      actions: ["login.begin"],
      lead: signInLead("lab-mac"),
      button: "Sign in to Claude…",
    });
    // Off: `on` goes first, and the lead says what the one button does.
    const off = signInPlan({ on: false }, "desk-pc");
    expect(off.actions).toEqual(["on", "login.begin"]);
    expect(off.button).toBe("Sign in to Claude…");
    expect(off.lead).toBe(
      "desk-pc turns its pool on, then opens a sign-in link; you sign in on claude.ai and paste the code it shows. Nothing from the account reaches this device.",
    );
    expect(signInPlan({ on: false }, "desk-pc", "misha@example.com").lead).toMatch(
      /^Sign in again as misha@example\.com\. desk-pc turns its pool on, then opens/,
    );
    // No pool in the hello: nothing to turn on; the daemon's answer says the rest.
    expect(signInPlan(undefined, "old-box").actions).toEqual(["login.begin"]);
    expect(turningOn("desk-pc")).toBe("Turning desk-pc's pool on…");
  });
  it("asks before a remove, and says what one account left leaves", () => {
    expect(removeConfirm("Fiction", "lab-mac", false)).toEqual({
      title: "Remove Fiction from lab-mac?",
      body: "sessionpipe forgets its sign-in on lab-mac. Sessions on it move to the next account with room. Claude Code's own login is not touched.",
    });
    expect(removeConfirm("Fiction", "lab-mac", true).body).toContain(
      "lab-mac will have no accounts to switch between.",
    );
  });
  it("moves one item and leaves the rest in order", () => {
    expect(moveIn(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveIn(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveIn(["a", "b", "c"], 1, 1)).toEqual(["a", "b", "c"]);
    expect(moveIn(["a", "b", "c"], 1, 7)).toEqual(["a", "b", "c"]);
  });
  it("ignores disabled accounts' until timestamps in roomWords and poolPickerWords", () => {
    const now = Date.parse("2026-10-23T12:00:00Z");
    const accounts: MachinePoolAccount[] = [
      {
        id: "disabled-soon",
        label: "Disabled",
        enabled: false,
        current: false,
        status: "limited",
        until: "2026-10-23T12:15:00Z",
      },
      {
        id: "enabled-later",
        label: "Active",
        enabled: true,
        current: true,
        status: "limited",
        until: "2026-10-23T14:30:00Z",
      },
    ];
    expect(roomWords(accounts, now)).toBe("2 accounts, none with room · first back in 2 h 30 m");
    const picked = poolPickerWords({ harness: "claude-code", on: true, accounts }, () => undefined, now, "lab-mac");
    expect(picked.aside).toBe("Pool used up · first back in 2 h 30 m");
    expect(picked.tone).toBe("out");
  });

  it("says the rest once each", () => {
    expect(offlineNotice("lab-mac", true)).toMatch(/can't reach Claude while switching is on\.$/);
    expect(offlineNotice("lab-mac", false)).toBe("lab-mac's sessionpipe is offline.");
    expect(signInLead("lab-mac", "fiction@example.com")).toMatch(
      /^Sign in again as fiction@example\.com\. lab-mac opens/,
    );
    expect(stillSaving("lab-mac")).toBe("lab-mac is still saving the last change");
  });
});
