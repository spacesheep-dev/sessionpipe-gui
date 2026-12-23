// SPDX-License-Identifier: Apache-2.0
import type { ProjectGroup } from "./projects";

export const SHELF_SIZE = 4;

/** An explicit navigation can reach an older row without unrolling the entire project. */
export function shelfRows<T extends { s: { key: string } }>(
  rows: readonly T[],
  more: boolean,
  key?: string,
  limit = SHELF_SIZE,
): readonly T[] {
  if (more || rows.length <= limit) return rows;
  const visible = rows.slice(0, limit);
  const selected = key && rows.find((r) => r.s.key === key);
  if (selected && !visible.includes(selected)) visible[limit - 1] = selected;
  return visible;
}

/** Keep short titles and identical prompts intact. Only strip whole shared words. */
export function childTitles(titles: string[]): string[] {
  const buckets = new Map<string, string[]>();
  for (const title of titles) {
    const k = title.slice(0, 20);
    const bucket = buckets.get(k) ?? [];
    bucket.push(title);
    buckets.set(k, bucket);
  }
  const cuts = new Map<string, number>();
  for (const [key, group] of buckets) {
    if (new Set(group).size < 2) continue;
    const first = group[0]!;
    let n = first.length;
    for (const title of group) {
      let end = 0;
      while (end < n && first[end] === title[end]) end++;
      n = end;
    }
    const cut = first.slice(0, n).lastIndexOf(" ") + 1;
    if (cut >= 20 && group.every((t) => t.slice(cut).trim())) cuts.set(key, cut);
  }
  return titles.map((t) => t.slice(cuts.get(t.slice(0, 20)) ?? 0));
}

export function shelves(groups: ProjectGroup[], stars: readonly string[], suggested?: string) {
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const priority = stars.flatMap((k) => byKey.get(k) ?? []);
  if (!priority.length && groups.length) {
    const latest = groups.reduce((a, b) => (a.latest.lastAt > b.latest.lastAt ? a : b));
    priority.push(byKey.get(suggested ?? "") ?? latest);
  }
  return { priority, others: groups.filter((g) => !priority.includes(g)) };
}
