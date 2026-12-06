// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. Pure local Triggers reader, shell-line builder, dry-run tester,
// and safe narrowing operations (RFC 0004 / CONTROL.md §14).
//
// Security boundary:
//   - Widening operations (`triggers on`, `trigger add`, `trigger resume`) are NEVER
//     performed over HTTP; the UI builds the exact `sessionpipe trigger add ...` or
//     `sessionpipe trigger resume ...` line for the person to confirm at their terminal.
//   - Narrowing operations (`triggers off`, `trigger pause`, `trigger remove`) only reduce
//     what this machine runs and require no interactive terminal confirmation (RFC 0004 §2).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type LocalTriggersSnapshot,
  type MachineMode,
  type ReceiverNoticeEntry,
  type StartPermission,
  TRIGGER_NAME_RE,
  type TriggerHistoryEntry,
  type TriggerOutcome,
  type TriggerRuleSummary,
  type TriggerSource,
  type TriggerTarget,
  type TriggerTestInput,
  type TriggerTestResult,
  type TriggerWhen,
} from "../../shared/api.js";
import { findSessionpipeBin, runSessionpipe } from "./localMachine.js";

export interface TriggersEnv {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  receiverHost?: string;
}

interface RawRule {
  name?: unknown;
  paused?: unknown;
  source?: unknown;
  when?: unknown;
  subject?: unknown;
  target?: unknown;
  folder?: unknown;
  level?: unknown;
  tools?: unknown;
  cap?: unknown;
  words?: unknown;
}

interface RawTriggersFile {
  v?: unknown;
  on?: unknown;
  rules?: unknown;
}

interface RawRuleState {
  day?: unknown;
  runs_today?: unknown;
  runsToday?: unknown;
  count?: unknown;
  history?: unknown;
  recent?: unknown;
}

const LEVELS: readonly StartPermission[] = ["read", "safe", "edits", "auto"];
const LEVEL_RANK: Record<StartPermission, number> = { read: 0, safe: 1, edits: 2, auto: 3 };
const BARE_TOKEN_RE = /^[A-Za-z0-9_./:@=+-]+$/;

export function shellQuote(val: string): string {
  if (val.length > 0 && BARE_TOKEN_RE.test(val) && !val.startsWith("-") && !val.startsWith("=")) return val;
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function flagArg(flag: string, val: string): string {
  const q = shellQuote(val);
  return val.startsWith("-") ? `${flag}=${q}` : `${flag} ${q}`;
}

/** Build the exact sh/bash/zsh-safe `sessionpipe trigger add ...` command in canonical flag order
 *  matching `packages/core/src/triggers/line.ts` (RFC 0004 §2). */
export function buildTriggerAddLine(rule: {
  name: string;
  source: TriggerSource;
  when?: TriggerWhen;
  subject?: string;
  target: TriggerTarget;
  folder: string;
  level: StartPermission;
  tools: string[];
  capPerDay: number;
  words: string;
}): string {
  const parts: string[] = ["sessionpipe trigger add", shellQuote(rule.name)];
  if (rule.source.kind === "notice") {
    parts.push(flagArg("--on", rule.source.receiver));
    parts.push(flagArg("--topic", rule.source.topic));
    if (rule.source.event) parts.push(flagArg("--event", rule.source.event));
  } else {
    parts.push(flagArg("--every", rule.source.every));
  }
  for (const s of rule.when?.state ?? []) parts.push(flagArg("--when", `state=${s}`));
  for (const f of rule.when?.for ?? []) parts.push(flagArg("--when", `for=${f}`));
  for (const b of rule.when?.by ?? []) parts.push(flagArg("--when", `by=${b}`));
  if (rule.subject) parts.push(flagArg("--subject", rule.subject));
  if (rule.target.kind === "start") parts.push(flagArg("--start", rule.target.harness));
  else parts.push(flagArg("--continue", rule.target.session));
  parts.push(flagArg("--folder", rule.folder));
  if (rule.level) parts.push(flagArg("--level", rule.level));
  if (rule.tools.length) parts.push(flagArg("--tools", rule.tools.join(",")));
  if (rule.capPerDay > 0) parts.push(flagArg("--cap", `${rule.capPerDay}/day`));
  parts.push(flagArg("--words", rule.words));
  return parts.join(" ");
}

export function resolveConfigDir(opts: TriggersEnv = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  if (env.SESSIONPIPE_CONFIG_DIR) return env.SESSIONPIPE_CONFIG_DIR;
  if (platform === "win32" && env.APPDATA) return path.join(env.APPDATA, "sessionpipe");
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "sessionpipe");
  return path.join(home, ".config", "sessionpipe");
}

