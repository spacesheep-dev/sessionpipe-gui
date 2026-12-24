// SPDX-License-Identifier: Apache-2.0
import "../native/test-env";
import type { SessionSummary } from "@shared/api";
import { expect, it, vi } from "vitest";
import { bucketAt, timeGroups, timeRank, timeSlots } from "./timeBuckets";
import { rollUp, type TreeNode } from "./tree";

const day = (ago: number, h = 0, m = 0) => new Date(2026, 5, 15 - ago, h, m).getTime();
const iso = (ago: number, h = 0) => new Date(day(ago, h)).toISOString();
const today = day(0);
const options = { today, drawn: () => true };

function row(key: string, fields: Partial<SessionSummary> = {}, kids: TreeNode[] = []): TreeNode {
  const s: SessionSummary = {
    key,
    id: key,
    harness: "codex",
    state: "done",
    stateSince: iso(40),
    startedAt: iso(40),
    lastAt: iso(40),
    maxTier: 1,
    backfilled: false,
    source: "http",
    counts: {
      events: 1,
      turns: 0,
      tools: 0,
      toolErrors: 0,
      subagents: 0,
      compactions: 0,
      filesChanged: 0,
      attentions: 0,
      agentsRunning: 0,
    },
    openAttentions: [],
    children: 0,
    agents: [],
    recentTools: [],
    flags: [],
    turnStats: { count: 0 },
    ...fields,
  };
  return { s, kids, level: 0, placed: false };
}

it("splits local dates at midnight and includes today in every trailing window", () => {
  expect(bucketAt(day(1, 23, 59), today)).toBe("yesterday");
  expect(bucketAt(today, today)).toBe("today");
  expect([0, 1, 2, 6, 7, 13, 14, 29, 30, -1, NaN, Infinity].map((n) => bucketAt(day(n), today))).toEqual([
    "today",
    "yesterday",
    "week",
    "week",
    "fortnight",
    "fortnight",
    "month",
    "month",
    "older",
    "today",
    "older",
    "older",
  ]);
  expect(bucketAt(Infinity, today)).toBe("older");
  expect(bucketAt(Number.MAX_VALUE, today)).toBe("older");
});

it("uses local midnights on both New York clock changes", () => {
  vi.stubEnv("TZ", "America/New_York");
  try {
    for (const [month, date, hours] of [
      [2, 8, 23],
      [10, 1, 25],
    ] as const) {
      const start = new Date(2026, month, date).getTime();
      const next = new Date(2026, month, date + 1).getTime();
      expect(next - start).toBe(hours * 3600000);
      expect(bucketAt(start - 1, next)).toBe("week");
      expect(bucketAt(start, next)).toBe("yesterday");
      expect(bucketAt(next - 1, next)).toBe("yesterday");
      expect(bucketAt(next, next)).toBe("today");
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("uses the newest drawn descendant, with a start fallback and no promotion for stale or idle", () => {
  const child = row("child", { state: "idle", lastAt: iso(0) });
  const root = row("root", { state: "stale", lastAt: "bad", startedAt: iso(7) }, [row("middle", {}, [child])]);
  expect(timeSlots([root], options)).toEqual([{ node: root, bucket: "today" }]);
  expect(timeSlots([root], { today, drawn: (s) => s.key !== "middle" })[0]?.bucket).toBe("fortnight");
  root.s.startedAt = "bad";
  expect(timeSlots([root], { today, drawn: () => false })[0]?.bucket).toBe("older");
  child.s.lastAt = iso(15);
  expect(timeSlots([root], options)[0]?.bucket).toBe("month");
  child.s.state = "working";
  expect(timeRank(root, options.drawn)).toBe(1);
  expect(timeSlots([root], options)[0]?.bucket).toBe("today");
  child.s.state = "needs_you";
  expect(timeRank(root, options.drawn)).toBe(0);
});

it("orders by rank, then stable start for live work and recent activity for quiet ties", () => {
  const a = row("a", { state: "working", startedAt: iso(2) });
  const b = row("b", { state: "working", startedAt: iso(1) });
  const roots = [
    a,
    row("z", { lastAt: iso(0) }),
    row("x", { lastAt: iso(0, 1) }),
    row("y", { lastAt: iso(0) }),
    b,
    row("prompt", { state: "needs_you" }),
  ];
  for (const stream of [a, b, a]) {
    stream.s.lastAt = iso(0, 2);
    expect(timeSlots(roots, options).map((r) => r.node.s.key)).toEqual(["prompt", "b", "a", "x", "y", "z"]);
  }
});

it("freezes the open rank without freezing its bucket", () => {
  const a = row("a");
  const b = row("b", { state: "working" });
  const frozen = { key: "a", rank: timeRank(a, options.drawn) };
  expect(timeSlots([a, b], { ...options, frozen })[1]?.bucket).toBe("older");
  a.s.state = "needs_you";
  expect(timeSlots([a, b], { ...options, frozen })).toEqual([
    { node: b, bucket: "today" },
    { node: a, bucket: "today" },
  ]);
  expect(timeSlots([a, b], options)[0]?.node).toBe(a);
});

it("orders held buckets and includes pending starts and descendant lamps", () => {
  const node = row("root", {}, [row("child", { state: "needs_you" })]);
  const unread = () => false;
  const groups = timeGroups([{ node, group: "month" }], rollUp([node], { unread }), unread, 1);
  expect(groups).toMatchObject([
    { id: "today", count: 1, loud: "working" },
    { id: "month", count: 1, loud: "needs_you" },
  ]);
});
