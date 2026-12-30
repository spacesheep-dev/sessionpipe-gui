// SPDX-License-Identifier: Apache-2.0
import type { SessionSummary, Tier } from "./api.js";

export type SubjectTone = "slate" | "blue" | "purple" | "teal" | "ochre";
export type ConfirmedOutcome = "merged" | "failed" | "open_pr";
export type ForgePrimitive = { fill?: boolean } & (
  | { kind: "path"; d: string }
  | { kind: "circle"; cx: number; cy: number; r: number }
  | { kind: "rect"; x: number; y: number; width: number; height: number; rx?: number }
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number }
);
export interface ForgedIconRecipe {
  id: string;
  label: string;
  tone: SubjectTone;
  shapes: ForgePrimitive[];
}
export type SessionIconOverride = { kind: "builtin"; id: SubjectIconId } | { kind: "harness" };
export type SessionIcon =
  | { kind: "harness" }
  | ({ kind: "builtin" } & Subject)
  | { kind: "forged"; recipe: ForgedIconRecipe };

const library = {
  lock: [
    "blue",
    "Authentication",
    /\b(?:lock|auth|oauth2?|authentication|authorization|jwt|tokens?|sign[ -]?in|login|session cookie)\b/i,
  ],
  phone: ["blue", "Mobile", /\b(?:iphone|phone|duo|ios|mobile|android|ipad)\b/i],
  mic: ["purple", "Voice", /\b(?:dictation|dictate|voice|audio|microphone|mic|sound|waveform|speech)\b/i],
  clock: ["blue", "Time", /\b(?:clock|time|timezone|time zone|schedule[dr]?|cron|timers?|timestamps?)\b/i],
  rocket: [
    "purple",
    "Release",
    /\b(?:rocket|releases?|notarize[ds]?|semver|publish(?:ed|ing)?|v\d+\.\d+|deploy(?:ment|ed|ing)?)\b/i,
  ],
  palette: ["purple", "Color", /\b(?:palette|contrast|colou?rs?|css|themes?|dark mode|a11y|accessibility)\b/i],
  "git-pr": ["teal", "Pull request", /\b(?:pull requests?|prs?)\b/i],
  "git-branch": ["slate", "Branch", /\b(?:rebase|branch(?:es)?|merge|cherry[ -]?pick|worktrees?)\b/i],
  database: [
    "blue",
    "Database",
    /\b(?:postgres(?:ql)?|databases?|sql|mysql|query|queries|migrations?|sqlite|schemas?|redis|db)\b/i,
  ],
  shield: ["teal", "Security", /\b(?:shield|soc[ -]?2|security|compliance|audit logs?|vulnerabilit(?:y|ies))\b/i],
  chart: ["teal", "Metrics", /\b(?:charts?|perf|performance|metrics?|profiling|latency|benchmarks?|analytics)\b/i],
  plug: ["purple", "Integration", /\b(?:plug|plugins?|stripe|webhooks?|sockets?|payments?|integrations?)\b/i],
  doc: ["slate", "Documentation", /\b(?:docs?|documents?|documentation|postmortem|report|brief|readme|markdown|md)\b/i],
  terminal: ["slate", "Terminal", /\b(?:terminal|shell|bash|continuous integration|ci|cli|pipelines?)\b/i],
  cloud: ["blue", "Cloud", /\b(?:cloud|docker|k8s|kubernetes|aws|infra(?:structure)?|servers?|clusters?)\b/i],
  key: ["ochre", "Credentials", /\b(?:keys?|credentials?|secrets?|passwords?|encrypt(?:ion)?)\b/i],
  flame: ["ochre", "Incident", /\b(?:flame|fire|crash(?:es|ed)?|outages?|incidents?|panic|sev[ -]?1)\b/i],
  search: ["blue", "Search", /\b(?:search|research|investigat(?:e|ion)|triage)\b/i],
  gear: ["slate", "Settings", /\b(?:settings?|preferences?|gear|config(?:uration)?|automation)\b/i],
  layout: ["purple", "Layout", /\b(?:layout|grid|figma|dashboard|sidebar|drawer|interface|ui)\b/i],
  layers: ["blue", "Architecture", /\b(?:layers?|architecture|packages?|modules?|dependencies|monorepo)\b/i],
  sparkles: ["purple", "Polish", /\b(?:sparkles?|polish|animations?|motion|illustrations?|prompts?|models?)\b/i],
  mail: ["teal", "Mail", /\b(?:e?mail|inbox|newsletters?|notifications?)\b/i],
  flask: ["teal", "Tests", /\b(?:flask|tests?|testing|specs?|playwright|flake|flaky|jest|vitest|e2e)\b/i],
  wrench: ["slate", "Maintenance", /\b(?:refactor(?:ing)?|cleanup|clean up|wrench|repair|maintenance)\b/i],
  bug: ["ochre", "Bug", /\b(?:bugs?|regressions?|debug(?:ging)?|defects?)\b/i],
} satisfies Record<string, [SubjectTone, string, RegExp]>;

