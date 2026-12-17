// SPDX-License-Identifier: Apache-2.0
// Owned by: control-web. The New session sheet's state outside React (STEER-SPEC B.2, B.3):
// whether it is open and with what prefill, the board's context (its filter), which
// machine a plain "New session…" means, what each machine was last started with on this
// device (pruned to what it still advertises), and the draft. Every storage read and
// write is wrapped: a private window, or a page that cannot store, still starts sessions.
// The pure parts (`pickContext`, `pruneRemembered`, `aliasHidden`) are tested.
import type {
  ControlActivity,
  HarnessStartOptions,
  LimitsEntry,
  MachineControl,
  MachineSummary,
  RunLevel,
  SessionSummary,
  StartFile,
  StartPermission,
} from "@shared/api";
import { useSyncExternalStore } from "react";
import { type AgentQuotaWords, accountFor, agentWords } from "../lib/limits";
import { poolPickerWords } from "../lib/pool";
import { START } from "../native/accountWords.new";
import { expandHome, machineHome, typedFolder } from "./folders";

/** What an entry point knows: "here" is a session's machine, agent and folder. */
export function canStartHere(s: SessionSummary, machine?: MachineSummary) {
  const c = machine?.control;
  return !!(
    machine &&
    c &&
    s.cwd &&
    typedFolder(s.cwd, { machine: machine.name, home: machineHome(c), folders: c.folders }).ok
  );
}

export interface NewSessionTarget {
  projectKey?: string;
  machine?: string;
  harness?: string;
  /** Absolute, or `~/…` as events report it (expanded with the machine's home). */
  cwd?: string;
  text?: string;
  permission?: RunLevel;
  model?: string;
  files?: StartFile[];
  /** When `files` were uploaded (ms), where it is known: they are held a day from then. */
  filesAt?: number;
}

interface OpenState {
  open: boolean;
  target: NewSessionTarget;
  /** Bumped on every open, so the sheet takes the new prefill even when already open. */
  seq: number;
}

let state: OpenState = { open: false, target: {}, seq: 0 };
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

export function openNewSession(target: NewSessionTarget = {}): void {
  state = { open: true, target, seq: state.seq + 1 };
  emit();
}
export function closeNewSession(): void {
  if (!state.open) return;
  state = { ...state, open: false };
  emit();
}
export const newSessionOpen = (): boolean => state.open;

export function useNewSession(): OpenState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
}

// ----- the board's context (its machine and harness filter) -----

let boardFilter: { machine?: string; harness?: string } = {};
/** The board says which machine and harness it is filtered to (each one value, or none). */
export function setBoardFilter(f: { machine?: string; harness?: string }): void {
  boardFilter = { ...(f.machine ? { machine: f.machine } : {}), ...(f.harness ? { harness: f.harness } : {}) };
}
export const getBoardFilter = () => boardFilter;

// ----- storage -----

export const LAST_KEY = "sp.newSession.last";
export const BY_MACHINE_KEY = "sp.newSession.byMachine";
export const DRAFT_KEY = "sp.newSession.draft";

function read<T>(key: string): T | null {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, v: unknown): void {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(v));
  } catch {
    // Nowhere to keep it: the next open starts from the board's context.
  }
}

export interface Remembered {
  harness?: string;
  cwd?: string;
  /** `inherit`: the default on an inherit machine was the choice (nothing was sent). */
  permission?: RunLevel;
  model?: string;
}

export const readLast = (): { machine: string; harness?: string } | null => {
  const v = read<{ machine?: unknown; harness?: unknown }>(LAST_KEY);
  return v && typeof v.machine === "string"
    ? { machine: v.machine, ...(typeof v.harness === "string" ? { harness: v.harness } : {}) }
    : null;
};

export function readRemembered(machineId: string): Remembered {
  const all = read<Record<string, Remembered>>(BY_MACHINE_KEY);
  const r = all && typeof all === "object" ? all[machineId] : undefined;
  return r && typeof r === "object" ? r : {};
}

/** After a start: the machine is the next "New session…"'s, and its choices are kept. */
export function rememberStart(machine: string, machineId: string, r: Remembered): void {
  write(LAST_KEY, { machine, ...(r.harness ? { harness: r.harness } : {}) });
  const all = read<Record<string, Remembered>>(BY_MACHINE_KEY) ?? {};
  all[machineId] = Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as Remembered;
  write(BY_MACHINE_KEY, all);
}

export interface Draft {
  machine?: string;
  harness?: string;
  /** What the folder field holds: a choice's absolute path, or text typed by hand. */
  folder?: string;
  text: string;
  permission?: RunLevel;
  model?: string;
  /** Uploaded already (held here a day), so a restored draft can still send them. */
  files?: StartFile[];
  /** When the first of `files` was uploaded (ms): a day on, they are no longer held. */
  filesAt?: number;
}

/** A draft's files are held a day from their upload (server/control/files.ts). */
const DRAFT_FILES_MS = 24 * 3600_000;

