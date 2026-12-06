// SPDX-License-Identifier: Apache-2.0
// The control bodies, cleaned (control-pair.json, control-hello.json, control-ack.json).
// A field that breaks its schema is dropped, never guessed at; a body that breaks the
// required shape is null, which the route answers 400.
import {
  type Applied,
  type ControlOutcome,
  DELIVERY_MODES,
  type HarnessAccount,
  type HarnessStartOptions,
  INHERIT_LEVELS,
  type KeyType,
  MACHINE_SKILLS_MAX,
  type MachineMode,
  type MachinePool,
  type MachinePoolAccount,
  type MachineSkillItem,
  type MachineSkills,
  type MachineTriggers,
  type NoticeAckOutcome,
  type OfferNoticeInput,
  POOL_ACCOUNT_STATUSES,
  POOL_ACCOUNTS_MAX,
  POOL_ID_RE,
  type PoolAccountStatus,
  type RunLevel,
  SKILL_HARNESSES_MAX,
  SKILL_HASH_RE,
  SKILL_SLUG_RE,
  type SkillSource,
  START_PERMISSIONS,
  type StartPermission,
  validModel,
} from "../../shared/api.js";
import { isCalendarTime } from "../receiver/validate.js";
// The same reader the limits store uses for a limits.observed, so a hello's windows and an
// event's are one shape (server-core owns it; control only reads with it). Imported from
// limitsCore so parse.ts stays browser-safe for remote.ts / MemoryControl.
import { readWindows } from "../ui/limitsCore.js";
import { SESSION_REF } from "./refs.js";
import { FINAL_OUTCOMES, type Hello, isFinal, MACHINE_RE } from "./rows.js";

export { FINAL_OUTCOMES, type Hello, isFinal, MACHINE_RE };
export const CODE_RE = /^[A-Za-z0-9_-]{6,32}$/;
export const POLL_KEY_RE = /^[A-Za-z0-9_-]{22,128}$/;
export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export { SESSION_REF };
export const HARNESS_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** The delivery modes a hello may list and an ack may name (CONTROL.md §6; `inbox` from
 *  sessionpipe 0.13). Another word is dropped, never kept as a mode nobody can read. */
const MODES: ReadonlySet<string> = new Set(DELIVERY_MODES);
const MODE_RE = new RegExp(`^(?:${DELIVERY_MODES.join("|")})$`);
const OUTCOMES = new Set<string>(["progress", "taken", "delivered", "expired", "unsupported", "failed", "refused"]);
const ACCOUNT_EMAIL = /^[^@\s]{1,64}@[^@\s]{1,189}$/;
/** The most harnesses a hello lists that this receiver keeps: the three built in, and every
 *  ACP agent the machine has installed (sessionpipe 0.10 knows 29), with room to grow. */
export const HARNESSES_MAX = 64;
const MACHINE_MODES = new Set<string>(["safe", "auto", "inherit"]);

export type { HarnessAccount };

/** `key_types`: known kinds only, each once; null when absent or empty. */
export function parseKeyTypes(v: unknown): KeyType[] | null {
  if (!Array.isArray(v)) return null;
  const out = (["passkey", "device"] as const).filter((t) => v.includes(t));
  return out.length ? out : null;
}

/** A machine name is printed in a terminal and on a page: control characters are dropped. */
const stripControl = (s: string): string => [...s].filter((c) => c.charCodeAt(0) >= 0x20).join("");

const strs = (v: unknown, re: RegExp, max: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && re.test(x)).slice(0, max) : [];

