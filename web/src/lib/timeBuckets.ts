// SPDX-License-Identifier: Apache-2.0
import type { SessionKey, SessionSummary } from "@shared/api";
import { type Loud, louder, loudOf, type RollUp, type TreeNode } from "./tree";

export type TimeBucketId = "today" | "yesterday" | "week" | "fortnight" | "month" | "older";
export const TIME_SHELF = 20;
export type TimeRank = 0 | 1 | 2;
export interface TimeSlot {
  node: TreeNode;
  bucket: TimeBucketId;
}
export interface TimeGroup {
  id: TimeBucketId;
  label: string;
  roots: TreeNode[];
  count: number;
  loud: Loud;
}

const buckets: readonly [TimeBucketId, string, number][] = [
  ["today", "Today", 0],
  ["yesterday", "Yesterday", 1],
  ["week", "Last 7 days", 6],
  ["fortnight", "Last 2 weeks", 13],
  ["month", "Last 30 days", 29],
  ["older", "Older", Infinity],
];

function calendar(today: number) {
  const d = new Date(today);
  return buckets.map(([id, , days]) => ({
    id,
    start: days === Infinity ? -Infinity : new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).getTime(),
  }));
}

function indexAt(ms: number, dates: ReturnType<typeof calendar>): number {
  if (Number.isNaN(new Date(ms).getTime())) return dates.length - 1;
  return dates.findIndex(({ start }) => ms >= start);
}

export function bucketAt(ms: number, today: number): TimeBucketId {
  const dates = calendar(today);
  return dates[indexAt(ms, dates)]!.id;
}

type Drawn = (s: SessionSummary) => boolean;

function timestamp(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function family(node: TreeNode, drawn: Drawn) {
  let rank: TimeRank = node.s.state === "needs_you" ? 0 : node.s.state === "working" ? 1 : 2;
  let activity = timestamp(node.s.lastAt);
  if (activity === -Infinity) activity = timestamp(node.s.startedAt);
  for (const child of node.kids) {
    if (!drawn(child.s)) continue;
    const below = family(child, drawn);
    if (below.rank < rank) rank = below.rank;
    activity = Math.max(activity, below.activity);
  }
  return { rank, activity };
}

export function timeRank(n: TreeNode, drawn: Drawn): TimeRank {
  return family(n, drawn).rank;
}

export function timeSlots(
  roots: readonly TreeNode[],
  o: { today: number; drawn: Drawn; frozen?: { key: SessionKey; rank: TimeRank } | null },
): TimeSlot[] {
  const dates = calendar(o.today);
  const rows = roots.map((node) => {
    const live = family(node, o.drawn);
    const index = live.rank < 2 ? 0 : indexAt(live.activity, dates);
    // Freezing the rank must never strand a newly active session in an old bucket.
    const rank = o.frozen?.key === node.s.key ? o.frozen.rank : live.rank;
    const sortAt = rank < 2 ? timestamp(node.s.startedAt) : live.activity;
    return { node, index, rank, sortAt };
  });
  rows.sort(
    (a, b) => a.index - b.index || a.rank - b.rank || b.sortAt - a.sortAt || a.node.s.key.localeCompare(b.node.s.key),
  );
  return rows.map(({ node, index }) => ({ node, bucket: dates[index]!.id }));
}

// A held row can show fresh activity while it still belongs to its previous heading.
export function timeGroups(
  rows: readonly { node: TreeNode; group: string }[],
  roll: RollUp,
  unread: (s: SessionSummary) => boolean,
  starting: number,
): TimeGroup[] {
  const groups: TimeGroup[] = buckets.map(([id, label]) => ({
    id,
    label,
    roots: [],
    count: id === "today" ? starting : 0,
    loud: id === "today" && starting ? "working" : "none",
  }));
  for (const { node, group } of rows) {
    const g = groups.find(({ id }) => id === group);
    if (!g) continue;
    g.roots.push(node);
    g.count++;
    g.loud = louder(g.loud, louder(loudOf(node.s, unread), roll.get(node.s.key)?.loud ?? "none"));
  }
  return groups.filter((g) => g.count > 0);
}