export type SubjectIconId = keyof typeof library;
interface Subject {
  id: SubjectIconId;
  tone: SubjectTone;
  label: string;
}
export interface SubjectMatch extends Subject {
  score: number;
  tier: 1 | 2;
}
export function isSubjectIconId(id: unknown): id is SubjectIconId {
  return typeof id === "string" && Object.hasOwn(library, id);
}
export function builtinIcon(id: SubjectIconId): Extract<SessionIcon, { kind: "builtin" }> {
  const [tone, label] = library[id];
  return { kind: "builtin", id, tone, label };
}
export const SUBJECTS: readonly Subject[] = Object.keys(library).filter(isSubjectIconId).map(builtinIcon);

export function classifySessionSubject(s: SessionSummary, lens: Tier | null): SubjectMatch | null {
  const tier = Math.min(lens ?? 3, s.maxTier);
  if (tier < 1) return null;
  // Repeated hints about the workspace should never outweigh the task itself.
  if (tier >= 2) {
    const task = bestSubject(2, [
      [s.title, 8],
      [s.progress?.user, 6],
      [s.lastUser, 5],
    ]);
    if (task) return task;
  }
  const tools = [...s.recentTools.map((t) => t.tool), s.currentTool?.tool].join(" ");
  return bestSubject(1, [
    [s.repo, 4],
    [s.branch, 5],
    [tools, 4],
  ]);
}

function bestSubject(tier: 1 | 2, fields: [string | undefined, number][]): SubjectMatch | null {
  const sources = fields.map(([value, weight]) => ({
    text: (value ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " "),
    weight,
  }));
  let best: SubjectMatch | null = null;
  for (const { id, tone, label } of SUBJECTS) {
    let score = 0;
    for (const { text, weight } of sources) {
      if (!text) continue;
      if (library[id][2].test(text)) score += weight;
      else if (id === "bug" && /\bfix(?:ed|es|ing)?\b/i.test(text)) score++;
      else if (id === "wrench" && /\bupdat(?:e|es|ed|ing)\b/i.test(text)) score++;
    }
    if (score >= 4 && (!best || score > best.score)) best = { id, tone, label, score, tier };
  }
  return best;
}

export function subjectPrompt(s: SessionSummary, lens: Tier | null): string | null {
  if (Math.min(lens ?? 3, s.maxTier) < 2) return null;
  for (const source of [s.title, s.progress?.user, s.lastUser]) {
    const text = source?.replace(/\s+/g, " ").trim().slice(0, 320);
    if (!text || /^(?:new session|untitled|continue|ok|yes|thanks|please continue)[.! ]*$/i.test(text)) continue;
    if (text.replace(/[^\p{L}\p{N}]/gu, "").length >= 5) return text;
  }
  return null;
}

export function subjectFingerprint(s: SessionSummary, lens: Tier | null): string | null {
  const prompt = subjectPrompt(s, lens);
  if (!prompt) return null;
  // FNV-1a keeps the prompt itself out of the persistent recipe cache.
  let hash = 0xcbf29ce484222325n;
  for (const char of prompt.normalize("NFKC").toLowerCase()) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0)!)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