/** control-hello.json and the pairing request's facts (the same fields). */
export function parseHello(body: unknown): Hello | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object" || typeof b.name !== "string" || !b.name.trim()) return null;
  if (!Array.isArray(b.harnesses) || !Array.isArray(b.modes) || typeof b.version !== "string") return null;
  const harnesses = strs(b.harnesses, HARNESS_RE, HARNESSES_MAX);
  const mode = typeof b.mode === "string" && MACHINE_MODES.has(b.mode) ? (b.mode as MachineMode) : null;
  return {
    name: stripControl(b.name).trim().slice(0, 80),
    harnesses,
    modes: strs(b.modes, MODE_RE, DELIVERY_MODES.length),
    keys: strs(b.keys, /^[A-Za-z0-9_-]{16,1400}$/, 50),
    version: b.version.slice(0, 40),
    waiting: strs(b.waiting, SESSION_REF, 500),
    folders: Array.isArray(b.folders) ? strs(b.folders, /^(\/|[A-Za-z]:[\\/])/, 50).map((f) => f.slice(0, 1024)) : null,
    mode,
    accounts: parseAccounts(b.accounts),
    files: b.files === true,
    promptFiles: b.prompt_files === true,
    start: parseStart(b.start, harnesses, mode),
    keyTypes: parseKeyTypes(b.key_types),
    pool: parsePool(b.pool),
    skills: parseSkills(b.skills),
    triggers: parseHelloTriggers(b.triggers),
    // Agents asking agents (CONTROL.md §13): said as booleans, or not at all.
    ...(typeof b.ask === "boolean" ? { ask: b.ask } : {}),
    ...(b.handoff === true ? { handoff: true } : {}),
  };
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const isTime = (v: unknown): v is string =>
  typeof v === "string" && RFC3339.test(v) && Number.isFinite(Date.parse(v)) && isCalendarTime(v);
/** A pooled account's id, and a pending login id (CONTROL.md, the pool): the same shape in
 *  the hello's `pool.accounts[].id` and a command's `pool_account` and `pool_order`. */
export const poolIdOk = (v: unknown): v is string => typeof v === "string" && POOL_ID_RE.test(v);

/** `pool` (DESIGN §2.3): the machine's pool, read strictly. The object itself must have
 *  `on`, a harness and an `accounts` list, or there is no pool (null; the rest of the hello
 *  stands). Within it, an account that breaks its shape (no id, an unknown status, `enabled`
 *  not a boolean) is dropped, never the pool; a malformed `email`, `label`, `until`,
 *  `limited_by` or window is dropped from its account. Ids are kept once each, at most POOL_ACCOUNTS_MAX, in the
 *  machine's order. */
export function parsePool(v: unknown): MachinePool | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const p = v as Record<string, unknown>;
  if (typeof p.on !== "boolean" || typeof p.harness !== "string" || !HARNESS_RE.test(p.harness)) return null;
  if (!Array.isArray(p.accounts)) return null;
  const accounts: MachinePoolAccount[] = [];
  for (const raw of p.accounts) {
    if (accounts.length >= POOL_ACCOUNTS_MAX) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const a = raw as Record<string, unknown>;
    if (!poolIdOk(a.id) || typeof a.enabled !== "boolean") continue;
    if (typeof a.status !== "string" || !(POOL_ACCOUNT_STATUSES as readonly string[]).includes(a.status)) continue;
    if (accounts.some((x) => x.id === a.id)) continue;
    const acc: MachinePoolAccount = {
      id: a.id,
      enabled: a.enabled,
      status: a.status as PoolAccountStatus,
      current: a.current === true,
    };
    const email = typeof a.email === "string" ? a.email.trim() : "";
    if (ACCOUNT_EMAIL.test(email)) acc.email = email;
    const label = typeof a.label === "string" ? stripControl(a.label).trim().slice(0, 80) : "";
    if (label) acc.label = label;
    if (isTime(a.until)) acc.until = new Date(a.until).toISOString();
    const windows = readWindows(a.windows);
    if (windows.length) acc.windows = windows;
    const limitedBy = a.limited_by ?? a.limitedBy;
    if (typeof limitedBy === "string" && /^[a-z0-9_]{1,64}$/.test(limitedBy)) acc.limitedBy = limitedBy;
    accounts.push(acc);
  }
  return { on: p.on, harness: p.harness, accounts };
}

const SKILL_SOURCES = new Set<string>(["managed", "symlink", "discovered", "claude-synced"]);

