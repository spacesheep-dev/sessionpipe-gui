// SPDX-License-Identifier: Apache-2.0
// Pure project grouping (lib/projects.ts): repo / cwd / Other derivation, collision
// disambiguation, calm ordering (needs_you -> live -> finished -> newest -> alphabetical),
// rolled-up loudness across subtrees, frozen open-row stability, and latest session pick.
import "../native/test-env";
import type { SessionSummary } from "@shared/api";
import { describe, expect, it } from "vitest";
import { groupByProject, projectOf, projectStart } from "./projects";
import { arrangeTree, rollUp } from "./tree";

let seq = 0;
const make = (key: string, o: Partial<SessionSummary> = {}): SessionSummary =>
  ({
    key,
    harness: key.split(":")[0],
    id: key.split(":")[1],
    machine: "studio-mac",
    state: "idle",
    stateSince: "2026-11-24T12:00:00.000Z",
    startedAt: new Date(Date.UTC(2026, 10, 24, 12, 0, seq++)).toISOString(),
    lastAt: new Date(Date.UTC(2026, 10, 24, 12, 5, seq)).toISOString(),
    openAttentions: [],
    counts: { turns: 1 },
    ...o,
  }) as unknown as SessionSummary;

describe("projectOf", () => {
  it("normalizes HTTPS, SSH, and owner/repo git URLs with owner subtitle", () => {
    expect(projectOf({ repo: "https://github.com/acme/web.git" })).toEqual({
      key: "repo:acme/web",
      label: "web",
      subtitle: "acme",
      rawRepo: "https://github.com/acme/web.git",
    });
    expect(projectOf({ repo: "git@github.com:Acme/Web.git/" })).toEqual({
      key: "repo:acme/web",
      label: "Web",
      subtitle: "Acme",
      rawRepo: "git@github.com:Acme/Web.git/",
    });
    expect(projectOf({ repo: "solo-repo" })).toEqual({
      key: "repo:solo-repo",
      label: "solo-repo",
      rawRepo: "solo-repo",
    });
  });

  it("falls back to cwd basename with tildified parent, and Other when neither is present", () => {
    expect(projectOf({ cwd: "/Users/misha/Projects/api/" })).toEqual({
      key: "cwd:/Users/misha/Projects/api",
      label: "api",
      subtitle: "~/Projects",
      parentSeg: "Projects",
    });
    expect(projectOf({ cwd: "~/work/cli" })).toEqual({
      key: "cwd:~/work/cli",
      label: "cli",
      subtitle: "~/work",
      parentSeg: "work",
    });
    expect(projectOf({})).toEqual({ key: "other", label: "Not in a project" });
  });
});

