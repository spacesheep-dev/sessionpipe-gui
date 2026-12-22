// SPDX-License-Identifier: Apache-2.0
// Owned by: web. Pure project grouping for the sidebar's Sessions section: derives each
// session's project from its git repo or working directory, disambiguates colliding short
// names cleanly, rolls up loudness so collapsed project groups carry the loudest status
// lamp, and orders groups calmly (needs you, live, finished, then recency and name).
import type { SessionSummary } from "@shared/api";
import {
  type FrozenRow,
  type Loud,
  louder,
  loudOf,
  type RollUp,
  type SidebarBlock,
  sidebarBlock,
  sidebarOrder,
  type TreeNode,
} from "./tree";

export interface ProjectInfo {
  /** Stable grouping key: "repo:<owner/name>", "cwd:<path>" (copy markers as "*", lowercased for a Windows path), or "other". */
  key: string;
  /** Short display label (repo basename, cwd basename, or "Not in a project"). */
  label: string;
  /** Secondary context (repo owner or tildified parent path) for tooltips and disambiguation. */
  subtitle?: string;
  /** Raw repo string when derived from `repo`. */
  rawRepo?: string;
  /** Immediate parent directory name when derived from `cwd`, used to disambiguate collisions. */
  parentSeg?: string;
}

export interface ProjectGroup {
  key: string;
  /** Disambiguated display label. */
  label: string;
  subtitle?: string;
  rawRepo?: string;
  /** Top-level session nodes in this project, in sidebar order. */
  roots: TreeNode[];
  /** Rolled-up loudness across all roots and drawn descendants in this project. */
  loud: Loud;
  /** Number of root sessions in this project. */
  count: number;
  /** Sidebar sort block (0 = needs you, 1 = live, 2 = finished). */
  block: SidebarBlock;
  /** Newest session in this project (for prefilling `+` New session). */
  latest: SessionSummary;
}