/** `skills` (CONTROL.md §2 `skills`): the machine's discovered skills and harnesses. */
export function parseSkills(v: unknown): MachineSkills | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const s = v as Record<string, unknown>;
  if (!Array.isArray(s.items) || !Array.isArray(s.harnesses)) return null;
  const harnesses = [...new Set(strs(s.harnesses, HARNESS_RE, SKILL_HARNESSES_MAX))];
  const items: MachineSkillItem[] = [];
  const seen = new Set<string>();
  for (const raw of s.items) {
    if (items.length >= MACHINE_SKILLS_MAX) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const it = raw as Record<string, unknown>;
    if (typeof it.slug !== "string" || !SKILL_SLUG_RE.test(it.slug) || seen.has(it.slug)) continue;
    if (typeof it.name !== "string" || !it.name.trim()) continue;
    if (typeof it.hash !== "string" || !SKILL_HASH_RE.test(it.hash)) continue;
    if (typeof it.source !== "string" || !SKILL_SOURCES.has(it.source)) continue;
    if (!Array.isArray(it.harnesses)) continue;
    seen.add(it.slug);
    const item: MachineSkillItem = {
      slug: it.slug,
      name: stripControl(it.name).trim().slice(0, 128),
      hash: it.hash,
      harnesses: [...new Set(strs(it.harnesses, HARNESS_RE, SKILL_HARNESSES_MAX))],
      source: it.source as SkillSource,
    };
    if (it.has_scripts === true || it.hasScripts === true) item.hasScripts = true;
    const cols = strs(it.collections, SKILL_SLUG_RE, 20);
    if (cols.length) item.collections = [...new Set(cols)];
    items.push(item);
  }
  return { items, harnesses };
}

const isLevel = (v: unknown): v is StartPermission =>
  typeof v === "string" && (START_PERMISSIONS as readonly string[]).includes(v);
const isRunLevel = (v: unknown): v is RunLevel => v === "inherit" || isLevel(v);

/** `start` (control-hello.json): one entry per harness the hello also lists. An entry for
 *  another harness is dropped, and so is one whose default is not among its levels (or
 *  `inherit`); unknown levels and malformed models are filtered out. On an `inherit`
 *  machine, or for a harness whose default is `inherit`, the levels a start may name are
 *  capped at `INHERIT_LEVELS` (CONTROL.md §3.1): its own default can't be ranked, so nothing
 *  wider is offered, whatever a hello lists. `inherit` itself is never a level to send.
 *  Null when there is nothing left. */
export function parseStart(
  v: unknown,
  harnesses: readonly string[],
  mode: MachineMode | null = null,
): Record<string, HarnessStartOptions> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, HarnessStartOptions> = {};
  for (const [h, raw] of Object.entries(v as Record<string, unknown>).slice(0, 50)) {
    if (!HARNESS_RE.test(h) || !harnesses.includes(h) || !raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    if (!isRunLevel(e.permission)) continue;
    const capped = mode === "inherit" || e.permission === "inherit";
    const permissions = Array.isArray(e.permissions)
      ? (capped ? INHERIT_LEVELS : START_PERMISSIONS).filter((l) => (e.permissions as unknown[]).includes(l))
      : [];
    if (!permissions.length) continue;
    if (e.permission !== "inherit" && !permissions.includes(e.permission)) continue;
    const entry: HarnessStartOptions = { permissions, permission: e.permission };
    if (Array.isArray(e.models)) {
      const models = [...new Set(e.models.filter(validModel))].slice(0, 50);
      if (models.length) entry.models = models;
    }
    if (e.any_model === true) entry.anyModel = true;
    out[h] = entry;
  }
  return Object.keys(out).length ? out : null;
}

/** `accounts`: a label the board shows for an account id, never checked against anything.
 *  Each is named by its email, or, for one with no email (sessionpipe 0.10: a Claude Code
 *  home on another API), by its `name` (`api.z.ai`), shown as printed text: control
 *  characters dropped, at most 200 characters. One with neither is dropped. `signed_in`
 *  (sessionpipe 0.13.3) is kept when it is a boolean; anything else is as if not sent,
 *  which reads unknown, never signed out. */
