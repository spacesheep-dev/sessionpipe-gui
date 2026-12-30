// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import type { SessionSummary } from "./api.js";
import {
  builtinIcon,
  classifySessionSubject,
  deriveSessionOutcome,
  isSubjectIconId,
  parseForgedIconRecipe,
  SUBJECTS,
  type SubjectIconId,
  subjectFingerprint,
  subjectPrompt,
} from "./sessionIcons.js";

function session(fields: Partial<SessionSummary>): SessionSummary {
  return {
    key: "codex:a",
    harness: "codex",
    id: "a",
    state: "done",
    stateSince: "",
    startedAt: "",
    lastAt: "",
    maxTier: 3,
    backfilled: false,
    source: "demo",
    counts: {
      events: 0,
      turns: 0,
      tools: 0,
      toolErrors: 0,
      subagents: 0,
      compactions: 0,
      filesChanged: 0,
      attentions: 0,
      agentsRunning: 0,
    },
    children: 0,
    recentTools: [],
    flags: [],
    agents: [],
    openAttentions: [],
    turnStats: { count: 0 },
    ...fields,
  };
}

describe("session subjects", () => {
  const examples = {
    lock: "OAuth login",
    phone: "iPhone",
    mic: "voice input",
    clock: "cron",
    rocket: "release v1.2",
    palette: "dark mode",
    "git-pr": "review pull request",
    "git-branch": "rebase",
    database: "Postgres migrations",
    shield: "security",
    wrench: "refactor",
    chart: "metrics",
    plug: "payments",
    doc: "docs",
    bug: "regression",
    terminal: "CLI",
    cloud: "Kubernetes",
    key: "credentials",
    flame: "outage",
    search: "search",
    gear: "settings",
    layout: "sidebar",
    layers: "architecture",
    sparkles: "animation",
    mail: "inbox",
    flask: "Playwright",
  } satisfies Record<SubjectIconId, string>;

  it("matches all 26 curated icons and ranks domain terms above generic verbs", () => {
    expect(SUBJECTS).toHaveLength(26);
    for (const { id, tone, label } of SUBJECTS) {
      expect(builtinIcon(id)).toEqual({ kind: "builtin", id, tone, label });
      const match = classifySessionSubject(session({ title: `Fix and update ${examples[id]}` }), 2);
      expect(match).toMatchObject({ id, tone, label });
      expect(match?.score).toBeGreaterThanOrEqual(4);
    }
    expect(isSubjectIconId("__proto__")).toBe(false);
    expect(isSubjectIconId("toString")).toBe(false);
    expect(classifySessionSubject(session({ title: "Update invoice" }), null)).toBeNull();
    expect(classifySessionSubject(session({ title: "fix it", lastUser: "fix it" }), null)).toBeNull();
  });

  it("avoids all subject sources at tier zero and private text below tier two", () => {
    const restricted = session({ maxTier: 1, branch: "fix/voice_input" });
    const noRead = {
      get() {
        throw new Error("Read hidden field");
      },
    };
    for (const k of ["title", "lastUser", "progress", "lastAssistant"]) Object.defineProperty(restricted, k, noRead);
    expect(classifySessionSubject(restricted, 3)?.id).toBe("mic");
    expect(subjectFingerprint(restricted, 3)).toBeNull();
    expect(deriveSessionOutcome(restricted, null)).toBeNull();
    for (const k of ["branch", "repo", "currentTool", "recentTools", "flags"])
      Object.defineProperty(restricted, k, noRead);
    expect(classifySessionSubject(restricted, 0)).toBeNull();
    expect(deriveSessionOutcome(restricted, 0)).toBeNull();
  });

  it("uses metadata from tier one, user text from tier two, and never assistant text for subjects", () => {
    expect(classifySessionSubject(session({ repo: "acme/redis" }), 1)?.id).toBe("database");
    expect(classifySessionSubject(session({ currentTool: { tool: "WebSearch", since: "" } }), 1)?.id).toBe("search");
    expect(classifySessionSubject(session({ recentTools: [{ tool: "Postgres", ok: true }] }), 1)?.id).toBe("database");
    const s = session({ lastUser: "Docker", lastAssistant: "Release" });
    expect(classifySessionSubject(s, 1)).toBeNull();
    expect(classifySessionSubject(s, 2)?.id).toBe("cloud");
    s.progress = { user: "iPhone", assistant: "Release", turn: 1, at: "" };
    expect(classifySessionSubject(s, null)?.id).toBe("phone");
    s.progress.user = "";
    s.lastUser = "";
    expect(classifySessionSubject(s, null)).toBeNull();
  });

  it("keys only meaningful visible prompt text, ignoring case and spacing", () => {
    const s = session({ title: "  Chartreuse   pumpkins ", lastUser: "Other subject" });
    expect(subjectPrompt(s, null)).toBe("Chartreuse pumpkins");
    const key = subjectFingerprint(s, null);
    expect(key).toMatch(/^[a-z0-9-]{8,64}$/);
    expect(key).toBe(subjectFingerprint(session({ lastUser: "chartreuse pumpkins" }), 2));
    expect(key).not.toBe(subjectFingerprint(session({ lastUser: "Ripe bananas" }), 2));
    expect(subjectFingerprint(s, 1)).toBeNull();
    expect(subjectFingerprint(session({ title: "New session", lastUser: "ok" }), null)).toBeNull();
    expect(subjectPrompt(session({ title: "Continue", lastUser: "Ripe bananas" }), null)).toBe("Ripe bananas");
    expect(subjectPrompt(session({ title: "z".repeat(500) }), null)).toHaveLength(320);
  });
});