describe("groupByProject", () => {
  it("disambiguates colliding repo names and colliding cwd basenames", () => {
    const a = make("claude-code:a", { repo: "https://github.com/alpha/app.git" });
    const b = make("claude-code:b", { repo: "https://github.com/beta/app.git" });
    const c = make("codex:c", { cwd: "~/work/tools" });
    const d = make("codex:d", { cwd: "~/personal/tools" });
    const e = make("codex:e", { cwd: "~/unique" });
    const tree = arrangeTree({ all: [a, b, c, d, e], arrangement: { placed: {}, pinned: [] } });
    const roll = rollUp(tree.roots, { unread: () => false });
    const groups = groupByProject(tree.roots, roll);
    const byKey = new Map(groups.map((g) => [g.key, g.label]));
    expect(byKey.get("repo:alpha/app")).toBe("alpha/app");
    expect(byKey.get("repo:beta/app")).toBe("beta/app");
    expect(byKey.get("cwd:~/work/tools")).toBe("tools (work)");
    expect(byKey.get("cwd:~/personal/tools")).toBe("tools (personal)");
    expect(byKey.get("cwd:~/unique")).toBe("unique");
  });

  it("groups a Windows folder spelled in another case as one project, keeping POSIX case", () => {
    const a = make("codex:a", { cwd: "C:\\Users\\Me\\Proj" });
    const b = make("codex:b", { cwd: "c:\\users\\me\\proj\\" });
    const c = make("claude-code:c", { cwd: "~\\Code\\acme" });
    const d = make("claude-code:d", { cwd: "~\\code\\acme" });
    const e = make("gemini:e", { cwd: "/srv/App" });
    const f = make("gemini:f", { cwd: "/srv/app" });
    const tree = arrangeTree({ all: [a, b, c, d, e, f], arrangement: { placed: {}, pinned: [] } });
    const roll = rollUp(tree.roots, { unread: () => false });
    const groups = groupByProject(tree.roots, roll);
    const win = groups.find((g) => g.key === "cwd:c:/users/me/proj");
    const home = groups.find((g) => g.key === "cwd:~/code/acme");
    expect(win?.count).toBe(2);
    expect(home?.count).toBe(2);
    // The label keeps a session's own spelling: the first of the group's roots as given.
    const first = (keyOf: string) => tree.roots.find((n) => projectOf(n.s).key === keyOf)!;
    expect(win?.label).toBe(projectOf(first("cwd:c:/users/me/proj").s).label);
    expect(home?.label).toBe(projectOf(first("cwd:~/code/acme").s).label);
    expect(
      groups
        .filter((g) => g.key.startsWith("cwd:/srv/"))
        .map((g) => g.key)
        .sort(),
    ).toEqual(["cwd:/srv/App", "cwd:/srv/app"]);
    expect(projectOf({ cwd: "C:\\Users\\Me\\Proj" })).toEqual({
      key: "cwd:c:/users/me/proj",
      label: "Proj",
      subtitle: "C:/Users/Me",
      parentSeg: "Me",
    });
  });

  it("orders needs_you first, then live, then finished; then newest startedAt and alphabetical", () => {
    const doneOld = make("claude-code:done", {
      repo: "org/done-proj",
      state: "done",
      startedAt: "2026-11-24T10:00:00.000Z",
    });
    const liveOld = make("claude-code:live-old", {
      repo: "org/zeta",
      state: "working",
      startedAt: "2026-11-24T11:00:00.000Z",
    });
    const liveNew = make("claude-code:live-new", {
      repo: "org/alpha",
      state: "idle",
      startedAt: "2026-11-24T12:00:00.000Z",
    });
    const needs = make("claude-code:needs", {
      repo: "org/urgent",
      state: "needs_you",
      startedAt: "2026-11-24T09:00:00.000Z",
    });
    const tree = arrangeTree({
      all: [doneOld, liveOld, liveNew, needs],
      arrangement: { placed: {}, pinned: [] },
    });
    const roll = rollUp(tree.roots, { unread: () => false });
    const groups = groupByProject(tree.roots, roll);
    expect(groups.map((g) => g.label)).toEqual(["urgent", "alpha", "zeta", "done-proj"]);
    expect(groups.map((g) => g.block)).toEqual([0, 1, 1, 2]);
  });

  it("rolls up child loudness and unread state and tracks latest session for New session", () => {
    const parent = make("claude-code:p", {
      repo: "org/core",
      state: "idle",
      cwd: "~/code/core",
      startedAt: "2026-11-24T11:00:00.000Z",
      lastAt: "2026-11-24T11:10:00.000Z",
    });
    const child = make("codex:c", {
      delegatedBy: parent.key,
      state: "needs_you",
      startedAt: "2026-11-24T11:05:00.000Z",
    });
    const sibling = make("claude-code:s", {
      repo: "org/core",
      state: "done",
      cwd: "~/code/core",
      startedAt: "2026-11-24T12:00:00.000Z",
      lastAt: "2026-11-24T12:30:00.000Z",
    });
    const unreadOnly = make("claude-code:u", {
      repo: "org/docs",
      state: "done",
      startedAt: "2026-11-24T10:00:00.000Z",
    });
    const tree = arrangeTree({
      all: [parent, child, sibling, unreadOnly],
      arrangement: { placed: {}, pinned: [] },
    });
    const unread = (x: SessionSummary) => x.key === unreadOnly.key;
    const roll = rollUp(tree.roots, { unread });
    const groups = groupByProject(tree.roots, roll, { unread });
    const core = groups.find((g) => g.label === "core")!;
    const docs = groups.find((g) => g.label === "docs")!;
    expect(core.loud).toBe("needs_you");
    expect(core.count).toBe(2);
    expect(core.latest.key).toBe(sibling.key);
    expect(docs.loud).toBe("unread");
  });
});

it("starts in a paired native folder even when a newer root moved here", () => {
  const native = make("codex:n", { cwd: "~/atlas" });
  const moved = make("codex:m", { cwd: "~/billing" });
  const unavailable = make("codex:u", { cwd: "~/atlas", machine: "other" });
  const tree = arrangeTree({ all: [native, moved, unavailable], arrangement: { placed: {}, pinned: [] } });
  const [group] = groupByProject(tree.roots, new Map(), { overrides: { [moved.key]: "cwd:~/atlas" } });
  expect(group!.count).toBe(3);
  expect(projectStart(group!, (s) => s.machine === "studio-mac")).toBe(native);
  expect(projectStart(group!, () => false)).toBeUndefined();
});

it("reads each project's metadata once and stops checking start eligibility at the newest eligible root", () => {
  let reads = 0;
  const all = Array.from({ length: 148 }, (_, i) => {
    const s = make("codex:s" + i, { cwd: "~/atlas" });
    Object.defineProperty(s, "repo", {
      get() {
        reads++;
        return "studio/atlas";
      },
    });
    return s;
  });
  const tree = arrangeTree({ all, arrangement: { placed: {}, pinned: [] } });
  reads = 0;
  const [group] = groupByProject(tree.roots, new Map());
  expect(reads).toBe(all.length);
  let checks = 0;
  expect(
    projectStart(group!, () => {
      checks++;
      return true;
    }),
  ).toBe(all.at(-1));
  expect(checks).toBe(1);
});