export function parseAccounts(v: unknown): HarnessAccount[] {
  if (!Array.isArray(v)) return [];
  const out: HarnessAccount[] = [];
  for (const a of v.slice(0, 20) as Record<string, unknown>[]) {
    if (!a || typeof a !== "object" || typeof a.harness !== "string" || !HARNESS_RE.test(a.harness)) continue;
    if (typeof a.id !== "string" || !a.id || a.id.length > 128) continue;
    const email = typeof a.email === "string" ? a.email.trim() : "";
    const name = typeof a.name === "string" ? stripControl(a.name).trim().slice(0, 200) : "";
    const label = ACCOUNT_EMAIL.test(email) ? { email } : name ? { name } : null;
    if (!label) continue;
    if (!out.some((x) => x.harness === a.harness && x.id === a.id))
      out.push({
        harness: a.harness,
        id: a.id,
        ...label,
        ...(typeof a.signed_in === "boolean" ? { signedIn: a.signed_in } : {}),
      });
  }
  return out;
}

export interface AckIn {
  id: string;
  outcome: ControlOutcome;
  at: string;
  mode?: string;
  session?: string;
  /** `copy_of` (sessionpipe 0.13): the session the command named, when a copy of it answered. */
  copyOf?: string;
  code?: string;
  detail?: string;
  reply?: string;
  seq?: number;
  /** What a start ran with (`taken`, `delivered`; sessionpipe 0.10). */
  applied?: Applied;
}

/** control-ack.json: an ack that breaks the schema is dropped, not guessed at. */
export function parseAcks(body: unknown, now: () => string): AckIn[] | null {
  const list = (body as { acks?: unknown })?.acks;
  if (!Array.isArray(list) || !list.length || list.length > 100) return null;
  const out: AckIn[] = [];
  for (const a of list as Record<string, unknown>[]) {
    if (!a || typeof a !== "object" || typeof a.id !== "string" || !ULID_RE.test(a.id)) continue;
    if (typeof a.outcome !== "string" || !OUTCOMES.has(a.outcome)) continue;
    const at = typeof a.at === "string" && Number.isFinite(Date.parse(a.at)) ? new Date(a.at).toISOString() : now();
    const ack: AckIn = { id: a.id, outcome: a.outcome as ControlOutcome, at };
    if (typeof a.mode === "string" && MODES.has(a.mode)) ack.mode = a.mode;
    if (typeof a.session === "string" && SESSION_REF.test(a.session)) ack.session = a.session;
    if (typeof a.copy_of === "string" && SESSION_REF.test(a.copy_of)) ack.copyOf = a.copy_of;
    if (typeof a.code === "string" && /^[a-z_]{1,40}$/.test(a.code)) ack.code = a.code;
    if (typeof a.detail === "string") ack.detail = a.detail.slice(0, 500);
    if (typeof a.reply === "string") ack.reply = a.reply.slice(0, 20_000);
    if (typeof a.seq === "number" && Number.isInteger(a.seq) && a.seq >= 0) ack.seq = a.seq;
    const applied = parseApplied(a.applied);
    if (applied) ack.applied = applied;
    out.push(ack);
  }
  return out;
}

/** An ack's `applied` (control-ack.json): a level (or `inherit`: it ran with no permission
 *  flag) and a model, each dropped when malformed; undefined when neither is left. */
export function parseApplied(v: unknown): Applied | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const a = v as Record<string, unknown>;
  const out: Applied = {};
  if (isRunLevel(a.permission)) out.permission = a.permission;
  if (validModel(a.model)) out.model = a.model;
  return out.permission || out.model ? out : undefined;
}

