// SPDX-License-Identifier: Apache-2.0
// Pure three-grade permission risk classifier for the control strip: positively cleared
// routine actions keep the fast path, destructive commands surface an explicit consequence
// and move primary visual emphasis to Deny, and unclassified shell/tool calls use equal
// button faces so a calm frame never implies safety for an unknown command.
import type { Attention } from "@shared/api";
import { isPlanReview, isQuestion, isShellTool } from "./format";

export type PermissionRisk =
  | { readonly kind: "routine" }
  | { readonly kind: "unclassified" }
  | { readonly kind: "destructive"; readonly consequence: string };

const ROUTINE_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "list",
  "find",
  "websearch",
  "webfetch",
  "todowrite",
  "todoread",
  "notebookread",
  "edit",
  "write",
  "multiedit",
  "patch",
  "apply_patch",
  "applypatch",
  "notebookedit",
]);

const SENSITIVE_PATH = /(?:^|[\s/"'])(?:\.env(?:\.|$)|~\/\.ssh\/|\/etc\/|id_rsa|id_ed25519)/i;

const DESTRUCTIVE_SHELL: readonly [pattern: RegExp, consequence: string][] = [
  [/(?:^|[\s;&|(])rm\s+(?:-[a-zA-Z]*[rf]|--force|--recursive)/i, "Deletes files"],
  [/(?:^|[\s;&|(])(?:shred|rmdir)\b/i, "Deletes files"],
  [/(?:^|[\s;&|(])git\s+clean\b[^;&|]*-[a-zA-Z]*[fdx]/i, "Deletes files"],
  [/(?:^|[\s;&|(])git\s+push\b[^;&|]*(?:--force(?:-with-lease)?|-f\b)/i, "Rewrites git history"],
  [/(?:^|[\s;&|(])git\s+reset\s+--hard\b/i, "Rewrites git history"],
  [/(?:^|[\s;&|(])git\s+(?:checkout\s+--\b|branch\s+-D\b)/i, "Discards git changes"],
  [/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, "Destroys database data"],
  [/(?:^|[\s;&|(])(?:mkfs(?:\.\w+)?|dd\s+if=|sudo|killall|pkill|shutdown|reboot)\b/i, "Alters system state"],
  [/(?:^|[\s;&|(])chmod\s+-R\s+777\b/i, "Alters system permissions"],
  [/\|\s*(?:ba|z|da)?sh\b/i, "Runs remote script"],
  [/(?:^|[\s;&|(])(?:npm|pnpm|yarn)\s+publish\b/i, "Publishes package"],
  [/(?:^|[\s;&|(])terraform\s+(?:destroy|apply)\b/i, "Modifies infrastructure"],
  [/(?:^|[\s;&|(])kubectl\s+delete\b/i, "Deletes cluster resources"],
  [/--force\b/i, "Forces operation"],
];

const ROUTINE_SHELL_SEGMENT =
  /^\s*(?:(?:git\s+(?:status|diff|log|show|branch(?:\s+-[alrv]*)?|rev-parse|describe))|(?:ls|pwd|cat|head|tail|wc|rg|grep|ag|fd|find|which|echo|printf|uname|date|env|printenv|stat|file|tree)|(?:(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|lint|typecheck|check|build|format)(?::[\w-]+)?))|(?:npx\s+(?:vitest|tsc|biome|eslint|prettier))|(?:vitest|jest|pytest|tsc|biome|eslint|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)))(?:\s|$)/i;

function isRoutineShell(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  // Reject subshells, output redirects, or command substitution as unclassified.
  if (/[>`]|\$\(/.test(trimmed)) return false;
  const parts = trimmed.split(/\s*(?:&&|\|\||;|\|)\s*/);
  return parts.length > 0 && parts.every((part) => ROUTINE_SHELL_SEGMENT.test(part));
}

/** Classify an open permission prompt into routine, unclassified, or destructive. */
export function classifyPermission(a: Pick<Attention, "kind" | "tool" | "message">, command?: string): PermissionRisk {
  if (isPlanReview(a) || isQuestion(a)) return { kind: "routine" };
  const tool = a.tool?.trim() ?? "";
  if (!tool) return { kind: "unclassified" };

  if (isShellTool(tool)) {
    const raw = (command ?? a.message ?? "").trim();
    if (!raw) return { kind: "unclassified" };
    for (const [pattern, consequence] of DESTRUCTIVE_SHELL) {
      if (pattern.test(raw)) return { kind: "destructive", consequence };
    }
    if (isRoutineShell(raw)) return { kind: "routine" };
    return { kind: "unclassified" };
  }

  const lower = tool.toLowerCase();
  if (ROUTINE_TOOLS.has(lower)) {
    const detail = `${command ?? ""} ${a.message ?? ""}`;
    if ((lower === "write" || lower === "edit" || lower === "multiedit") && SENSITIVE_PATH.test(detail)) {
      return { kind: "destructive", consequence: "Modifies sensitive file" };
    }
    return { kind: "routine" };
  }

  return { kind: "unclassified" };
}
