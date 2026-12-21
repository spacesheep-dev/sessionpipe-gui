// SPDX-License-Identifier: Apache-2.0
// Owned by: web. The pool in words (UX-SPEC.md §2 in the pool review folder), pure and
// tested: an account's name, its status word from the hello (never from the numbers), the
// room count, the swap and served-by sentences, and the readings of a session's events
// that the session page and the chat need. Numbers still come from limits.ts; nothing
// here invents one.
import type {
  ControlActivity,
  LimitsEntry,
  LimitWindow,
  MachinePool,
  MachinePoolAccount,
  MachineSummary,
  ProtocolEvent,
  SessionSummary,
} from "@shared/api";
import {
  type AgentQuotaWords,
  isOut,
  orderWindows,
  type Reading,
  readWindow,
  staleWords,
  tightest,
  untilWords,
  windowLabel,
  windowSentence,
} from "./limits";
import { ago } from "./time";

const OUT_PERCENT = 98;

// ----- names (§2.1) -----

/** A row's title: the label, with the email muted after it; else the email; never the id. */
export function rowTitle(a: Pick<MachinePoolAccount, "label" | "email">): { title: string; muted?: string } {
  if (a.label) return a.email ? { title: a.label, muted: a.email } : { title: a.label };
  return { title: a.email ?? "Claude account" };
}

const local = (email: string): string => email.slice(0, email.indexOf("@"));

/** The name a sentence or the sidebar uses: the label, else the email's local part (the
 *  whole email when another shown account shares the local part, as `shortNames` does). */
export function sentenceName(
  a: Pick<MachinePoolAccount, "id" | "label" | "email">,
  shown: readonly Pick<MachinePoolAccount, "id" | "label" | "email">[] = [],
): string {
  if (a.label) return a.label;
  if (!a.email) return "Claude account";
  const twins = shown.filter(
    (x) => x.id !== a.id && !x.label && x.email && local(x.email) === local(a.email as string),
  );
  return twins.length ? a.email : local(a.email);
}

/** Possessive, as the spec writes it: "Fiction's", "fiction's". */
export const possessive = (name: string): string => `${name}'s`;

// ----- status words (§2.2) -----

export type StatusTone = "fg" | "fg-2" | "needs" | "fg-3";
export interface StatusWords {
  word: string;
  tone: StatusTone;
  /** " · resets in 2 h 10 m", from `until`; absent otherwise. */
  after?: string;
  /** error: the word is a quiet text button that opens sign-in. */
  action?: "sign-in";
}

/** The status word of one account, from the hello alone. `on` is the pool's switch: "In
 *  use" is never said while it is off. */
export function statusWords(
  a: Pick<MachinePoolAccount, "enabled" | "status" | "current" | "until">,
  on: boolean,
  now: number,
): StatusWords {
  if (!a.enabled || a.status === "disabled") return { word: "Off", tone: "fg-3" };
  if (a.status === "error") return { word: "Sign in again…", tone: "fg-2", action: "sign-in" };
  if (a.status === "limited") {
    const t = a.until ? Date.parse(a.until) : Number.NaN;
    return {
      word: "Used up",
      tone: "needs",
      ...(Number.isFinite(t) && t > now ? { after: ` · ${untilWords(t - now)}` } : {}),
    };
  }
  if (a.current && on) return { word: "In use", tone: "fg" };
  return { word: "Has room", tone: "fg-2" };
}

/** The tooltip on "Used up". */
export const USED_UP_TIP = "sessionpipe sets an account aside just before its limit, so a reply is never cut short.";

// ----- the room count (§2.3) -----

const hasRoom = (a: Pick<MachinePoolAccount, "enabled" | "status" | "current">): boolean =>
  a.enabled && (a.status === "ready" || (a.current && a.status !== "limited" && a.status !== "error"));

/** "3 accounts, 2 with room", "3 accounts, none with room · first back in 2 h 10 m",
 *  "1 account", "No accounts". Disabled and error accounts count, never as room. */