/** Shortens `/Users/<name>/…` and `/home/<name>/…` to `~/…` for quiet display. */
function tildifyPath(p: string): string {
  return p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

const NOT_IN_PROJECT: ProjectInfo = { key: "other", label: "Not in a project" };
const HOME_DIR = /^(?:\/(?:Users|home)\/[^/]+|\/root|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/i;
/** Folders that only hold other projects, after `HOME_DIR` becomes `~`. */
const HOLDER_DIR =
  /^(?:\/|~|[A-Za-z]:\/?|~\/(?:\.[^/]+|projects|code|src|dev|developer|repos|git|github|workspace|desktop|documents|downloads|sites)|(?:\/private)?\/tmp|\/var\/tmp)$/i;
/** Generated names (dates, numbers, hashes, UUIDs, bb thread ids) mark copies of one folder; `*` reads a stored key back. */
const COPY_MARKER =
  /^(?:\d{4}-\d{2}-\d{2}(?:[T_ -]?\d{2}[-:.]?\d{2}(?:[-:.]?\d{2})?Z?)?|\d+|[0-9a-f]{8,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|thr_[a-z0-9]+(?:-\d+)?|\*)$/i;

/** Derives a session's project: repo first, then cwd, then "Not in a project". */
export function projectOf(s: Pick<SessionSummary, "repo" | "cwd">): ProjectInfo {
  const rawRepo = s.repo?.trim();
  if (rawRepo) {
    // Strip URL scheme or SCP-style user@host:, trailing slashes, and trailing .git.
    const stripped = rawRepo
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^@/\s]+@[^:/\s]+:/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
    const parts = stripped.split("/").filter(Boolean);
    if (parts.length >= 2) {
      const repo = parts[parts.length - 1]!;
      const owner = parts[parts.length - 2]!;
      const norm = `${owner}/${repo}`;
      return {
        key: `repo:${norm.toLowerCase()}`,
        label: repo,
        subtitle: owner,
        rawRepo,
      };
    }
    if (parts.length === 1) {
      const repo = parts[0]!;
      return {
        key: `repo:${repo.toLowerCase()}`,
        label: repo,
        rawRepo,
      };
    }
  }

  const rawCwd = s.cwd?.trim();
  if (rawCwd) {
    const isWin = /^[A-Za-z]:[\\/]/.test(rawCwd);
    const trimmed = rawCwd.replace(/[\\/]+$/, "");
    const clean = trimmed || (isWin ? `${rawCwd.slice(0, 2)}\\` : rawCwd.startsWith("/") ? "/" : rawCwd);
    const slashed = clean.replace(/\\/g, "/");
    if (HOLDER_DIR.test(slashed.replace(HOME_DIR, "~"))) return NOT_IN_PROJECT;
    const segs = slashed.split("/");
    const keySegs = segs.map((seg, i) => (i < segs.length - 1 && COPY_MARKER.test(seg) ? "*" : seg));
    // Windows folders are case-insensitive: `C:\Users\Me\Proj` and `c:\users\me\proj`, or
    // core's `~\Code\acme` and `~\code\acme`, are one project. POSIX paths keep their case.
    const winPath = isWin || clean.includes("\\");
    const normKey = winPath ? keySegs.join("/").toLowerCase() : keySegs.join("/");
    const parentSegs = keySegs.slice(0, -1).filter((seg) => seg !== "*");
    const parentRaw = parentSegs.join("/") || (parentSegs.length ? "/" : "");
    const subtitle = parentRaw ? tildifyPath(parentRaw) : undefined;
    const parentSeg = subtitle && subtitle !== "/" && subtitle !== "~" ? parentSegs.at(-1) : undefined;
    return {
      key: `cwd:${normKey}`,
      label: segs.at(-1)!,
      ...(subtitle ? { subtitle } : {}),
      ...(parentSeg ? { parentSeg } : {}),
    };
  }

  return NOT_IN_PROJECT;
}

const neverUnread = () => false;

/** Groups top-level tree nodes by project, disambiguating colliding labels and sorting
 *  calmly: needs-you groups first, then live, then finished; newest root startedAt desc,
 *  then alphabetical label. */
export function groupByProject(
  roots: readonly TreeNode[],
  roll: RollUp,
  o: {
    overrides?: Readonly<Record<string, string>>;
    unread?: (s: SessionSummary) => boolean;
    frozen?: FrozenRow | null;
  } = {},
): ProjectGroup[] {
  if (roots.length === 0) return [];
  const unread = o.unread ?? neverUnread;
  const frozen = o.frozen ?? null;

  const byKey = new Map<string, { info: ProjectInfo; nodes: TreeNode[] }>();
  // Only display moves need a directory. In the common case derive each label once.
  const directory = o.overrides ? new Map<string, ProjectInfo>() : undefined;
  const native =
    directory &&
    roots.map(({ s }) => {
      const info = projectOf(s);
      directory.set(info.key, info);
      return info;
    });
  for (const [i, n] of roots.entries()) {
    const target = o.overrides?.[n.s.key];
    const info = target ? (directory?.get(target) ?? projectFromKey(target)) : (native?.[i] ?? projectOf(n.s));
    const existing = byKey.get(info.key);
    if (existing) existing.nodes.push(n);
    else byKey.set(info.key, { info, nodes: [n] });
  }

  // Count distinct project keys per lowercase label to detect collisions.
  const labelCounts = new Map<string, number>();
  for (const { info } of byKey.values()) {
    const low = info.label.toLowerCase();
    labelCounts.set(low, (labelCounts.get(low) ?? 0) + 1);
  }

  const placed = (info: ProjectInfo, where: string) =>
    info.key.startsWith("repo:") ? `${where}/${info.label}` : `${info.label} (${where})`;

  // First disambiguation pass: owner/repo or "basename (parentSeg)".
  const initialLabels = new Map<string, string>();
  for (const [key, { info }] of byKey) {
    const collides = (labelCounts.get(info.label.toLowerCase()) ?? 0) > 1;
    const where = info.parentSeg ?? info.subtitle;
    initialLabels.set(key, collides && where ? placed(info, where) : info.label);
  }

  // Second pass if two distinct cwd paths still collide (e.g. ~/a/src/app vs ~/b/src/app).
  const disambigCounts = new Map<string, number>();
  for (const label of initialLabels.values()) {
    const low = label.toLowerCase();
    disambigCounts.set(low, (disambigCounts.get(low) ?? 0) + 1);
  }

  const blockOf = (n: TreeNode): SidebarBlock =>
    frozen && n.s.key === frozen.key ? frozen.block : sidebarBlock(n, roll);

  const groups: (ProjectGroup & { newestAt: number })[] = [];
  for (const [key, { info, nodes }] of byKey) {
    let label = initialLabels.get(key)!;
    if ((disambigCounts.get(label.toLowerCase()) ?? 0) > 1 && info.subtitle) {
      label = placed(info, info.subtitle);
    }
    const ordered = sidebarOrder(nodes, roll, frozen);
    let block: SidebarBlock = 2;
    let loud: Loud = "none";
    let newestAt = 0;
    let latest = ordered[0]!.s;
    let latestTime = Date.parse(latest.lastAt || latest.startedAt) || 0;

    for (const n of ordered) {
      const b = blockOf(n);
      if (b < block) block = b;
      const own = loudOf(n.s, unread);
      const below = roll.get(n.s.key)?.loud ?? "none";
      loud = louder(loud, louder(own, below));
      const started = Date.parse(n.s.startedAt) || 0;
      if (started > newestAt) newestAt = started;
      const t = Date.parse(n.s.lastAt || n.s.startedAt) || 0;
      if (t > latestTime) {
        latestTime = t;
        latest = n.s;
      }
    }

    groups.push({
      key,
      label,
      ...(info.subtitle ? { subtitle: info.subtitle } : {}),
      ...(info.rawRepo ? { rawRepo: info.rawRepo } : {}),
      roots: ordered,
      loud,
      count: ordered.length,
      block,
      latest,
      newestAt,
    });
  }

  groups.sort((a, b) => {
    const bd = a.block - b.block;
    if (bd !== 0) return bd;
    const td = b.newestAt - a.newestAt;
    if (td !== 0) return td;
    const ld = a.label.localeCompare(b.label);
    if (ld !== 0) return ld;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  return groups.map(({ newestAt: _n, ...g }) => g);
}

/** An assigned family can outlive the last native session in a project. */
export function projectFromKey(key: string): ProjectInfo {
  return projectOf(
    key.startsWith("repo:") ? { repo: key.slice(5) } : key.startsWith("cwd:") ? { cwd: key.slice(4) } : {},
  );
}

export function projectStart(group: ProjectGroup, eligible: (s: SessionSummary) => boolean) {
  if (group.key === NOT_IN_PROJECT.key) return undefined;
  const canUse = (s: SessionSummary) => !!s.cwd && projectOf(s).key === group.key && eligible(s);
  if (canUse(group.latest)) return group.latest;
  let best: SessionSummary | undefined;
  for (const { s } of group.roots) {
    if (s !== group.latest && (!best || s.lastAt > best.lastAt) && canUse(s)) best = s;
  }
  return best;
}