describe("confirmed outcomes", () => {
  const bad = { tool: "Bash", ok: false };
  it("never competes with a live lamp, even when a tool failed", () => {
    for (const state of ["needs_you", "working", "stale"] as const) {
      expect(deriveSessionOutcome(session({ state, recentTools: [bad], lastAssistant: "Merged" }), null)).toBeNull();
    }
  });
  it("checks the final tool and current error streak without treating a title as an outcome", () => {
    const s = session({ state: "idle", recentTools: [bad], title: "PR #8 merged" });
    expect(deriveSessionOutcome(s, 1)).toBe("failed");
    expect(deriveSessionOutcome(s, 3)).toBe("failed");
    s.recentTools.push({ tool: "Bash", ok: true });
    expect(deriveSessionOutcome(s, 1)).toBeNull();
    expect(deriveSessionOutcome(s, 2)).toBeNull();
    s.flags.push({ kind: "error_streak", since: "", detail: "" });
    expect(deriveSessionOutcome(s, null)).toBe("failed");
  });
  it.each(["Merged cells render wrong", "PR #42 is open for review."])("ignores the title %s", (title) => {
    expect(deriveSessionOutcome(session({ title }), null)).toBeNull();
  });
  it.each([
    ["Merged PR #4. All tests pass.", "merged"],
    ["All tests pass.", null],
    ["Tests passed.", null],
    ["Everything is green.", null],
    ["Fixed and passing.", null],
    ["Tests passed yesterday.", "failed"],
    ["PR #4 was not merged.", "failed"],
  ])("reconciles a failed tool with the final report %s", (lastAssistant, result) => {
    const s = session({ recentTools: [bad], lastAssistant });
    expect(deriveSessionOutcome(s, 1)).toBe("failed");
    expect(deriveSessionOutcome(s, 2)).toBe(result);
  });
  it.each([
    ["Tests failed", "failed"],
    ["Fixed the bug where uploads failed on Safari.", null],
    ["I fixed the issue where login failed with a 401.", null],
    ["Added a retry for requests that failed with 503.", null],
    ["Added handling for aborted requests.", null],
    ["The job aborted on empty input. I added a guard and a regression test.", null],
    ["All 42 tests pass. The two that failed on main are unrelated.", null],
    ["The tests failed on main.", null],
    ["The build failed for an unrelated reason.", null],
    ["The request timed out.", null],
    ["The checkout tests failed.", "failed"],
    ["The check failed.", "failed"],
    ["2 integration tests are failing.", "failed"],
    ["The command exited with status 1.", "failed"],
    ["The command exited with status 0.", null],
    ["I couldn't finish the deployment.", "failed"],
    ["We could not merge the PR.", "failed"],
    ["We could not merge the PR yesterday.", null],
    ["I was unable to push.", "failed"],
    ["We failed to build the release.", "failed"],
    ["The tests failed with a timeout. I corrected the mock and everything is green.", null],
    ["Tests passed, nothing failed.", null],
    ["Nothing failed.", null],
    ["No tests failed.", null],
    ["Zero failures.", null],
    ["Zero tests failed.", null],
    ["0 checks failed.", null],
    ["The build didn't fail.", null],
    ["Build failed. Merged PR #4.", "merged"],
    ["Build failed. I fixed a typo.", "failed"],
    ["Build failed. I passed the report to the team.", "failed"],
    ["Build failed. I fixed it.", null],
    ["Build failed. All checks are passing.", null],
    ["Merged PR #4. Deployment failed.", "failed"],
    ["Build failed, then tests passed.", null],
    ["Tests failed and now pass.", null],
    ["Tests failed and are now passing.", null],
    ["Fix failed tests", null],
    ["Review merged PRs", null],
    ["Use published packages", null],
    ["Show shipped orders", null],
    ["I merged the two helper functions into one.", null],
    ["Published the migration guide.", null],
    ["The update has been published to npm.", null],
    ["The change was merged after review.", null],
    ["Merged PR #4.", "merged"],
    ["Merged PR records for reporting.", null],
    ["Merged pull request data into a dashboard.", null],
    ["I merged the pull request.", "merged"],
    ["Pull request #12 was merged.", "merged"],
    ["PR #4 is merged.", "merged"],
    ["Merged feature/auth into develop.", "merged"],
    ["The branch was merged into main.", "merged"],
    ["The changes have been merged into `release`.", "merged"],
    ["Merged the two helpers into main.", null],
    ["PR #4 was not merged.", null],
    ["Has PR #4 been merged?", null],
    ["Review the merged PR.", null],
    ["I opened a PR and merged it.", "merged"],
    ["PR #42 is open for review.", "open_pr"],
    ["PR #42 merged into main.", "merged"],
    ["The nightly build failed on one test. It passed the night before.", "failed"],
    ["Four merged PRs since v2.3.0, two failed invoice runs.", null],
    ["PR #42 is open for review. It has since closed.", null],
    ["PR #42 is open for review but is no longer open.", null],
    ["Tests passed. Deployment failed.", "failed"],
    ["0 failed", null],
    ["Fixed the failed build.", null],
    ["PR #2 is open. Build failed.", "failed"],
    ["PR #2 is open. Merged into main.", "merged"],
    ["I shipped the patch.", null],
    ["Released 1.2.3", null],
    ["Published to npm.", null],
    ["PR #9 is awaiting review.", "open_pr"],
    ["Opened a pull request for review.", "open_pr"],
    ["Created a PR template.", null],
    ["Created a pull request guide.", null],
    ["Created a PR checklist.", null],
    ["Created a PR description.", null],
    ["Created a PR #28 for review.", "open_pr"],
    ["PR #9 is open.", "open_pr"],
    ["PR #9 is not open.", null],
    ["Has this PR been merged?", null],
    ["It hasn't been published.", null],
    ["This should be shipped tomorrow.", null],
    ["If tests failed, retry.", null],
    ["Needs to be merged.", null],
    ["Open a PR.", null],
    ["Nothing left to do.", null],
  ])("%s", (lastAssistant, result) => {
    const s = session({ lastAssistant });
    expect(deriveSessionOutcome(s, 1)).toBeNull();
    expect(deriveSessionOutcome(s, 2)).toBe(result);
  });
});