export function resolveStateDir(opts: TriggersEnv = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  if (env.SESSIONPIPE_STATE_DIR) return env.SESSIONPIPE_STATE_DIR;
  if (platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "sessionpipe");
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, "sessionpipe");
  return path.join(home, ".local", "state", "sessionpipe");
}

function readJsonFile(file: string): unknown {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeAtomicPrivate(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function asLevel(v: unknown, fallback: StartPermission): StartPermission {
  return typeof v === "string" && (LEVELS as readonly string[]).includes(v) ? (v as StartPermission) : fallback;
}

function asStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.length > 0);
}

export function effectiveLevelFor(
  requested: StartPermission,
  source: TriggerSource,
  machineMode?: MachineMode,
): { level: StartPermission; why?: string } {
  let effective = requested;
  let why: string | undefined;
  // RFC 0004 §13: notice rules cap at `edits`; `auto` is for clock rules only.
  if (source.kind === "notice" && LEVEL_RANK[effective] > LEVEL_RANK.edits) {
    effective = "edits";
    why = "notice rules cap at edits";
  }
  if (machineMode === "safe" && LEVEL_RANK[effective] > LEVEL_RANK.safe) {
    effective = "safe";
    why = "capped by this computer's safe mode";
  }
  return { level: effective, ...(why ? { why } : {}) };
}

function localDayKey(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseHistoryEntry(ruleName: string, raw: unknown): TriggerHistoryEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const at = typeof o.at === "string" ? o.at : typeof o.time === "string" ? o.time : null;
  const outcomeRaw = typeof o.outcome === "string" ? o.outcome : null;
  const outcome: TriggerOutcome =
    outcomeRaw === "ran" ||
    outcomeRaw === "refused" ||
    outcomeRaw === "failed" ||
    outcomeRaw === "taken" ||
    outcomeRaw === "missed"
      ? outcomeRaw
      : "ran";
  if (!at) return null;
  return {
    at,
    rule: typeof o.rule === "string" ? o.rule : ruleName,
    ...(typeof o.subject === "string" ? { subject: o.subject } : {}),
    ...(typeof o.state === "string" ? { state: o.state } : {}),
    outcome,
    ...(typeof o.session === "string" ? { session: o.session } : {}),
    ...(typeof o.code === "string" ? { code: o.code } : {}),
    ...(typeof o.detail === "string" ? { detail: o.detail } : typeof o.why === "string" ? { detail: o.why } : {}),
    ...(typeof o.duration_ms === "number"
      ? { durationMs: o.duration_ms }
      : typeof o.durationMs === "number"
        ? { durationMs: o.durationMs }
        : {}),
  };
}