export function readDraft(now = Date.now()): Draft | null {
  const d = read<Draft>(DRAFT_KEY);
  if (!d || typeof d !== "object" || typeof d.text !== "string") return null;
  if (d.files && typeof d.filesAt === "number" && now - d.filesAt >= DRAFT_FILES_MS) {
    const { files: _gone, filesAt: _at, ...rest } = d;
    return rest;
  }
  return d;
}
export function saveDraft(d: Draft | null): void {
  const empty = !d || (!d.text.trim() && !d.files?.length);
  write(DRAFT_KEY, empty ? null : d);
}

// ----- which machine, and what it still offers -----

export interface ContextInput {
  target?: NewSessionTarget;
  /** The board's filter. */
  filter?: { machine?: string; harness?: string };
  last?: { machine: string; harness?: string } | null;
  /** The sessions the store holds (machine and when it was last heard from). */
  sessions: readonly { machine?: string; harness?: string; lastAt: string }[];
  /** The machines a start can go to (paired here), in the sheet's order. */
  machines: readonly string[];
  /** Of those, the ones that can take a start from this page now (control/startGate.ts). */
  ready?: readonly string[];
}

/** The sheet's machine and agent when it opens: an explicit target, then a board filter
 *  of one value, then this device's last start, then the machine with the most recent
 *  session, then the first machine. A name that is not a paired machine is passed over;
 *  after the explicit target, while some machine can take a start, so is one that cannot. */
export function pickContext(o: ContextInput): { machine?: string; harness?: string } {
  const paired = (m: string | undefined): m is string => !!m && o.machines.includes(m);
  const t = o.target ?? {};
  if (paired(t.machine)) return { machine: t.machine, ...(t.harness ? { harness: t.harness } : {}) };
  const some = o.ready?.some(paired) ? o.ready.filter(paired) : o.machines;
  const ok = (m: string | undefined): m is string => !!m && some.includes(m);
  const harness = t.harness ?? o.filter?.harness;
  const withHarness = (machine: string, fallback?: string) => ({
    machine,
    ...(harness ? { harness } : fallback ? { harness: fallback } : {}),
  });
  if (ok(o.filter?.machine)) return withHarness(o.filter.machine);
  if (o.last && ok(o.last.machine)) return withHarness(o.last.machine, o.last.harness);
  let best: { machine: string; at: string } | null = null;
  for (const s of o.sessions)
    if (ok(s.machine) && (!best || s.lastAt > best.at)) best = { machine: s.machine, at: s.lastAt };
  if (best) return withHarness(best.machine);
  return some[0] ? withHarness(some[0]) : harness ? { harness } : {};
}

/** A remembered choice, less anything the machine no longer advertises: a harness not in
 *  its hello, a level not offered for that harness, a model where none is taken (or not
 *  on a closed list), a folder it would not allow. */
export function pruneRemembered(r: Remembered, c: MachineControl, machine: string): Remembered {
  const out: Remembered = {};
  const harness = r.harness && c.harnesses?.includes(r.harness) ? r.harness : undefined;
  if (harness) out.harness = harness;
  const opts = harness ? c.start?.[harness] : undefined;
  if (r.permission && permissionChoices(opts).includes(r.permission)) out.permission = r.permission;
  if (r.model && opts && (opts.anyModel || opts.models?.includes(r.model))) out.model = r.model;
  if (r.cwd) {
    const home = machineHome(c);
    const abs = expandHome(r.cwd, home);
    if (abs && typedFolder(abs, { folders: c.folders, home, machine }).ok) out.cwd = abs;
  }
  return out;
}

/** The Codex / Antigravity alias window (STEER-SPEC B.5): for 30 s after a start, a new
 *  session on the same machine, harness and folder that has no title of its own and is not
 *  the start's key is the same run under the harness's own id; the board hides it (its
 *  events still reach the store) until the window passes. Nothing is merged. */
export const ALIAS_WINDOW_MS = 30_000;
export function aliasHidden(
  s: { key: string; harness: string; machine?: string; cwd?: string; title?: string; startedAt?: string },
  starts: readonly ControlActivity[],
  machineIdOf: (name: string | undefined) => string | undefined,
  home: (machineId: string) => string | undefined,
  now: number,
): boolean {
  if (s.title) return false;
  const id = machineIdOf(s.machine);
  if (!id || !s.cwd) return false;
  for (const a of starts) {
    if (a.kind !== "start" || a.machineId !== id || !a.session || a.session === s.key) continue;
    if (now - Date.parse(a.at) > ALIAS_WINDOW_MS) continue;
    if (a.session.slice(0, a.session.indexOf(":")) !== s.harness) continue;
    const cwd = expandHome(s.cwd, home(id)) ?? s.cwd;
    if (a.cwd && cwd === a.cwd) return true;
  }
  return false;
}

// ----- the Permission row (CONTROL.md §2 `start`, §3.1) -----

/** The levels the sheet offers for a harness, in its order. On an `inherit` machine its
 *  default comes first, "As your own sessions on this machine", and is chosen by sending no
 *  level; the named ones after it are what the hello lists, already capped at safe there. */