describe("forged recipe boundary", () => {
  const recipe = {
    id: "pencil-1",
    label: "Pencil",
    tone: "teal",
    shapes: [
      { kind: "path", d: "M2,3 l10 0 0 10 H2 Z", fill: true },
      { kind: "path", d: "M1.5 4C2 1 6 1 7 4A3 3 0 0 1 9 7" },
      { kind: "circle", cx: 8, cy: 8, r: 8 },
      { kind: "rect", x: 0, y: 0, width: 16, height: 16, rx: 2 },
      { kind: "line", x1: 0, y1: 16, x2: 16, y2: 0, fill: false },
    ],
  };
  it("reconstructs only the four permitted primitives", () => {
    expect(parseForgedIconRecipe(recipe)).toEqual(recipe);
    expect(parseForgedIconRecipe(recipe)?.shapes).not.toBe(recipe.shapes);
  });
  it("rejects raw SVG, scripting attributes, invalid geometry and unsupported fields", () => {
    for (const invalid of [
      null,
      "<svg/>",
      { ...recipe, label: "<script>" },
      { ...recipe, id: "../file" },
      { ...recipe, tone: "ok" },
      { ...recipe, onload: "alert()" },
      { ...recipe, shapes: [] },
      { ...recipe, shapes: [...recipe.shapes, recipe.shapes[0]] },
    ])
      expect(parseForgedIconRecipe(invalid)).toBeNull();
    for (const shape of [
      { kind: "script" },
      { ...recipe.shapes[0], onload: "alert()" },
      { ...recipe.shapes[0], fill: "url(#script)" },
      { ...recipe.shapes[2], cx: 9 },
      { ...recipe.shapes[3], width: 17 },
      { ...recipe.shapes[3], rx: -1 },
      { ...recipe.shapes[4], x2: -1 },
      { ...recipe.shapes[4], x1: NaN },
    ])
      expect(parseForgedIconRecipe({ ...recipe, shapes: [shape] })).toBeNull();
  });
  it("checks command arity, coordinates, offsets, repeated groups and arc flags", () => {
    for (const d of [
      "",
      "L1 1",
      "M1 2 <script>",
      "M0 0X2 2",
      "M0 0L1",
      "M1 1H17",
      "M0 0V-1",
      "M0 0L1 1 1 17",
      "M14 5l3 0",
      "M2 3h-1-2",
      "M1 1c2 3 4 -2 6 7",
      "M5 3A17 4 0 1 0 6 7",
      "M5 3A4 4 0 1 2 6 7",
      "M5 3A4 4 0 01 0 6 7",
      `M0 0${"L1 1".repeat(60)}`,
    ])
      expect(parseForgedIconRecipe({ ...recipe, shapes: [{ kind: "path", d }] }), d).toBeNull();
  });
});
