// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { parseHelloTriggers, parseNoticeInput } from "../control/parse.js";
import { buildTriggerAddLine, effectiveLevelFor, evaluateTriggerTest, readLocalTriggers } from "./triggersCore.js";

const dirs: string[] = [];
const tmpDir = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), "spgui-triggers-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("triggersCore", () => {
  it("builds shell-safe trigger add lines in canonical flag order", () => {
    const line = buildTriggerAddLine({
      name: "card-todo",
      source: { kind: "notice", receiver: "spacesheep.dev", topic: "acme/tasks", event: "record.updated" },
      when: { state: ["todo"], for: ["studio-claude"] },
      subject: "^ACME-[0-9]{1,6}$",
      target: { kind: "start", harness: "claude-code" },
      folder: "~/work/acme",
      level: "edits",
      tools: ["mcp__board"],
      capPerDay: 5,
      words: "It's card {subject}",
    });
    expect(line).toBe(
      "sessionpipe trigger add card-todo --on spacesheep.dev --topic acme/tasks --event record.updated --when state=todo --when for=studio-claude --subject '^ACME-[0-9]{1,6}$' --start claude-code --folder '~/work/acme' --level edits --tools mcp__board --cap 5/day --words 'It'\\''s card {subject}'",
    );
  });

  it("caps notice rules at edits and caps all rules under machine safe mode", () => {
    expect(
      effectiveLevelFor("auto", { kind: "notice", receiver: "localhost:4311", topic: "local/ci" }, "inherit"),
    ).toEqual({ level: "edits", why: "notice rules cap at edits" });
    expect(effectiveLevelFor("edits", { kind: "clock", every: "mon 09:00" }, "safe")).toEqual({
      level: "safe",
      why: "capped by this computer's safe mode",
    });
    expect(effectiveLevelFor("auto", { kind: "clock", every: "mon 09:00" }, "auto")).toEqual({ level: "auto" });
  });

  it("reads triggers.json + trigger-state.json and evaluates dry-run tests", () => {
    const root = tmpDir();
    const cfg = path.join(root, "config");
    const st = path.join(root, "state");
    mkdirSync(cfg, { recursive: true });
    mkdirSync(st, { recursive: true });
    writeFileSync(
      path.join(cfg, "triggers.json"),
      JSON.stringify({
        v: 1,
        on: true,
        rules: [
          {
            name: "card-todo",
            paused: false,
            source: { receiver: "spacesheep.dev", topic: "acme/tasks" },
            when: { state: ["todo"] },
            subject: "^X-[0-9]+$",
            target: { start: "claude-code" },
            folder: "~/work/acme",
            level: "edits",
            tools: ["mcp__board"],
            cap: { per_day: 3 },
            words: "Handle {subject} in {state}",
          },
        ],
      }),
    );
    const snap = readLocalTriggers({
      env: { SESSIONPIPE_CONFIG_DIR: cfg, SESSIONPIPE_STATE_DIR: st },
      receiverHost: "localhost:4311",
    });
    expect(snap.on).toBe(true);
    expect(snap.rules).toHaveLength(1);
    const rule = snap.rules[0]!;
    expect(
      evaluateTriggerTest(rule, { name: "card-todo", subject: "X-42", state: "todo" }, { triggersOn: true }),
    ).toMatchObject({
      wouldRun: true,
      effectiveLevel: "edits",
      renderedWords: "Handle `X-42` in `todo`",
    });
    expect(
      evaluateTriggerTest(rule, { name: "card-todo", subject: "BAD", state: "todo" }, { triggersOn: true }),
    ).toMatchObject({
      wouldRun: false,
      code: "subject_mismatch",
    });
    expect(
      evaluateTriggerTest(rule, { name: "card-todo", subject: "X-42", state: "todo" }, { triggersOn: false }),
    ).toMatchObject({
      wouldRun: false,
      code: "triggers_off",
    });
  });
});