export function permissionChoices(opts: HarnessStartOptions | undefined): RunLevel[] {
  if (!opts) return [];
  return opts.permission === "inherit" ? ["inherit", ...opts.permissions] : [...opts.permissions];
}

/** What a start carries for the chosen level: a level the hello lists, or nothing (the
 *  default on an `inherit` machine, a level it no longer lists). `inherit` is never sent. */
export function permissionToSend(
  opts: HarnessStartOptions | undefined,
  p: RunLevel | undefined,
): StartPermission | undefined {
  return p && p !== "inherit" && opts?.permissions.includes(p) ? p : undefined;
}

// ----- what a machine offers, in the picker's words -----

const shortVersion = (v: string | undefined): string | undefined => /^(\d+\.\d+)/.exec(v ?? "")?.[1];

/** A machine's row in the Machine picker, the facts that make the choice informed
 *  (STEER-SPEC B.3): at the right how it starts sessions ("auto", "safe mode", "0.9 · no
 *  model choice" for a daemon whose hello has no `start`, or "offline"), and under the
 *  name the agents it runs. */
export function machineFacts(
  c: MachineControl | undefined,
  label: (h: string) => string,
): { hint?: string; detail?: string } {
  if (!c) return {};
  const detail = c.harnesses?.length ? c.harnesses.map(label).join(", ") : undefined;
  if (!c.online) return { hint: "offline", ...(detail ? { detail } : {}) };
  const hint = !c.start
    ? `${shortVersion(c.version) ?? "older"} · no model choice`
    : c.mode === "safe"
      ? "safe mode"
      : c.mode === "auto"
        ? "auto"
        : c.mode === "inherit"
          ? "inherit mode"
          : undefined;
  return { ...(hint ? { hint } : {}), ...(detail ? { detail } : {}) };
}

/** The Permission row when the machine shows no pop-up for it: the one level a start gets
 *  there, or the machine's mode in the pop-up's words ("Safe", "Auto"), or that it is set on
 *  the machine, so the row keeps its place on every machine; `note` a fact of its own that
 *  goes under it. Null when a pop-up is shown. */
export function fixedPermission(
  c: MachineControl | undefined,
  harness: string | undefined,
  label: Record<string, string>,
): { value: string; note?: string } | null {
  const choices = permissionChoices(harness ? c?.start?.[harness] : undefined);
  if (choices.length >= 2) return null;
  if (choices.length === 1) return { value: label[choices[0]!] ?? choices[0]! };
  if (c?.mode === "safe" || c?.mode === "auto") return { value: label[c.mode] ?? c.mode };
  // An agent with no start options on an inherit machine is driven over ACP, whose asks
  // the machine refuses as in safe (CONTROL.md §6); its own settings decide the rest.
  if (c?.mode === "inherit") return { value: START.ownSettings, note: START.ownSettingsRefused };
  return { value: START.setOnMachine };
}

/** That value in one run, note and all ("Its own settings. Anything it asks permission for
 *  is refused."), where nothing goes under it: a desktop's options line, a workflow step. */
export const fixedLine = (f: { value: string; note?: string }): string => (f.note ? `${f.value}. ${f.note}` : f.value);

/** What an agent's account has left on a machine, for its row in the Agent menu: on a
 *  machine whose hello pools that harness with the switch on and an account enabled, the
 *  pool's calm quota state (`poolPickerWords`); else the machine's own login (`accountFor`),
 *  noting in `asideTip` when account switching is off for a multi-account pool. */
export function agentLeft(
  harness: string,
  machine: string,
  c: MachineControl | undefined,
  limits: readonly LimitsEntry[],
  now: number,
  agent?: string,
): AgentQuotaWords {
  const pool = c?.pool;
  if (pool?.on && pool.harness === harness && pool.accounts.some((a) => a.enabled))
    return poolPickerWords(
      pool,
      (id) => limits.find((e) => e.harness === harness && e.accountId === id),
      now,
      machine,
      agent,
    );
  const w = agentWords(accountFor(harness, machine, c?.accounts, limits), now);
  if (pool && pool.harness === harness && !pool.on && pool.accounts.length > 1) {
    const offNote = `Account switching is off on ${machine}.`;
    return { ...w, asideTip: w.asideTip ? `${w.asideTip}\n${offNote}` : offNote };
  }
  return w;
}

/** A file New session uploads again when another machine is chosen: one whose bytes it
 *  still has, uploaded (or on its way, or failed in a way trying again can mend) for a
 *  machine reached through spacesheep where the one chosen now is not, or the other way
 *  round. A file held here is not where spacesheep looks, nor one spacesheep holds where
 *  this board does; every computer reached through spacesheep fetches from the same
 *  account, and this board holds a file for any of its own. */
export function uploadsAgain(
  f: { file?: unknown; to?: { remote: boolean }; failed?: { retry: boolean } },
  remote: boolean,
): boolean {
  if (!f.file || !f.to || f.to.remote === remote) return false;
  return !f.failed || f.failed.retry;
}