/** RFC 0004 §3 strict closed charsets matching schemas/v1/control-notice.json. */
export const NOTICE_TOPIC_RE = /^[a-z0-9][a-z0-9._/-]{0,79}$/;
export const NOTICE_SUBJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
export const NOTICE_STATE_RE = /^[a-z0-9_-]{1,32}$/;
export const NOTICE_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
export const NOTICE_EVENT_RE = /^[a-z][a-z0-9_.]{0,39}$/;
const NOTICE_ACK_OUTCOMES: ReadonlySet<string> = new Set([
  "taken",
  "ran",
  "refused",
  "no_match",
  "duplicate",
  "expired",
  "failed",
]);

/** `hello.triggers` (RFC 0004 §14): `{ on: boolean, topics: string[] }`, strictly validated. */
export function parseHelloTriggers(v: unknown): MachineTriggers | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const t = v as Record<string, unknown>;
  if (typeof t.on !== "boolean" || !Array.isArray(t.topics)) return null;
  const seen = new Set<string>();
  const topics: string[] = [];
  for (const raw of t.topics) {
    if (typeof raw !== "string" || !NOTICE_TOPIC_RE.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
    topics.push(raw);
    if (topics.length >= 64) break;
  }
  return { on: t.on, topics };
}

/** Validate an incoming unsigned notice offer (`POST /api/notices` or `/api/ui/triggers/notice`).
 *  Refuses any unknown field so no caller can smuggle prompt text, folder, or level (RFC 0004 §1). */
const ALLOWED_NOTICE_KEYS = new Set(["topic", "subject", "event", "state", "for", "by", "machineId"]);
export function parseNoticeInput(raw: unknown): OfferNoticeInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!ALLOWED_NOTICE_KEYS.has(k)) return null;
  if (typeof o.topic !== "string" || !NOTICE_TOPIC_RE.test(o.topic)) return null;
  if (typeof o.subject !== "string" || !NOTICE_SUBJECT_RE.test(o.subject)) return null;
  const out: OfferNoticeInput = { topic: o.topic, subject: o.subject };
  if (o.event !== undefined && o.event !== "") {
    if (typeof o.event !== "string" || !NOTICE_EVENT_RE.test(o.event)) return null;
    out.event = o.event;
  }
  if (o.state !== undefined && o.state !== "") {
    if (typeof o.state !== "string" || !NOTICE_STATE_RE.test(o.state)) return null;
    out.state = o.state;
  }
  if (o.for !== undefined && o.for !== "") {
    if (typeof o.for !== "string" || !NOTICE_ACTOR_RE.test(o.for)) return null;
    out.for = o.for;
  }
  if (o.by !== undefined && o.by !== "") {
    if (typeof o.by !== "string" || !NOTICE_ACTOR_RE.test(o.by)) return null;
    out.by = o.by;
  }
  if (o.machineId !== undefined && o.machineId !== "") {
    if (typeof o.machineId !== "string" || !MACHINE_RE.test(o.machineId)) return null;
    out.machineId = o.machineId;
  }
  return out;
}

export interface NoticeAckIn {
  id: string;
  outcome: NoticeAckOutcome;
  at: string;
  session?: string;
  code?: string;
}

export function parseNoticeAcks(body: unknown, now: () => string): NoticeAckIn[] | null {
  const list = (body as { acks?: unknown })?.acks;
  if (!Array.isArray(list) || !list.length || list.length > 100) return null;
  const out: NoticeAckIn[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !ULID_RE.test(raw.id)) continue;
    if (typeof raw.outcome !== "string" || !NOTICE_ACK_OUTCOMES.has(raw.outcome)) continue;
    const at =
      typeof raw.at === "string" && Number.isFinite(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : now();
    const ack: NoticeAckIn = { id: raw.id, outcome: raw.outcome as NoticeAckOutcome, at };
    if (typeof raw.session === "string" && SESSION_REF.test(raw.session)) ack.session = raw.session;
    if (typeof raw.code === "string" && /^[a-z0-9_]{1,40}$/.test(raw.code)) ack.code = raw.code;
    out.push(ack);
  }
  return out;
}
