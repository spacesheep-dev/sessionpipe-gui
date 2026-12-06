// SPDX-License-Identifier: Apache-2.0
// Owned by: web. Browser-safe shell-quoting and `sessionpipe trigger add` command builder
// matching `packages/core/src/triggers/line.ts` (RFC 0004 §2).
import type { StartPermission, TriggerSource, TriggerTarget, TriggerWhen } from "@shared/api";

const BARE_TOKEN_RE = /^[A-Za-z0-9_./:@=+-]+$/;

export function shellQuote(val: string): string {
  if (val.length > 0 && BARE_TOKEN_RE.test(val) && !val.startsWith("-") && !val.startsWith("=")) return val;
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function flagArg(flag: string, val: string): string {
  const q = shellQuote(val);
  return val.startsWith("-") ? `${flag}=${q}` : `${flag} ${q}`;
}

export interface TriggerDraft {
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
}

export function buildTriggerAddLine(draft: TriggerDraft): string {
  const parts: string[] = ["sessionpipe trigger add", shellQuote(draft.name || "my-rule")];
  if (draft.source.kind === "notice") {
    parts.push(flagArg("--on", draft.source.receiver || "localhost:4311"));
    parts.push(flagArg("--topic", draft.source.topic || "local/ci"));
    if (draft.source.event?.trim()) parts.push(flagArg("--event", draft.source.event.trim()));
  } else {
    parts.push(flagArg("--every", draft.source.every || "mon 09:00"));
  }
  for (const s of draft.when?.state ?? []) if (s.trim()) parts.push(flagArg("--when", `state=${s.trim()}`));
  for (const f of draft.when?.for ?? []) if (f.trim()) parts.push(flagArg("--when", `for=${f.trim()}`));
  for (const b of draft.when?.by ?? []) if (b.trim()) parts.push(flagArg("--when", `by=${b.trim()}`));
  if (draft.subject?.trim()) parts.push(flagArg("--subject", draft.subject.trim()));
  if (draft.target.kind === "start") parts.push(flagArg("--start", draft.target.harness || "claude-code"));
  else parts.push(flagArg("--continue", draft.target.session));
  parts.push(flagArg("--folder", draft.folder || "~/work/project"));
  if (draft.level) parts.push(flagArg("--level", draft.level));
  const cleanTools = draft.tools.map((t) => t.trim()).filter(Boolean);
  if (cleanTools.length) parts.push(flagArg("--tools", cleanTools.join(",")));
  if (draft.capPerDay > 0) parts.push(flagArg("--cap", `${draft.capPerDay}/day`));
  parts.push(flagArg("--words", draft.words || "Inspect {subject} and summarize the fix."));
  return parts.join(" ");
}

export function buildLocalNoticeCurl(
  origin: string,
  payload: { topic: string; subject: string; event?: string; state?: string; for?: string; by?: string },
): string {
  const body: Record<string, string> = {
    topic: payload.topic || "local/ci",
    subject: payload.subject || "build-1",
  };
  if (payload.event?.trim()) body.event = payload.event.trim();
  if (payload.state?.trim()) body.state = payload.state.trim();
  if (payload.for?.trim()) body.for = payload.for.trim();
  if (payload.by?.trim()) body.by = payload.by.trim();
  return [
    `curl -fsS -X POST ${shellQuote(`${origin.replace(/\/$/, "")}/api/notices`)}`,
    `  -H "Authorization: Bearer $SESSIONPIPE_SINK_TOKEN"`,
    `  -H "Content-Type: application/json"`,
    `  -d ${shellQuote(JSON.stringify(body))}`,
  ].join(" \\\n");
}