export function roomWords(accounts: readonly MachinePoolAccount[], now: number, withBack = true): string {
  const n = accounts.length;
  if (n === 0) return "No accounts";
  if (n === 1) return "1 account";
  const room = accounts.filter(hasRoom).length;
  if (room > 0) return `${n} accounts, ${room} with room`;
  const back = firstBack(
    accounts.filter((a) => a.enabled),
    now,
  );
  return `${n} accounts, none with room${withBack && back ? ` · ${back}` : ""}`;
}

/** "first back in 2 h 10 m": the earliest `until` still ahead, or null. */
export function firstBack(accounts: readonly Pick<MachinePoolAccount, "until">[], now: number): string | null {
  let soonest = Number.POSITIVE_INFINITY;
  for (const a of accounts) {
    const t = a.until ? Date.parse(a.until) : Number.NaN;
    if (Number.isFinite(t) && t > now && t < soonest) soonest = t;
  }
  if (!Number.isFinite(soonest)) return null;
  return `first back in ${untilWords(soonest - now).replace(/^resets in /, "")}`;
}

// ----- the policy sentence (§2.5) -----

export const POLICY_SENTENCE =
  "Requests go to the first account in this order that has room; a session stays on its account while it has room.";
export const switchHint = (on: boolean, machine: string, agent = "Claude Code"): string =>
  `${POLICY_SENTENCE} ${on ? `${agent} on ${machine} sends through sessionpipe while this is on.` : `${agent} on ${machine} uses its own login.`}`;

// ----- the swap sentence (§2.6) -----

/** The model a per-model week names, from its id: "seven_day_fable" → "Fable". */
const modelOf = (id: string): string => {
  const m = id.slice("seven_day_".length).replace(/_/g, " ");
  return m.charAt(0).toUpperCase() + m.slice(1);
};

/** Why an account was left, as the reason clause: "'s week is used up". Null when nothing
 *  is known. `limitedBy` is the hello's word when it has one; else the tightest window of
 *  the account's entry when it is out (≥ 98 %) or the account is `limited`. */
export function leftBecause(
  from: {
    status?: MachinePoolAccount["status"];
    limitedBy?: string;
    entry?: Pick<LimitsEntry, "windows"> | null;
  },
  now: number,
): string | null {
  if (from.status === "error" || from.limitedBy === "error") return "needs to sign in again";
  let id = from.limitedBy && from.limitedBy !== "rejected" ? from.limitedBy : undefined;
  if (!id && from.entry) {
    const w = tightest(from.entry, now);
    if (w) {
      const r = readWindow(w, now);
      if (from.status === "limited" || r.kind === "over" || r.kind === "none" || w.usedPercent >= OUT_PERCENT)
        id = w.id;
    }
  }
  if (!id) return from.status === "limited" || from.limitedBy === "rejected" ? "is used up" : null;
  if (id === "seven_day") return "week is used up";
  if (id === "five_hour") return "5 hours are used up";
  if (id.startsWith("seven_day_")) return `week for ${modelOf(id)} is used up`;
  if (id === "spend_limit") return "spend limit is reached";
  return "is used up";
}

/** "Switched to Fiction: Misha's week is used up"; "Switched to Fiction" when nothing is
 *  known; "Switched to Fiction from its own account" when the account it left has no name. */
export function swapWords(to: string, from: string | undefined, because: string | null): string {
  if (because) return `Switched to ${to}: ${possessive(from ?? "its own account")} ${because}`;
  return from ? `Switched to ${to}` : `Switched to ${to} from its own account`;
}

// ----- served by (§2.7) -----

const two = (n: number) => String(n).padStart(2, "0");
/** The clock time, h23, local. */
export const clockTime = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** "Served by Fiction since 14:02". */
export const servedWords = (name: string, sinceIso: string): string => `Served by ${name} since ${clockTime(sinceIso)}`;

