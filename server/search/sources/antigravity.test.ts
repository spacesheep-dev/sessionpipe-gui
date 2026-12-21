// SPDX-License-Identifier: Apache-2.0
// Owned by: search sources.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TITLE_RANK } from "../types.js";
import { antigravityAdapter, antigravityRequest, antigravityToolLine } from "./antigravity.js";
import { geminiAdapter } from "./gemini.js";
import { Collect, fixtureHome, readAll, testEnv } from "./testkit.js";

const G1 = "antigravity:d0000000-0000-4000-8000-000000000021";
const G2 = "antigravity:d0000000-0000-4000-8000-000000000022";
const GM = "gemini-cli:e0000000-0000-4000-8000-000000000031";
const GJ = "gemini-cli:e0000000-0000-4000-8000-000000000032";

let fx: ReturnType<typeof fixtureHome>;
beforeEach(() => {
  fx = fixtureHome();
});
afterEach(() => fx.done());

describe("antigravity", () => {
  it("discovers both layouts and never a .pb, a .resolved snapshot or a step's output", async () => {
    const files = await antigravityAdapter().discover(testEnv(fx.home, fx.state));
    const rel = files
      .map((f) => [path.relative(path.join(fx.home, ".gemini"), f.path).replace(/\\/g, "/"), f.kind, f.key])
      .sort();
    expect(rel).toEqual([
      [`antigravity-cli/brain/${G2.slice(12)}/.system_generated/logs/transcript.jsonl`, "append", G2],
      [`antigravity/brain/${G1.slice(12)}/.system_generated/messages/m1.json`, "whole", G1],
      [`antigravity/brain/${G1.slice(12)}/implementation_plan.md`, "whole", G1],
      [`antigravity/brain/${G1.slice(12)}/implementation_plan.md.metadata.json`, "whole", G1],
      [`antigravity/brain/${G1.slice(12)}/task.md`, "whole", G1],
      [`antigravity/brain/${G1.slice(12)}/task.md.metadata.json`, "whole", G1],
    ]);
  });

  it("artifacts layout: the artifacts and summaries, titled by task.md's heading", async () => {
    const sink = new Collect();
    await readAll(antigravityAdapter(), testEnv(fx.home, fx.state), sink);
    expect(sink.texts().join("\n")).not.toMatch(/never_indexed|PB_never_read/);
    expect(sink.texts(G1).sort()).toEqual([
      "# Plan: progress ring\n\nUse an SVG circle with stroke-dashoffset.",
      "# Ship the onboarding checklist\n\n- [x] Draft the copy\n- [ ] Wire the progress ring",
      "Checklist for onboarding",
      "Progress ring plan",
    ]);
    const f = sink.folded(G1);
    expect(f.title).toEqual({ text: "Ship the onboarding checklist", rank: TITLE_RANK.firstAsk });
    expect(f.firstAt).toBe(Date.parse("2026-10-05T12:00:00Z"));
    expect(f.lastAt).toBe(Date.parse("2026-10-05T12:30:00Z"));
    expect(f.resume).toBeUndefined();
  });

  it("transcript layout: the request inside USER_REQUEST, replies, tool lines; hidden steps and results skipped", async () => {
    const sink = new Collect();
    await readAll(antigravityAdapter(), testEnv(fx.home, fx.state), sink);
    expect(sink.docs.filter((d) => d.key === G2).map((d) => [d.field, d.text])).toEqual([
      ["prompt", "Add a retry budget to the uploader"],
      ["reply", "I'll cap retries at five with jitter."],
      ["tool", "view_file /Users/dev/acme/uploader/src/upload.ts"],
      ["tool", "run_command npm test"],
    ]);
    expect(sink.folded(G2)).toMatchObject({
      title: { text: "Add a retry budget to the uploader", rank: TITLE_RANK.firstAsk },
      cwd: "/Users/dev/acme/uploader",
    });
  });

  it("helpers", () => {
    expect(antigravityRequest("<USER_REQUEST>fix it</USER_REQUEST><META>x</META>")).toBe("fix it");
    expect(antigravityRequest("plain ask <META>m</META>")).toBe("plain ask");
    expect(antigravityToolLine("grep_search", { Query: "retry", SearchPath: "/a" })).toBe("grep_search /a");
  });

  it("folds Antigravity subagent brains into their parent session key without emitting a standalone row", async () => {
    const parentId = G2.slice(12);
    const childTranscriptId = "d0000000-0000-4000-8000-000000000098";
    const childMessagesId = "d0000000-0000-4000-8000-000000000099";
    const childTranscriptKey = `antigravity:${childTranscriptId}`;
    const childMessagesKey = `antigravity:${childMessagesId}`;

    // Subagent brain detected via transcript SYSTEM_MESSAGE sender=<parentId>
    const tDir = path.join(fx.home, ".gemini/antigravity-cli/brain", childTranscriptId, ".system_generated/logs");
    mkdirSync(tDir, { recursive: true });
    writeFileSync(
      path.join(tDir, "transcript.jsonl"),
      `${[
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-10-06T10:00:00Z",
          content: `[Message] timestamp=2026-10-06T10:00:00Z sender=${parentId} content=You are **Retry Auditor**. Check jitter math.`,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-06T10:00:05Z",
          content: "Verified jitter backoff bounds in upload.ts.",
          tool_calls: [{ name: "view_file", args: { AbsolutePath: "/Users/dev/acme/uploader/src/backoff.ts" } }],
        }),
      ].join("\n")}\n`,
    );

    // Subagent brain detected via .system_generated/messages/*.json sender=<parentId>
    const mDir = path.join(fx.home, ".gemini/antigravity/brain", childMessagesId, ".system_generated/messages");
    mkdirSync(mDir, { recursive: true });
    writeFileSync(
      path.join(mDir, "m1.json"),
      JSON.stringify({
        sender: parentId,
        timestamp: "2026-10-06T10:01:00Z",
        content: "Subagent message folded into parent search row.",
      }),
    );

    const sink = new Collect();
    await readAll(antigravityAdapter(), testEnv(fx.home, fx.state), sink);

    // Neither subagent emits a standalone session row or facts
    expect(sink.keys()).not.toContain(childTranscriptKey);
    expect(sink.keys()).not.toContain(childMessagesKey);
    expect(sink.got.map((f) => f.key)).not.toContain(childTranscriptKey);
    expect(sink.got.map((f) => f.key)).not.toContain(childMessagesKey);

    // Their docs are routed to the parent key with agent set to the child id
    expect(
      sink.docs.filter((d) => d.key === G2 && d.agent === childTranscriptId).map((d) => [d.field, d.text]),
    ).toEqual([
      ["reply", "Verified jitter backoff bounds in upload.ts."],
      ["tool", "view_file /Users/dev/acme/uploader/src/backoff.ts"],
    ]);
    expect(sink.docs.filter((d) => d.key === G2 && d.agent === childMessagesId).map((d) => [d.field, d.text])).toEqual([
      ["reply", "Subagent message folded into parent search row."],
    ]);
  });
});