function parseRule(
  raw: RawRule,
  machineMode: MachineMode | undefined,
  stateMap: Map<string, { runsToday: number; history: TriggerHistoryEntry[] }>,
): TriggerRuleSummary | null {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.name !== "string" || !TRIGGER_NAME_RE.test(raw.name)) return null;
  const srcObj = raw.source && typeof raw.source === "object" ? (raw.source as Record<string, unknown>) : null;
  if (!srcObj) return null;
  let source: TriggerSource;
  if (typeof srcObj.every === "string" && srcObj.every.trim()) {
    source = { kind: "clock", every: srcObj.every.trim() };
  } else if (typeof srcObj.receiver === "string" && typeof srcObj.topic === "string") {
    source = {
      kind: "notice",
      receiver: srcObj.receiver,
      topic: srcObj.topic,
      ...(typeof srcObj.event === "string" && srcObj.event ? { event: srcObj.event } : {}),
    };
  } else {
    return null;
  }

  const tgtObj = raw.target && typeof raw.target === "object" ? (raw.target as Record<string, unknown>) : null;
  if (!tgtObj) return null;
  let target: TriggerTarget;
  if (typeof tgtObj.start === "string" && tgtObj.start) target = { kind: "start", harness: tgtObj.start };
  else if (typeof tgtObj.continue === "string" && tgtObj.continue)
    target = { kind: "continue", session: tgtObj.continue };
  else return null;

  const whenObj = raw.when && typeof raw.when === "object" ? (raw.when as Record<string, unknown>) : null;
  const when: TriggerWhen | undefined = whenObj
    ? {
        ...(asStringList(whenObj.state).length ? { state: asStringList(whenObj.state) } : {}),
        ...(asStringList(whenObj.for).length ? { for: asStringList(whenObj.for) } : {}),
        ...(asStringList(whenObj.by).length ? { by: asStringList(whenObj.by) } : {}),
      }
    : undefined;
  const hasWhen = when && (when.state?.length || when.for?.length || when.by?.length);

  const folder = typeof raw.folder === "string" ? raw.folder : "~";
  const level = asLevel(raw.level, "safe");
  const eff = effectiveLevelFor(level, source, machineMode);
  const tools = asStringList(raw.tools);
  const capObj = raw.cap && typeof raw.cap === "object" ? (raw.cap as Record<string, unknown>) : null;
  const capPerDay =
    typeof capObj?.per_day === "number" && Number.isInteger(capObj.per_day) && capObj.per_day > 0
      ? capObj.per_day
      : typeof capObj?.perDay === "number" && Number.isInteger(capObj.perDay) && capObj.perDay > 0
        ? capObj.perDay
        : 5;
  const words = typeof raw.words === "string" ? raw.words : "";
  const subject = typeof raw.subject === "string" && raw.subject ? raw.subject : undefined;
  const st = stateMap.get(raw.name);

  return {
    name: raw.name,
    paused: raw.paused === true,
    source,
    ...(hasWhen ? { when } : {}),
    ...(subject ? { subject } : {}),
    target,
    folder,
    level,
    effectiveLevel: eff.level,
    ...(eff.why ? { effectiveWhy: eff.why } : {}),
    tools,
    capPerDay,
    runsToday: st?.runsToday ?? 0,
    words,
    line: buildTriggerAddLine({
      name: raw.name,
      source,
      ...(hasWhen ? { when } : {}),
      ...(subject ? { subject } : {}),
      target,
      folder,
      level,
      tools,
      capPerDay,
      words,
    }),
    resumeLine: `sessionpipe trigger resume ${shellQuote(raw.name)}`,
    ...(st?.history[0] ? { lastRun: st.history[0] } : {}),
  };
}