// ----- the picker (§6) -----

/** The Agent menu's line for a pooled harness: the room count, and the current account's
 *  tightest window ("Misha, 5 hours 62% left, resets in 2 h 21 m"). */
export function poolAgentWords(
  pool: MachinePool,
  entryFor: (accountId: string) => LimitsEntry | undefined,
  now: number,
): { hint: string; detail?: string; out?: boolean } {
  const hint = roomWords(pool.accounts, now);
  const current = pool.accounts.find((a) => a.current && hasRoom(a));
  if (!current) return { hint, out: pool.accounts.length > 0 && !pool.accounts.some(hasRoom) };
  const e = entryFor(current.id);
  const w = e ? tightest(e, now) : null;
  const name = sentenceName(current, pool.accounts);
  return { hint, detail: w ? `${name}, ${windowSentence(w, now)}` : name };
}

// ----- the machines' pools -----

/** The account ids some machine pools (the Usage page draws them in their section, never
 *  free-standing), and the machines that pool each. */
export function pooledIds(machines: Iterable<Pick<MachineSummary, "name" | "control">>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of machines)
    for (const a of m.control?.pool?.accounts ?? []) {
      const where = out.get(a.id) ?? [];
      if (!where.includes(m.name)) where.push(m.name);
      out.set(a.id, where);
    }
  return out;
}

/** A machine pools accounts: its hello has `pool` with the switch on. */
export const pooling = (m: Pick<MachineSummary, "control"> | undefined): boolean => !!m?.control?.pool?.on;

// ----- a session's events (§7.1, §7.2) -----

export interface Swap {
  /** The `limits.observed` that first named the new account (its seq and time). */
  seq: number;
  at: string;
  /** The account it left: the session's own at first (may be undefined), then the last. */
  from?: string;
  to: string;
}

/** The switches in a session, from its `limits.observed` events' `account_id` in seq
 *  order: one swap each time the serving account changes. A report with no `account_id`
 *  says nothing. The events are the ones the session page already loads; nothing extra is
 *  fetched. When they begin at the session's beginning (`fromStart`), the account before
 *  the first report is the session's own (`accountId`); a window that begins later picks
 *  the serving account up from its first report, which is no switch: one that happened
 *  before it is in an older page, and drawn when that page is loaded. */
export function swaps(
  events: readonly ProtocolEvent[],
  s: Pick<SessionSummary, "accountId">,
  o: { fromStart?: boolean } = {},
): Swap[] {
  const out: Swap[] = [];
  let serving = s.accountId;
  let known = !!o.fromStart;
  const sorted = [...events].filter((e) => e.type === "limits.observed").sort((a, b) => a.session.seq - b.session.seq);
  for (const e of sorted) {
    const id = e.data?.account_id;
    if (typeof id !== "string" || !id) continue;
    if (!known || id === serving) {
      serving = id;
      known = true;
      continue;
    }
    out.push({ seq: e.session.seq, at: e.time, ...(serving ? { from: serving } : {}), to: id });
    serving = id;
  }
  return out;
}

/** Who serves the session now, from its events: the last swap's account when it is not
 *  the session's own, with when it took over. The same reading the server puts on
 *  `SessionSummary.servedBy`; this one works from the page's events. */
export function servedBy(
  events: readonly ProtocolEvent[],
  s: Pick<SessionSummary, "accountId">,
  o: { fromStart?: boolean } = {},
): { accountId: string; since: string } | null {
  const last = swaps(events, s, o).at(-1);
  return last && last.to !== s.accountId ? { accountId: last.to, since: last.at } : null;
}

// ----- the ack's detail -----

/** The link as it was written when it reads as an `https:` URL, else nothing: it comes
 *  from outside (a machine's ack, by way of spacesheep for a computer paired there) and is
 *  put on a button, so what does not parse as one is no link. */