describe("receiver notices protocol & UI routes", () => {
  it("parses hello.triggers and rejects extra fields in notice input", () => {
    expect(parseHelloTriggers({ on: true, topics: ["local/ci", "acme/tasks", "BAD TOPIC"] })).toEqual({
      on: true,
      topics: ["local/ci", "acme/tasks"],
    });
    expect(parseNoticeInput({ topic: "local/ci", subject: "PR-42", state: "failed" })).toEqual({
      topic: "local/ci",
      subject: "PR-42",
      state: "failed",
    });
    expect(parseNoticeInput({ topic: "local/ci", subject: "PR-42", words: "injected" })).toBeNull();
  });

  it("delivers notices via long-poll, replaces same (topic, subject), and records notices/ack", async () => {
    const stateDir = tmpDir();
    const app = await createApp({ stateDir, host: "127.0.0.1", port: 0, quiet: true, outbox: false, testDoor: true });
    try {
      const base = app.url;
      const sinkToken = app.info().sinkToken;

      const enrollRes = await fetch(`${base}/api/sessionpipe/v1/control/_test/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ machine: "m_builder00000000001", name: "builder-mac" }),
      });
      expect(enrollRes.status).toBe(201);
      const { machine, token } = (await enrollRes.json()) as { machine: string; token: string };

      // Send hello advertising triggers on + local/ci topic
      const helloRes = await fetch(`${base}/api/sessionpipe/v1/control/hello`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "builder-mac",
          harnesses: ["claude-code"],
          modes: ["resume"],
          version: "0.22.0",
          triggers: { on: true, topics: ["local/ci"] },
        }),
      });
      expect(helloRes.status).toBe(204);

      // Offer two notices for the same (topic, subject) -> second replaces first
      const n1 = await fetch(`${base}/api/notices`, {
        method: "POST",
        headers: { authorization: `Bearer ${sinkToken}`, "content-type": "application/json" },
        body: JSON.stringify({ topic: "local/ci", subject: "PR-42", event: "build.failed", state: "failed" }),
      });
      expect(n1.status).toBe(202);
      const n2 = await fetch(`${base}/api/notices`, {
        method: "POST",
        headers: { authorization: `Bearer ${sinkToken}`, "content-type": "application/json" },
        body: JSON.stringify({ topic: "local/ci", subject: "PR-42", event: "build.passed", state: "passed" }),
      });
      expect(n2.status).toBe(202);
      const n2Body = (await n2.json()) as { deliveries: { result: string; id: string }[] };
      expect(n2Body.deliveries[0]!.result).toBe("replaced");
      const noticeId = n2Body.deliveries[0]!.id;

      // Poll returns the latest notice
      const pollRes = await fetch(`${base}/api/sessionpipe/v1/control?machine=${machine}&wait=0`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pollRes.status).toBe(200);
      const pollBody = (await pollRes.json()) as { notices: { id: string; state?: string }[] };
      expect(pollBody.notices).toHaveLength(1);
      expect(pollBody.notices[0]!.id).toBe(noticeId);
      expect(pollBody.notices[0]!.state).toBe("passed");

      // Ack notice as ran
      const ackRes = await fetch(`${base}/api/sessionpipe/v1/control/notices/ack`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ acks: [{ id: noticeId, outcome: "ran", session: "claude-code:abc123" }] }),
      });
      expect(ackRes.status).toBe(202);
      expect(await ackRes.json()).toEqual({ applied: 1, unknown: 0 });

      // Next poll has no deliverable notices
      const poll2 = await fetch(`${base}/api/sessionpipe/v1/control?machine=${machine}&wait=0`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(poll2.status).toBe(204);
    } finally {
      await app.close();
    }
  });

  it("serves interactive demo triggers snapshot and supports narrowing + dry-run test", async () => {
    const stateDir = tmpDir();
    const app = await createApp({ stateDir, host: "127.0.0.1", port: 0, quiet: true, outbox: false, demo: true });
    try {
      const base = app.url;
      const getRes = await fetch(`${base}/api/ui/triggers`);
      expect(getRes.status).toBe(200);
      const snap = (await getRes.json()) as { on: boolean; demo: boolean; rules: { name: string }[] };
      expect(snap.demo).toBe(true);
      expect(snap.on).toBe(true);
      expect(snap.rules.map((r) => r.name)).toContain("card-todo");

      const testRes = await fetch(`${base}/api/ui/triggers/test`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "card-todo", subject: "ACME-142", state: "todo", for: "studio-claude" }),
      });
      expect(testRes.status).toBe(200);
      expect(await testRes.json()).toMatchObject({ wouldRun: true, effectiveLevel: "edits" });

      const offRes = await fetch(`${base}/api/ui/triggers/off`, { method: "POST" });
      expect(offRes.status).toBe(200);
      expect(((await offRes.json()) as { on: boolean }).on).toBe(false);
    } finally {
      await app.close();
    }
  });
});
