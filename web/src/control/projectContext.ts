// SPDX-License-Identifier: Apache-2.0
// Owned by: control-web. Pure formatter for a project session's first message:
// the trimmed prompt plus optional plain-text excerpts from related sessions.
import type { SessionKey } from "@shared/api";

export type ProjectExcerpt = {
  key: SessionKey;
  title: string;
  text: string;
};

const EXCERPTS_HEADER = "Related session excerpts";

export function firstMessage(prompt: string, excerpts: readonly ProjectExcerpt[]): string {
  const body = prompt.trim();
  const blocks = excerpts.flatMap((excerpt) => {
    const title = excerpt.title.trim();
    const text = excerpt.text.trim();
    if (!text) return [];
    return [title ? `${title}\n${text}` : text];
  });
  if (blocks.length === 0) return body;
  const section = `${EXCERPTS_HEADER}\n${blocks.join("\n\n")}`;
  return body ? `${body}\n\n${section}` : section;
}