function httpsUrl(s: string): string | null {
  try {
    return new URL(s).protocol === "https:" ? s : null;
  } catch {
    return null;
  }
}

/** A `login.begin`'s answer (CONTROL.md, the pool: the ack's `detail` is
 *  "<pending login id> <URL>", the id, one space, the URL): the id is the first word when
 *  it has the shape of one, the URL the first https URL anywhere in the line (so a daemon
 *  that words it more fully still reads) when it parses as one, and `text` what is left
 *  besides them. */
export function loginFromDetail(detail: string | undefined): {
  url: string | null;
  pendingId: string | null;
  text: string;
} {
  const d = (detail ?? "").trim();
  const m = /https:\/\/[^\s<>"']+/.exec(d);
  const url = m ? httpsUrl(m[0].replace(/[.,;:)\]]+$/, "")) : null;
  const first = d.split(/\s+/)[0] ?? "";
  const pendingId =
    url && first && !first.startsWith("https://") && /^[A-Za-z0-9._:-]{1,128}$/.test(first) ? first : null;
  let text = d;
  if (url) text = text.replace(url, "");
  if (pendingId) text = text.replace(pendingId, "");
  return { url, pendingId, text: text.replace(/\s{2,}/g, " ").trim() };
}

/** The pool commands among the activity, newest first: those on the pool's own session. */
export const isPoolActivity = (a: ControlActivity): boolean => a.kind === "pool";

// ----- the picker's line, as the Agent menu draws it (§6) -----

/** The Agent menu's pool-aware quota state: never alarms when failover accounts still have
 *  room. `tone: "out"` fires ONLY when every enabled account in the pool is exhausted (`ready
 *  === 0`); when the current account is out or low (<=20%) while another enabled account has
 *  room, returns calm neutral readiness (`"${ready} of ${total} accounts ready"`). Full pool
 *  breakdown goes in `asideTip` (`poolTip`) whenever `machine` is provided. */
export function poolPickerWords(
  pool: MachinePool,
  entryFor: (accountId: string) => LimitsEntry | undefined,
  now: number,
  machine?: string,
  agent?: string,
): AgentQuotaWords {
  const room = roomWords(pool.accounts, now);
  const enabled = pool.accounts.filter((a) => a.enabled);
  const total = enabled.length;

  const readingOf = (a: MachinePoolAccount): { entry: LimitsEntry; window: LimitWindow; reading: Reading } | null => {
    const e = entryFor(a.id);
    const t = e ? tightest(e, now) : null;
    if (!e || !t) return null;
    return { entry: e, window: t, reading: readWindow(t, now) };
  };
  const accountReady = (a: MachinePoolAccount): boolean => {
    if (!hasRoom(a)) return false;
    const info = readingOf(a);
    return !info || !isOut(info.reading);
  };

  const readyAccounts = enabled.filter(accountReady);
  const ready = readyAccounts.length;
  const current =
    pool.accounts.find((a) => a.current && a.enabled) ??
    pool.accounts.find((a) => a.current && hasRoom(a)) ??
    readyAccounts[0];
  const currentInfo = current ? readingOf(current) : null;
  const asideTip = machine ? poolTip(pool, machine, currentInfo?.entry, now, agent) : undefined;

  if (ready === 0) {
    const usedUp =
      enabled.some((a) => a.status === "limited") ||
      enabled.some((a) => {
        const info = readingOf(a);
        return !!info && isOut(info.reading);
      });
    if (!usedUp) return { detail: room, tone: "neutral", ...(asideTip ? { asideTip } : {}) };
    const back = firstBack(enabled, now) ?? (currentInfo?.reading.when || null);
    return {
      hint: "None left",
      detail: room,
      out: true,
      tone: "out",
      aside: back ? `Pool used up · ${back}` : "Pool used up",
      ...(asideTip ? { asideTip } : {}),
    };
  }

  // Current account is not ready in the hello, yet other enabled accounts have room.
  if (!current || !hasRoom(current)) {
    return {
      hint: `${ready} with room`,
      detail: room,
      out: false,
      tone: "neutral",
      aside: `${ready} of ${total} accounts ready`,
      ...(asideTip ? { asideTip } : {}),
    };
  }

  const name = sentenceName(current, pool.accounts);
  // No numbers, or every window has reset since (what was used after is unknown): calm readiness.
  if (!currentInfo) {
    return {
      detail: `${room} · ${name}`,
      tone: "neutral",
      ...(total > 1 ? { aside: `${ready} of ${total} accounts ready` } : {}),
      ...(asideTip ? { asideTip } : {}),
    };
  }

  const { entry: e, window: t, reading: r } = currentInfo;
  const stale = staleWords(e, now);
  const detail = [`${room} · ${name}`, windowLabel(t), r.when, stale ? `numbers ${stale}` : ""]
    .filter(Boolean)
    .join(", ");
  const currentOut = isOut(r);
  const currentLow = r.kind === "left" && Math.floor(r.room) <= 20;

  if ((currentOut || currentLow) && (ready >= 2 || (currentOut && ready >= 1))) {
    return {
      hint: `${ready} with room`,
      detail,
      out: false,
      tone: "neutral",
      aside: `${ready} of ${total} accounts ready`,
      ...(asideTip ? { asideTip } : {}),
    };
  }

  if (ready === 1 && currentLow) {
    return {
      hint: r.value,
      detail,
      out: false,
      tone: "low",
      aside: `${r.value} · last account`,
      ...(asideTip ? { asideTip } : {}),
    };
  }

  return {
    hint: r.value,
    detail,
    out: false,
    tone: "neutral",
    aside: total > 1 ? `${r.value} · ${ready} of ${total} ready` : r.value,
    ...(asideTip ? { asideTip } : {}),
  };
}