/** Read local `~/.config/sessionpipe/triggers.json` + `~/.local/state/sessionpipe/trigger-state.json`. */
export function readLocalTriggers(
  opts: TriggersEnv = {},
  receiverNotices: ReceiverNoticeEntry[] = [],
): LocalTriggersSnapshot {
  const configDir = resolveConfigDir(opts);
  const stateDir = resolveStateDir(opts);
  const rulesFile = path.join(configDir, "triggers.json");
  const stateFile = path.join(stateDir, "trigger-state.json");
  const controlFile = path.join(configDir, "control.json");
  const problems: string[] = [];

  const controlRaw = readJsonFile(controlFile) as Record<string, unknown> | null;
  const machineMode =
    controlRaw && (controlRaw.mode === "safe" || controlRaw.mode === "auto" || controlRaw.mode === "inherit")
      ? (controlRaw.mode as MachineMode)
      : undefined;
  const machineFolders = controlRaw ? asStringList(controlRaw.folders) : [];

  const today = localDayKey();
  const stateMap = new Map<string, { runsToday: number; history: TriggerHistoryEntry[] }>();
  const allHistory: TriggerHistoryEntry[] = [];
  const stateRaw = readJsonFile(stateFile) as Record<string, unknown> | null;
  if (stateRaw && typeof stateRaw === "object") {
    const rulesObj =
      stateRaw.rules && typeof stateRaw.rules === "object"
        ? (stateRaw.rules as Record<string, RawRuleState>)
        : undefined;
    if (rulesObj) {
      for (const [name, entry] of Object.entries(rulesObj)) {
        if (!entry || typeof entry !== "object") continue;
        const day = typeof entry.day === "string" ? entry.day : undefined;
        const count =
          typeof entry.runs_today === "number"
            ? entry.runs_today
            : typeof entry.runsToday === "number"
              ? entry.runsToday
              : typeof entry.count === "number"
                ? entry.count
                : 0;
        const runsToday = !day || day === today ? count : 0;
        const rawList = Array.isArray(entry.history) ? entry.history : Array.isArray(entry.recent) ? entry.recent : [];
        const hist = rawList
          .map((item) => parseHistoryEntry(name, item))
          .filter((item): item is TriggerHistoryEntry => item !== null)
          .sort((a, b) => (a.at < b.at ? 1 : -1));
        stateMap.set(name, { runsToday, history: hist });
        allHistory.push(...hist);
      }
    }
    if (Array.isArray(stateRaw.history)) {
      for (const item of stateRaw.history) {
        const parsed = parseHistoryEntry("unknown", item);
        if (parsed) allHistory.push(parsed);
      }
    }
  }
  allHistory.sort((a, b) => (a.at < b.at ? 1 : -1));

  const rawFile = readJsonFile(rulesFile) as RawTriggersFile | null;
  const on = rawFile?.on === true;
  const rules: TriggerRuleSummary[] = [];
  if (rawFile && Array.isArray(rawFile.rules)) {
    for (const rawRule of rawFile.rules as RawRule[]) {
      const parsed = parseRule(rawRule, machineMode, stateMap);
      if (parsed) rules.push(parsed);
      else problems.push("Skipped an unreadable rule entry in triggers.json.");
    }
  }

  return {
    available: true,
    on,
    ...(machineMode ? { machineMode } : {}),
    machineFolders,
    receiverHost: opts.receiverHost ?? "localhost:4311",
    rulesFile,
    rules,
    history: allHistory.slice(0, 60),
    receiverNotices,
    problems,
  };
}

/** Pure dry-run evaluation of a rule against a sample notice or clock tick (runs nothing). */
export function evaluateTriggerTest(
  rule: TriggerRuleSummary,
  input: TriggerTestInput,
  ctx: { triggersOn: boolean },
): TriggerTestResult {
  const target =
    rule.target.kind === "start" ? `${rule.target.harness} (new session)` : `continue ${rule.target.session}`;
  if (!ctx.triggersOn) {
    return {
      rule: rule.name,
      wouldRun: false,
      code: "triggers_off",
      reason: "Triggers are off on this computer. Run `sessionpipe triggers on` in your terminal.",
    };
  }
  if (rule.paused) {
    return {
      rule: rule.name,
      wouldRun: false,
      code: "paused",
      reason: `Rule "${rule.name}" is paused. Resume it in your terminal with: ${rule.resumeLine}`,
    };
  }
  if (rule.runsToday >= rule.capPerDay) {
    return {
      rule: rule.name,
      wouldRun: false,
      code: "cap_reached",
      reason: `Daily cap reached (${rule.runsToday}/${rule.capPerDay} runs today).`,
    };
  }
  if (rule.source.kind === "notice") {
    const subject = (input.subject ?? "").trim();
    if (!subject) {
      return {
        rule: rule.name,
        wouldRun: false,
        code: "missing_subject",
        reason: "Enter a sample subject (for example X-142 or PR-42) to test this notice rule.",
      };
    }
    if (rule.subject) {
      try {
        const re = new RegExp(rule.subject);
        if (!re.test(subject)) {
          return {
            rule: rule.name,
            wouldRun: false,
            code: "subject_mismatch",
            reason: `Subject "${subject}" does not match pattern /${rule.subject}/.`,
          };
        }
      } catch {
        return {
          rule: rule.name,
          wouldRun: false,
          code: "bad_pattern",
          reason: `Rule subject pattern /${rule.subject}/ is not a valid regex.`,
        };
      }
    }
    const stateVal = input.state?.trim();
    const forVal = input.for?.trim();
    const byVal = input.by?.trim();
    if (rule.when?.state?.length && (!stateVal || !rule.when.state.includes(stateVal))) {
      return {
        rule: rule.name,
        wouldRun: false,
        code: "state_mismatch",
        reason: `Expected state in [${rule.when.state.join(", ")}], got "${stateVal || "(none)"}".`,
      };
    }
    if (rule.when?.for?.length && (!forVal || !rule.when.for.includes(forVal))) {
      return {
        rule: rule.name,
        wouldRun: false,
        code: "for_mismatch",
        reason: `Expected for in [${rule.when.for.join(", ")}], got "${forVal || "(none)"}".`,
      };
    }
    if (rule.when?.by?.length && (!byVal || !rule.when.by.includes(byVal))) {
      return {
        rule: rule.name,
        wouldRun: false,
        code: "by_mismatch",
        reason: `Expected by in [${rule.when.by.join(", ")}], got "${byVal || "(none)"}".`,
      };
    }
    const renderedWords = rule.words
      .replaceAll("{subject}", `\`${subject}\``)
      .replaceAll("{state}", stateVal ? `\`${stateVal}\`` : "`(none)`")
      .replaceAll("{for}", forVal ? `\`${forVal}\`` : "`(none)`")
      .replaceAll("{by}", byVal ? `\`${byVal}\`` : "`(none)`");
    return {
      rule: rule.name,
      wouldRun: true,
      effectiveLevel: rule.effectiveLevel,
      ...(rule.effectiveWhy ? { effectiveWhy: rule.effectiveWhy } : {}),
      folder: rule.folder,
      target,
      renderedWords,
    };
  }

  return {
    rule: rule.name,
    wouldRun: true,
    effectiveLevel: rule.effectiveLevel,
    ...(rule.effectiveWhy ? { effectiveWhy: rule.effectiveWhy } : {}),
    folder: rule.folder,
    target,
    renderedWords: rule.words,
  };
}