describe("gemini cli", () => {
  it("older logs.json (prompts only) is read where a project has no chats", async () => {
    const dir = path.join(fx.home, ".gemini/tmp/old-proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, ".project_root"), "/Users/dev/old\n");
    writeFileSync(
      path.join(dir, "logs.json"),
      JSON.stringify([
        {
          sessionId: "s-old",
          messageId: 0,
          type: "user",
          message: "migrate the cron to systemd timers",
          timestamp: "2025-05-01T10:00:00Z",
        },
        { sessionId: "s-old", messageId: 1, type: "user", message: "/quit", timestamp: "2025-05-01T10:05:00Z" },
      ]),
    );
    const sink = new Collect();
    await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink);
    expect(sink.docs.filter((d) => d.key === "gemini-cli:s-old").map((d) => [d.offset, d.text])).toEqual([
      [0, "migrate the cron to systemd timers"],
      [1, "/quit"],
    ]);
    expect(sink.folded("gemini-cli:s-old")).toMatchObject({
      cwd: "/Users/dev/old",
      title: { text: "migrate the cron to systemd timers" },
    });
    // A project with chats/ never reads its logs.json (the chats hold the same prompts).
    writeFileSync(
      path.join(fx.home, ".gemini/tmp/acme-cli/logs.json"),
      JSON.stringify([{ sessionId: "dup", type: "user", message: "x" }]),
    );
    const again = new Collect();
    await readAll(geminiAdapter(), testEnv(fx.home, fx.state), again);
    expect(again.keys()).not.toContain("gemini-cli:dup");
  });

  it("reads the .jsonl and the older whole .json chats", async () => {
    const sink = new Collect();
    const r = await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink);
    expect(sink.texts().join("\n")).not.toMatch(/never_indexed/);
    expect(sink.docs.filter((d) => d.key === GM).map((d) => [d.field, d.text])).toEqual([
      ["prompt", "Why does the CLI print the banner twice?"],
      ["reply", "The banner renders in both the preAction hook and main()."],
      ["tool", "read_file /Users/dev/acme/cli/src/main.ts"],
    ]);
    expect(sink.docs.filter((d) => d.key === GJ).map((d) => [d.field, d.text, d.offset])).toEqual([
      ["prompt", "Rename the config flag --verbose to --debug", 0],
      ["reply", "Renamed in args.ts and the README.", 1],
      ["tool", "replace src/args.ts", 1],
    ]);
    expect(sink.folded(GM)).toMatchObject({ cwd: "/Users/dev/acme/cli", title: { rank: TITLE_RANK.firstAsk } });
    expect(sink.folded(GM).resume).toBeUndefined();
    const whole = [...r.entries()].find(([p]) => p.endsWith(".json"));
    expect(whole?.[1].offset).toBe(2);
  });

  it("a reply re-appended under the same id (tokens, tool calls scheduled, then done) is indexed once", async () => {
    // The shape Gemini CLI 0.70's ChatRecordingService writes: pushMessage appends the whole
    // record again on every update; its own loader keeps the last record per id.
    const dir = path.join(fx.home, ".gemini/tmp/rec/chats");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "session-2026-12-04T01-04-e0000000.jsonl");
    const at = "2026-12-04T01:04:12.194Z";
    const reply = { id: "m1", timestamp: at, type: "gemini", content: "Let me read the config.", thoughts: [] };
    const tokens = { ...reply, tokens: { input: 10, output: 5, total: 15 }, model: "gemini-3-pro" };
    const call = (status: string, extra = {}) => ({
      id: "c1",
      name: "read_file",
      args: { absolute_path: "/w/tsconfig.json" },
      status,
      timestamp: at,
      ...extra,
    });
    const lines = (...l: unknown[]) => l.map((x) => `${JSON.stringify(x)}\n`).join("");
    const head = lines(
      { sessionId: "e0000000-0000-4000-8000-000000000041", startTime: at, lastUpdated: at, kind: "main" },
      { id: "u1", timestamp: at, type: "user", content: [{ text: "Why does the build fail on Windows?" }] },
      { $set: { lastUpdated: at } },
      reply,
      tokens,
      { $set: { lastUpdated: at } },
      { ...tokens, toolCalls: [call("scheduled")] },
    );
    const tail = lines(
      { ...tokens, toolCalls: [call("success", { result: [{ text: "RESULT_never_indexed" }] })] },
      { ...tokens, toolCalls: [call("success"), { name: "list_directory", args: { dir_path: "/w" } }] },
      { ...tokens, toolCalls: [call("success"), { name: "list_directory", args: { dir_path: "/w" } }] },
      { id: "m2", timestamp: at, type: "gemini", content: "The path uses a backslash." },
      { $set: { lastUpdated: at } },
    );
    const want = [
      ["prompt", "Why does the build fail on Windows?"],
      ["reply", "Let me read the config."],
      ["tool", "read_file /w/tsconfig.json"],
      ["tool", "list_directory /w"],
      ["reply", "The path uses a backslash."],
    ];
    const key = "gemini-cli:e0000000-0000-4000-8000-000000000041";
    const of = (s: Collect) => s.docs.filter((d) => d.key === key).map((d) => [d.field, d.text]);

    // Read whole, and in small slices (the state carries the last id across reads).
    writeFileSync(file, head + tail);
    for (const opts of [{}, { maxBytes: 64 }]) {
      const sink = new Collect();
      await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink, new Map(), opts);
      expect(of(sink)).toEqual(want);
    }

    // Read as it grows: the later records arrive in the next pass.
    writeFileSync(file, head);
    const sink = new Collect();
    const cursors = await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink);
    writeFileSync(file, head + tail);
    await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink, cursors);
    expect(of(sink)).toEqual(want);
  });

  it("re-appends: an earlier message, text that comes later, calls without ids, the state left as given", async () => {
    const dir = path.join(fx.home, ".gemini/tmp/rec/chats");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "session-2026-12-04T02-00-e0000000.jsonl");
    const at = "2026-12-04T02:00:00Z";
    const ls = { name: "list_directory", args: { dir_path: "/w" } };
    const lines = (...l: unknown[]) => l.map((x) => `${JSON.stringify(x)}\n`).join("");
    const head = lines(
      { sessionId: "e0000000-0000-4000-8000-000000000042", startTime: at, lastUpdated: at, kind: "main" },
      { id: "m1", timestamp: at, type: "gemini", content: "", toolCalls: [ls, ls] },
      { id: "m1", timestamp: at, type: "gemini", content: "Two listings.", toolCalls: [ls, ls] },
      { id: "u2", timestamp: at, type: "user", content: "stop" },
      { id: "i1", timestamp: at, type: "info", content: "INFO_never_indexed" },
    );
    const tail = lines(
      { id: "m1", timestamp: at, type: "gemini", content: "Two listings.", toolCalls: [ls, ls, { id: "c9", ...ls }] },
      { id: "u2", timestamp: at, type: "user", content: "stop" },
    );
    const key = "gemini-cli:e0000000-0000-4000-8000-000000000042";
    const of = (s: Collect) => s.docs.filter((d) => d.key === key).map((d) => [d.field, d.text]);
    writeFileSync(file, head);
    const sink = new Collect();
    const cursors = await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink);
    const before = JSON.stringify([...cursors.values()].map((c) => c.state));
    writeFileSync(file, head + tail);
    await readAll(geminiAdapter(), testEnv(fx.home, fx.state), sink, cursors);
    expect(JSON.stringify([...cursors.values()].map((c) => c.state))).toBe(before);
    expect(of(sink)).toEqual([
      ["tool", "list_directory /w"],
      ["tool", "list_directory /w"],
      ["reply", "Two listings."],
      ["prompt", "stop"],
      ["tool", "list_directory /w"],
    ]);
  });

  it("GEMINI_CLI_HOME is the home that holds .gemini, as Gemini CLI reads it", async () => {
    // Gemini CLI writes to $GEMINI_CLI_HOME/.gemini/tmp; nothing lives at $GEMINI_CLI_HOME/tmp.
    const job = path.join(fx.home, "..", "job");
    cpSync(path.join(fx.home, ".gemini/tmp"), path.join(job, ".gemini/tmp"), { recursive: true });
    cpSync(path.join(fx.home, ".gemini/tmp/acme-cli"), path.join(job, "tmp/stray"), { recursive: true });
    const env = testEnv(path.join(fx.home, "..", "empty-home"), fx.state, { GEMINI_CLI_HOME: job });
    const files = await geminiAdapter().discover(env);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((f) => f.path.startsWith(path.join(job, ".gemini", "tmp") + path.sep))).toBe(true);
    expect(geminiAdapter().roots(env)).toEqual([path.join(job, ".gemini", "tmp")]);
    const sink = new Collect();
    await readAll(geminiAdapter(), env, sink);
    expect(sink.keys()).toContain(GM);
  });

  it("GEMINI_CLI_HOME does not move Antigravity's lookup (whether Antigravity reads it is unverified)", async () => {
    const job = path.join(fx.home, "..", "job");
    cpSync(path.join(fx.home, ".gemini/antigravity"), path.join(job, "antigravity"), { recursive: true });
    const env = testEnv(path.join(fx.home, "..", "empty-home"), fx.state, { GEMINI_CLI_HOME: job });
    expect(antigravityAdapter().roots(env)).toEqual([path.join(job, "antigravity", "brain")]);
    const sink = new Collect();
    await readAll(antigravityAdapter(), env, sink);
    expect(sink.keys()).toContain(G1);
  });
});