// ----- the sidebar's tooltip (§7.3) -----

/** One other account of the pool in a sentence: "Fiction has room.", "Spacesheep is used
 *  up, resets in 2 h 10 m.", "Misha needs to sign in again.", "Old is off." */
export function accountSentence(a: MachinePoolAccount, shown: readonly MachinePoolAccount[], now: number): string {
  const name = sentenceName(a, shown);
  const s = statusWords(a, false, now);
  if (s.word === "Off") return `${name} is off.`;
  if (s.action === "sign-in") return `${name} needs to sign in again.`;
  if (s.word === "Used up") return `${name} is used up${s.after ? `,${s.after.slice(2)}` : ""}.`;
  return `${name} has room.`;
}

/** The pooled machine's sidebar line, a sentence a line: the current account, where and
 *  that it is in use, each of its windows, every other account's state, how old the
 *  numbers are. With no account in room the first line is the count instead. */
export function poolTip(
  pool: MachinePool,
  machine: string,
  entry: LimitsEntry | undefined,
  now: number,
  agent = "Claude Code",
): string {
  const current = pool.accounts.find((a) => a.current && hasRoom(a));
  const lines = current
    ? [`${sentenceName(current, pool.accounts)}, ${agent} on ${machine}, in use.`]
    : [`${agent} on ${machine}: ${roomWords(pool.accounts, now)}.`];
  if (entry) lines.push(...orderWindows(entry.windows).map((w) => `${windowSentence(w, now, ": ")}.`));
  for (const a of pool.accounts) if (a !== current) lines.push(accountSentence(a, pool.accounts, now));
  const age = entry ? ago(entry.observedAt, now) : "";
  if (age) lines.push(`As of ${age}.`);
  return lines.join("\n");
}

// ----- a report's windows (§7.2) -----

/** The windows a `limits.observed` carries, read into the page's shape (`used_percent` →
 *  `usedPercent`), so the chat can say why an account was left from the report that said
 *  so. Empty when the event has none worth reading. */