/** Narrowing-only local mutation: turn triggers OFF on this computer (never ON). */
export async function narrowTriggersOff(opts: TriggersEnv = {}): Promise<void> {
  const bin = opts.env ? null : findSessionpipeBin();
  if (bin) {
    try {
      await runSessionpipe(bin, ["triggers", "off"]);
      return;
    } catch {
      // Fall back to direct narrowing of triggers.json when installed CLI predates triggers.
    }
  }
  const file = path.join(resolveConfigDir(opts), "triggers.json");
  const cur = (readJsonFile(file) as RawTriggersFile | null) ?? { v: 1, on: false, rules: [] };
  writeAtomicPrivate(file, { v: 1, ...cur, on: false });
}

/** Narrowing-only local mutation: pause one rule (never resumes). */
export async function narrowPauseRule(name: string, opts: TriggersEnv = {}): Promise<boolean> {
  if (!TRIGGER_NAME_RE.test(name)) return false;
  const bin = opts.env ? null : findSessionpipeBin();
  if (bin) {
    try {
      await runSessionpipe(bin, ["trigger", "pause", name]);
      return true;
    } catch {
      // Fall back to direct narrowing of triggers.json.
    }
  }
  const file = path.join(resolveConfigDir(opts), "triggers.json");
  const cur = readJsonFile(file) as RawTriggersFile | null;
  if (!cur || !Array.isArray(cur.rules)) return false;
  let found = false;
  const rules = (cur.rules as RawRule[]).map((r) => {
    if (r?.name === name) {
      found = true;
      return { ...r, paused: true };
    }
    return r;
  });
  if (!found) return false;
  writeAtomicPrivate(file, { v: 1, ...cur, rules });
  return true;
}

/** Narrowing-only local mutation: remove one rule. */
export async function narrowRemoveRule(name: string, opts: TriggersEnv = {}): Promise<boolean> {
  if (!TRIGGER_NAME_RE.test(name)) return false;
  const bin = opts.env ? null : findSessionpipeBin();
  if (bin) {
    try {
      await runSessionpipe(bin, ["trigger", "remove", name]);
      return true;
    } catch {
      // Fall back to direct narrowing of triggers.json.
    }
  }
  const file = path.join(resolveConfigDir(opts), "triggers.json");
  const cur = readJsonFile(file) as RawTriggersFile | null;
  if (!cur || !Array.isArray(cur.rules)) return false;
  const before = cur.rules.length;
  const rules = (cur.rules as RawRule[]).filter((r) => r?.name !== name);
  if (rules.length === before) return false;
  writeAtomicPrivate(file, { v: 1, ...cur, rules });
  return true;
}
