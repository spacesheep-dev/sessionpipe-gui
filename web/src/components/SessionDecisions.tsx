// SPDX-License-Identifier: Apache-2.0
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type AnswerOut, answersOut } from "../control/answers";
import type { OpenAttention } from "../data/hooks";
import { openAttentions, useStore } from "../data/hooks";
import { ATTENTION_LABEL, attentionMessage, sessionTitle } from "../lib/format";
import type { Hidden } from "../lib/hidden";
import { attentionKey, isHidden, useHidden } from "../lib/hidden";
import { type ProjectGroup, projectOf } from "../lib/projects";
import { childTitles } from "../lib/sessionList";
import type { Lens } from "../lib/settings";
import { useLens } from "../lib/settings";
import { openSession } from "../lib/split";
import type { Tree } from "../lib/tree";
import { ChevronIcon } from "./Icons";

const EMPTY_OUTGOING: Readonly<Record<string, AnswerOut>> = {};

export function decisionRows(
  all: readonly OpenAttention[],
  hidden: Readonly<Hidden>,
  outgoing: Readonly<Record<string, AnswerOut>>,
  lens: Lens,
) {
  const seen = new Set<string>();
  const rows = all.filter(({ session: s, attention: a }) => {
    const key = attentionKey(s.key, a.attentionId);
    if (
      seen.has(key) ||
      Object.hasOwn(outgoing, a.attentionId) ||
      isHidden(hidden, s.key, s.stateSince, true) ||
      isHidden(hidden, key, a.at)
    )
      return false;
    seen.add(key);
    return true;
  });
  return rows.map((r) => ({
    ...r,
    question: (lens !== 0 && attentionMessage(r.attention)?.trim()) || ATTENTION_LABEL[r.attention.kind],
  }));
}

export const SessionDecisions = memo(function SessionDecisions({
  tree,
  groups,
  openRow = openSession,
}: {
  tree: Tree;
  groups: ProjectGroup[];
  openRow?: typeof openSession;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const store = useStore();
  const readSessions = useCallback(() => store.get().sessions, [store]);
  const readControl = useCallback(() => store.get().control, [store]);
  const readTitles = useCallback(() => (expanded ? store.get().arrangement.titles : undefined), [store, expanded]);
  const sessions = useSyncExternalStore(store.subscribe, readSessions, readSessions);
  const control = useSyncExternalStore(store.subscribe, readControl, readControl);
  const titles = useSyncExternalStore(store.subscribe, readTitles, readTitles);
  useEffect(() => store.loadControl(), [store]);
  const all = useMemo(() => openAttentions(sessions), [sessions]);
  const outgoing = useMemo(
    () =>
      all.length
        ? answersOut(
            control,
            all.map((r) => r.attention),
          )
        : EMPTY_OUTGOING,
    [control, all],
  );
  const hidden = useHidden();
  const lens = useLens();
  const rows = useMemo(() => decisionRows(all, hidden, outgoing, lens), [all, hidden, outgoing, lens]);
  if (!rows.length) return null;
  return (
    <>
      <button
        ref={toggle}
        type="button"
        className="stree-decisions"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span aria-hidden="true" className="stree-needs-dot" />
        {rows.length} {rows.length === 1 ? "decision" : "decisions"}
        <span className="stree-group-chev" data-folded={expanded ? undefined : ""} aria-hidden="true">
          <ChevronIcon size={12} />
        </span>
      </button>
      {expanded && (
        <div className="stree-questions">
          {rows.map(({ session: s, attention: a, question }) => {
            let node = tree.nodes.get(s.key);
            let title = sessionTitle(s);
            if (node?.parent && !titles?.[s.key]) {
              const kids = tree.nodes.get(node.parent)?.kids ?? [];
              title =
                childTitles(kids.map((k) => (titles?.[k.s.key] ? "" : sessionTitle(k.s))))[kids.indexOf(node)] || title;
            }
            while (node?.parent) node = tree.nodes.get(node.parent);
            const project = groups.find((g) => g.roots.some((n) => n === node))?.label ?? projectOf(node?.s ?? s).label;

            return (
              <button
                type="button"
                className="stree-decision"
                key={attentionKey(s.key, a.attentionId)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setExpanded(false);
                    toggle.current?.focus();
                  }
                }}
                onClick={() => {
                  setExpanded(false);
                  openRow(s.key, "primary");
                }}
              >
                <span>{question}</span>
                <small>
                  {project} · {title}
                </small>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
});