export function eventWindows(e: Pick<ProtocolEvent, "data">): LimitWindow[] {
  const raw = e.data?.windows;
  if (!Array.isArray(raw)) return [];
  const out: LimitWindow[] = [];
  for (const w of raw as Record<string, unknown>[]) {
    if (!w || typeof w.id !== "string" || typeof w.used_percent !== "number") continue;
    out.push({
      id: w.id,
      usedPercent: w.used_percent,
      ...(typeof w.resets_at === "string" ? { resetsAt: w.resets_at } : {}),
      ...(typeof w.window_minutes === "number" ? { windowMinutes: w.window_minutes } : {}),
    });
  }
  return out;
}

// ----- the section's words (§3.5–§3.7, §4) -----

export const IMPORT_COMMAND = "sessionpipe pool add --import";
export const LOGIN_COMMAND = "sessionpipe pool add --login";
export const SAVING_ORDER = "saving order…";
/** Why the Toggle, the grips and Move are off while a command is out. */
export const stillSaving = (machine: string): string => `${machine} is still saving the last change`;
/** The daemon answered `unsupported`: it predates account switching. */
export const olderDaemon = (machine: string): string =>
  `${machine}'s sessionpipe is older than account switching. Update it there.`;
/** The Notice while the daemon is offline: plainer with the switch off. */
export const offlineNotice = (machine: string, on: boolean): string =>
  on
    ? `${machine}'s sessionpipe is offline, so Claude Code there can't reach Claude while switching is on.`
    : `${machine}'s sessionpipe is offline.`;
/** The sign-in group's lead sentence; "again as …" when opened from an error row. */
export const signInLead = (machine: string, again?: string): string =>
  `${again ? `Sign in again as ${again}. ` : ""}${machine} opens a sign-in link; you sign in on claude.ai and paste the code it shows. Nothing from the account reaches this device.`;
export const CODE_INCOMPLETE =
  "That isn't the whole code. Paste everything the page showed, including the part after #.";

/** What "Sign in to Claude…" does, decided from the hello before anything is sent. */
export interface SignInPlan {
  /** The pool commands, in order: `login.begin` alone with the pool on; with it off, `on`
   *  first (its delivered ack starts the sign-in), since the daemon refuses a `login.begin`
   *  while the pool is off (`pool_off`), a refusal the sheet can see coming. */
  actions: readonly ("on" | "login.begin")[];
  /** The sign-in group's lead sentence: what pressing the button does, in words. */
  lead: string;
  /** The primary's label. */
  button: string;
}

/** The sign-in's plan for a machine (§4): a pool that is off is turned on as part of
 *  signing in, and the lead says so; `again` is the account to sign in again as. A hello
 *  with no pool at all plans the plain sign-in: the daemon's own answer (unsupported) says
 *  what it cannot do. */
export function signInPlan(pool: Pick<MachinePool, "on"> | undefined, machine: string, again?: string): SignInPlan {
  const off = !!pool && !pool.on;
  const prefix = again ? `Sign in again as ${again}. ` : "";
  return {
    actions: off ? ["on", "login.begin"] : ["login.begin"],
    lead: off
      ? `${prefix}${machine} turns its pool on, then opens a sign-in link; you sign in on claude.ai and paste the code it shows. Nothing from the account reaches this device.`
      : signInLead(machine, again),
    button: "Sign in to Claude…",
  };
}
/** The status line while the `on` step is on its way. */
export const turningOn = (machine: string): string => `Turning ${possessive(machine)} pool on…`;
export const LOGIN_EXPIRED = "The sign-in took too long. Start over to get a new link.";
export const cannotSignInHere = (machine: string): string =>
  `${machine}'s sessionpipe can't sign in from here. Use the command below.`;

/** A machine's detail ends the sentence it is quoted in. */
const ended = (s: string): string => (/[.!?…]$/.test(s) ? s : `${s}.`);