// A question, instruction or prediction is not a report. Keep the evidence in one
// clause so "the build failed, but tests now pass" is read in order.
const uncertain =
  /\b(?:no|nothing|not|never|without|if|whether|unless|once|when|until|before|yesterday|previously|could|would|should|might|may|will|can|must|to be|please|(?:0|zero)(?: (?:tests?|checks?))? failed|ensure|verify|waiting to|ready to|plan to|isn['’]t|wasn['’]t|hasn['’]t|haven['’]t|didn['’]t)\b/i;
const runFailed =
  /^(?:the )?(?:\d+ )?(?:[a-z0-9._-]+ )?(?:build|tests?|suite|ci|lint|typecheck|checks?|deploy(?:ment)?|release|migration|run|command|job|pipeline) (?:(?:has|have|still) )?(?:failed|is failing|are failing|exited with (?:code |status )?[1-9]\d*)\b/i;
const unableToFinish =
  /^(?:i|we) (?:couldn['’]t|could not|was unable to|were unable to|failed to) (?:finish|complete|build|deploy|merge|push)\b/i;
const otherFailure = /\b(?:unrelated|on `?main)\b/i;
const passing =
  /\b(?:(?:tests?|checks?|build|suite|ci|everything|all) (?:(?:is|are|has|have|now) )*(?:pass(?:ed|es|ing)?|green|succeeded|recovered)|now (?:pass(?:es)?|green))\b/i;
const resolved =
  /^(?:(?:i|we) )?(?:fixed|resolved)(?: (?:it|this|the (?:issue|failure|problem|build)))?$|^(?:(?:it|this) )?(?:(?:is|are|has been|now) )*(?:passed|passing|succeeded|fixed|resolved|recovered)$/i;
const mergedPr = /^(?:the )?(?:pr|pull request)\b(?:\s*#?\d+)?\s+(?:(?:was|is|has been) )?merged\b/i;
const mergedChange =
  /^(?:(?:i|we) (?:have )?)?(?:successfully )?merged\s+(?:(?:the )?(?:pr|pull request)(?=$|\s*#?\d+\b|\s+(?:into|to)\b)|(?:(?:branch )?\S+\s+)?(?:into|to)\s+`?(?:main|master|develop|release)\b)/i;
const mergedBranch =
  /^(?:the )?(?:branch|changes?|patch|it) (?:was|were|has been|have been) (?:successfully )?merged (?:into|to) `?(?:main|master|develop|release)\b/i;
const closedPr = /\b(?:closed|declined|withdrawn|abandoned|no longer open)\b/i;
const openPr =
  /\b(?:pr|pull request)\b(?:\s*#?\d+)?\s*(?:(?:is|remains|still|now|was|has been)\s+)*(?:open(?:ed)?|awaiting review|pending review|ready for review|waiting for review)\b|\b(?:opened|created|submitted)\s+(?:(?:a|the)\s+)?(?:pr|pull request)(?=$|\s*#?\d+\b|\s+(?:for|to|awaiting|pending|ready)\b)/i;

export function deriveSessionOutcome(s: SessionSummary, lens: Tier | null): ConfirmedOutcome | null {
  if (s.state !== "done" && s.state !== "idle") return null;
  const tier = Math.min(lens ?? 3, s.maxTier);
  if (tier < 1) return null;
  let failed = s.recentTools.at(-1)?.ok === false || s.flags.some((f) => f.kind === "error_streak");
  if (tier < 2) return failed ? "failed" : null;

  let merged = false;
  let pr = false;
  for (const part of s.lastAssistant?.split(/[!;,\n]+|\.(?=\s|$)|\b(?:but|then|and|however)\b/i) ?? []) {
    const clause = part.trim();
    const closed = closedPr.test(clause);
    if (closed) pr = false;
    if (clause.includes("?")) continue;
    // "Could not" confirms inability here, but "could" alone remains speculative.
    const unable = clause.match(unableToFinish);
    if (uncertain.test(unable ? clause.slice(unable[0].length) : clause)) continue;
    if ((unable || runFailed.test(clause)) && !otherFailure.test(clause)) failed = true;
    else if (
      mergedPr.test(clause) ||
      mergedChange.test(clause) ||
      mergedBranch.test(clause) ||
      (pr && /^merged it$/i.test(clause))
    ) {
      merged = true;
      failed = false;
    } else if (passing.test(clause) || resolved.test(clause)) failed = false;
    if (!closed && !/\bcheck\b/i.test(clause) && openPr.test(clause)) pr = true;
  }
  return failed ? "failed" : merged ? "merged" : pr ? "open_pr" : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const within = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 16;
const pathChars = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/;
const arity = new Map(Object.entries({ M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7 }));

// Check the absolute positions, including repeated and relative commands.
// Checking number tokens alone would admit "M15 8 l4 0".
function validPath(d: string): boolean {
  if (d.length > 240 || !pathChars.test(d) || !/^\s*[Mm]/.test(d)) return false;
  if (/[a-z]\s*,|,\s*(?:,|[a-z]|$)/i.test(d) || /(^|[^\d])\.(?!\d)/.test(d)) return false;
  const tokens = d.match(/[a-z]|-?(?:\d+\.?\d*|\.\d+)|-/gi);
  if (!tokens) return false;
  let x = 0,
    y = 0,
    startX = 0,
    startY = 0;
  let command = "";
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (/[a-z]/i.test(token)) {
      command = token;
      i++;
      if (command === "Z" || command === "z") {
        x = startX;
        y = startY;
        command = "";
        continue;
      }
    }
    const op = command.toUpperCase();
    const n = arity.get(op);
    if (!n || i + n > tokens.length) return false;
    const args = tokens.slice(i, i + n).map(Number);
    i += n;
    const dx = op === command ? 0 : x;
    const dy = op === command ? 0 : y;
    if (op === "H") x = dx + args[0]!;
    else if (op === "V") y = dy + args[0]!;
    else {
      if (op === "A") {
        if (!within(args[0]) || !within(args[1]) || !Number.isFinite(args[2])) return false;
        // SVG consumes one character per arc flag, even without spaces.
        if (!/^[01]$/.test(tokens[i - 4]!) || !/^[01]$/.test(tokens[i - 3]!)) return false;
      } else {
        for (let j = 0; j < n - 2; j += 2) {
          if (!within(dx + args[j]!) || !within(dy + args[j + 1]!)) return false;
        }
      }
      x = dx + args[n - 2]!;
      y = dy + args[n - 1]!;
      if (op === "M") {
        startX = x;
        startY = y;
        command = command === "M" ? "L" : "l";
      }
    }
    if (!within(x) || !within(y)) return false;
  }
  return true;
}

function parsePrimitive(raw: unknown): ForgePrimitive | null {
  if (!isRecord(raw)) return null;
  const { kind, fill } = raw;
  if (fill !== undefined && typeof fill !== "boolean") return null;
  const paint = fill === undefined ? {} : { fill };
  const only = (...keys: string[]) => Object.keys(raw).every((k) => k === "kind" || k === "fill" || keys.includes(k));
  switch (kind) {
    case "path": {
      const { d } = raw;
      return only("d") && typeof d === "string" && validPath(d) ? { kind, d, ...paint } : null;
    }
    case "circle": {
      const { cx, cy, r } = raw;
      if (!only("cx", "cy", "r") || !within(cx) || !within(cy) || !within(r) || !r) return null;
      if (cx - r < 0 || cy - r < 0 || cx + r > 16 || cy + r > 16) return null;
      return { kind, cx, cy, r, ...paint };
    }
    case "rect": {
      const { x, y, width, height, rx } = raw;
      if (!only("x", "y", "width", "height", "rx") || !within(x) || !within(y) || !within(width) || !within(height))
        return null;
      if (!width || !height || x + width > 16 || y + height > 16 || (rx !== undefined && !within(rx))) return null;
      return { kind, x, y, width, height, ...(rx === undefined ? {} : { rx }), ...paint };
    }
    case "line": {
      const { x1, y1, x2, y2 } = raw;
      if (!only("x1", "y1", "x2", "y2") || !within(x1) || !within(y1) || !within(x2) || !within(y2)) return null;
      return { kind, x1, y1, x2, y2, ...paint };
    }
    default:
      return null;
  }
}

export function parseForgedIconRecipe(raw: unknown): ForgedIconRecipe | null {
  if (!isRecord(raw) || !Object.keys(raw).every((k) => ["id", "label", "tone", "shapes"].includes(k))) return null;
  const { id, label, tone } = raw;
  if (typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(id)) return null;
  if (typeof label !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} .()&+/-]{0,63}$/u.test(label)) return null;
  if (tone !== "slate" && tone !== "blue" && tone !== "purple" && tone !== "teal" && tone !== "ochre") return null;
  if (!Array.isArray(raw.shapes) || !raw.shapes.length || raw.shapes.length > 5) return null;
  const shapes: ForgePrimitive[] = [];
  for (const item of raw.shapes) {
    const shape = parsePrimitive(item);
    if (!shape) return null;
    shapes.push(shape);
  }
  return { id, label, tone, shapes };
}