describe("readable project names", () => {
  const home = "/Users/misha";
  const labels = (cwds: string[]) => {
    const all = cwds.map((cwd, i) => make(`codex:r${i}`, { cwd }));
    const tree = arrangeTree({ all, arrangement: { placed: {}, pinned: [] } });
    return groupByProject(tree.roots, new Map()).map((g) => [g.label, g.count] as const);
  };

  it("puts folders that only hold other projects in one Not in a project group", () => {
    for (const cwd of [
      "/",
      "~",
      home,
      `${home}/`,
      "/home/misha",
      "C:\\",
      "C:\\Users\\Me",
      `${home}/.claude`,
      "~/.codex",
      `${home}/Projects`,
      "~/projects",
      "~/Code",
      "~/src",
      "~/Developer",
      "~/Desktop",
      "~/Documents",
      "~/Downloads",
      "/tmp",
      "/private/tmp",
    ]) {
      expect(projectOf({ cwd }), cwd).toEqual({ key: "other", label: "Not in a project" });
    }
  });

  it("keeps a project that lives inside one of those folders", () => {
    expect(projectOf({ cwd: `${home}/Projects/galley` }).label).toBe("galley");
    expect(projectOf({ cwd: `${home}/.claude/skills/call-prep` }).label).toBe("call-prep");
    expect(projectOf({ cwd: "/tmp/np-scratch/bed" }).label).toBe("bed");
    expect(projectOf({ cwd: `${home}/Projects`, repo: "https://github.com/acme/projects" }).label).toBe("projects");
  });

  it("treats dated, hashed and numbered copies of a folder as one project", () => {
    const a = projectOf({ cwd: `${home}/scratch/2026-09-23/pl` });
    const b = projectOf({ cwd: `${home}/scratch/2026-10-08/pl/` });
    expect(a).toEqual(b);
    expect(a).toEqual({ key: `cwd:${home}/scratch/*/pl`, label: "pl", subtitle: "~/scratch", parentSeg: "scratch" });
    const bb = `${home}/.bb-machines/startrise.getbb.app/plugins/environment-git-worktree/host-data/worktrees`;
    expect(projectOf({ cwd: `${bb}/thr_9pnt6rxsps-1/sessionpipe` }).key).toBe(
      projectOf({ cwd: `${bb}/thr_zq5xgj4fa2-1/sessionpipe` }).key,
    );
    expect(projectOf({ cwd: `${home}/.codex/worktrees/a1b2c3d4/api` }).key).toBe(
      projectOf({ cwd: `${home}/.codex/worktrees/9f8e7d6c/api` }).key,
    );
    expect(projectOf({ cwd: "/tmp/41250/api" }).key).toBe(projectOf({ cwd: "/tmp/41251/api" }).key);
    // The folder's own name is never treated as a copy marker.
    expect(projectOf({ cwd: `${home}/notes/2026-09-23` }).label).toBe("2026-09-23");
  });

  it("reads a stored key back to the same project", () => {
    const info = projectOf({ cwd: `${home}/scratch/2026-09-23/pl` });
    expect(projectOf({ cwd: info.key.slice(4) })).toEqual(info);
  });

  it("shows the list from the reported screenshot as plain names", () => {
    expect(
      labels([
        `${home}/.claude`,
        `${home}/.claude`,
        "/",
        "~",
        `${home}/Projects`,
        `${home}/Projects`,
        `${home}/scratch/2026-09-23/pl`,
        `${home}/scratch/2026-09-23/pl`,
        `${home}/scratch/2026-10-08/pl`,
        `${home}/scratch/2026-10-13/pl`,
        `${home}/scratch/2026-09-24/realtime-voice-chat`,
        `${home}/scratch/2026-10-03/realtime-voice-chat`,
      ]).sort(),
    ).toEqual([
      ["Not in a project", 6],
      ["pl", 4],
      ["realtime-voice-chat", 2],
    ]);
  });

  it("names a clash by the folder first and its place after", () => {
    expect(
      labels([`${home}/a/src/app`, `${home}/b/src/app`])
        .map(([l]) => l)
        .sort(),
    ).toEqual(["app (~/a/src)", "app (~/b/src)"]);
  });

  it("offers no New session in the Not in a project group", () => {
    const all = [make("codex:x", { cwd: `${home}/Projects` })];
    const tree = arrangeTree({ all, arrangement: { placed: {}, pinned: [] } });
    const [group] = groupByProject(tree.roots, new Map());
    expect(group!.key).toBe("other");
    expect(projectStart(group!, () => true)).toBeUndefined();
  });
});