export interface CommandNote {
  text: string;
  err: boolean;
  /** Stays until something else happens (unsupported); else gone after 8 s. */
  sticky?: boolean;
}

/** The note under the section header for a pool command's state (§3.6), with
 *  `refusal(code)` the app's refusal words; null once delivered (the hello says). */
export function commandNote(
  a: Pick<ControlActivity, "outcome" | "code" | "detail">,
  machine: string,
  online: boolean,
  refusal: (code: string | undefined) => string,
  /** Where the account that carries the machine's commands lives ("spacesheep.dev"). */
  host?: string,
): CommandNote | null {
  const detail = a.detail?.trim();
  switch (a.outcome) {
    case undefined:
    case "taken":
    case "progress":
      return { text: online ? `Sending to ${machine}…` : `Waiting for ${machine} to come online.`, err: false };
    case "delivered":
      return null;
    case "refused":
      // No code and no reason worth quoting (an older spacesheep notes the bare outcome):
      // "refused it.", never "refused it: refused."
      if (!a.code && (!detail || detail.toLowerCase() === "refused"))
        return { text: `${machine} refused it.`, err: true };
      return { text: `${machine} refused it: ${ended(a.code ? refusal(a.code) : detail!)}`, err: true };
    case "unsupported":
      return { text: olderDaemon(machine), err: true, sticky: true };
    case "failed":
      return { text: `It didn't reach ${machine}${detail ? `: ${ended(detail)}` : "."}`, err: true };
    case "expired":
      return { text: `${machine} didn't take it in time.`, err: true };
    case "unconfirmed":
      // The code `no_job`: spacesheep took the send and named no job, so no computer is
      // known to have taken it (the same two sentences as web/src/control/words.ts).
      return {
        text:
          a.code === "no_job"
            ? `Sent, but this app can't follow it. Check ${host || "spacesheep.dev"} to see how it went.`
            : host
              ? `No word from ${machine} since it took this. Check ${host} to see how it went.`
              : `No word from ${machine} since it took this. Check ${machine} to see how it went.`,
        err: true,
      };
  }
}

/** A sign-in's failure line (§4.2), or null while it is on its way or done. */
export function loginFailure(
  a: Pick<ControlActivity, "outcome" | "code" | "detail" | "poolAction">,
  machine: string,
  refusal: (code: string | undefined) => string,
): CommandNote | null {
  const detail = a.detail?.trim() ?? "";
  if (a.outcome === "unsupported") return { text: cannotSignInHere(machine), err: true, sticky: true };
  if (a.outcome === "refused") {
    if (a.poolAction === "login.complete") {
      if (a.code === "expired" || /expir|too long|ten minutes/i.test(detail)) return { text: LOGIN_EXPIRED, err: true };
      if (/already/i.test(detail)) {
        const email = /[^\s@]+@[^\s@]+\.[^\s@.]+/.exec(detail)?.[0]?.replace(/[.,;:]+$/, "");
        return { text: `${email ?? "That account"} is already on ${machine}.`, err: true };
      }
      return {
        text: `${machine} couldn't finish the sign-in: ${ended(detail || refusal(a.code))} Check the code and try again.`,
        err: true,
      };
    }
    return commandNote(a, machine, true, refusal);
  }
  return commandNote(a, machine, true, refusal);
}

/** The Remove confirm (§3.5): with one account left, what the machine is left with. */
export function removeConfirm(name: string, machine: string, last: boolean): { title: string; body: string } {
  return {
    title: `Remove ${name} from ${machine}?`,
    body: `sessionpipe forgets its sign-in on ${machine}. ${
      last
        ? `${machine} will have no accounts to switch between.`
        : "Sessions on it move to the next account with room."
    } Claude Code's own login is not touched.`,
  };
}

/** The list with the item at `from` moved to `to`; the same list when nothing moves. */
export function moveIn<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list];
  const out = [...list];
  const [it] = out.splice(from, 1);
  out.splice(to, 0, it as T);
  return out;
}
