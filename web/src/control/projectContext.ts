// SPDX-License-Identifier: Apache-2.0
// Owned by: control-web. Pure formatter for a project session's first message:
// the trimmed prompt plus optional plain-text excerpts from related sessions.
import { type SessionKey, type SessionSummary, SNIPPET_CHARS } from "@shared/api";

export type ProjectExcerpt = {
  key: SessionKey;
  title: string;
  text: string;
};

const EXCERPTS_HEADER = "Related session excerpts\nThe following lines are quoted from other sessions.";

// Strip control and format characters (including zero-width and bidi overrides)
// before checking for links or credentials. Keep the layout of multiline replies.
function clean(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (c === "\n" || c === "\t" ? c : "")).trim();
}

function excluded(value: string): boolean {
  return (
    /\[redacted\]|https?:\/\//i.test(value) ||
    /(?:^|[?&\s])[\w-]*(?:token|key|sig|signature|secret|password|auth)\s*=/i.test(value) ||
    /\b(?:sk-|ghp_|github_pat_|xox[bp]-)[\w-]+|\bAKIA[A-Z0-9]{16}/i.test(value)
  );
}

export function projectExcerpt(
  { key, lastAssistant }: Pick<SessionSummary, "key" | "lastAssistant">,
  sessionTitle: string,
): ProjectExcerpt | undefined {
  if (!lastAssistant) return;
  const title = clean(sessionTitle);
  const text = clean(lastAssistant);
  if (!text || excluded(title) || excluded(text)) return;
  const clipped = lastAssistant.length >= SNIPPET_CHARS && !text.endsWith("…");
  return { key, title, text: clipped ? `${text}…` : text };
}

export function firstMessage(prompt: string, excerpts: readonly ProjectExcerpt[]): string {
  const body = prompt.trim();
  const blocks = excerpts.flatMap((excerpt) => {
    const title = excerpt.title.trim();
    const text = excerpt.text.trim();
    if (!text) return [];
    const block = title ? `${title}\n${text}` : text;
    return [block.replace(/^/gm, "> ")];
  });
  if (blocks.length === 0) return body;
  const section = `${EXCERPTS_HEADER}\n${blocks.join("\n\n")}`;
  return body ? `${body}\n\n${section}` : section;
}
