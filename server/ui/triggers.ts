// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. Local Triggers routes under `/api/ui/triggers/*`:
// strictly loopback-only (`ctx.remote.thisComputer`) for real filesystem access;
// serves a realistic interactive demo workbench when demo mode is active.
import {
  type LocalTriggersSnapshot,
  type OfferNoticeDelivery,
  type OfferNoticeInput,
  type ReceiverNoticeEntry,
  ROUTES,
  TRIGGER_NAME_RE,
  type TriggerHistoryEntry,
  type TriggerRuleSummary,
  type TriggerTestInput,
} from "../../shared/api.js";
import { parseNoticeInput } from "../control/parse.js";
import type { Handler, Reply, Router } from "../http/router.js";
import {
  buildTriggerAddLine,
  evaluateTriggerTest,
  narrowPauseRule,
  narrowRemoveRule,
  narrowTriggersOff,
  readLocalTriggers,
  type TriggersEnv,
} from "./triggersCore.js";

export interface TriggersRouteDeps {
  demo: () => boolean;
  receiverHost: () => string;
  offerNotice: (input: OfferNoticeInput) => OfferNoticeDelivery[];
  recentNotices: (limit?: number) => ReceiverNoticeEntry[];
  env?: TriggersEnv;
}

interface DemoTriggersState {
  on: boolean;
  rules: TriggerRuleSummary[];
  history: TriggerHistoryEntry[];
  receiverNotices: ReceiverNoticeEntry[];
}

function makeDemoTriggersState(receiverHost: string): DemoTriggersState {
  const now = Date.now();
  const ago = (mins: number) => new Date(now - mins * 60_000).toISOString();
  const inDay = (minsAgo: number) => new Date(now + (24 * 60 - minsAgo) * 60_000).toISOString();

  const history: TriggerHistoryEntry[] = [
    {
      at: ago(14),
      rule: "card-todo",
      subject: "ACME-142",
      state: "todo",
      outcome: "ran",
      session: "claude-code:demo-card-todo",
      detail: "Started Claude Code in ~/work/acme at edits",
      durationMs: 184_000,
    },
    {
      at: ago(42),
      rule: "local-build-fail",
      subject: "PR-289",
      state: "failed",
      outcome: "ran",
      session: "claude-code:demo-local-ci",
      detail: "Started Claude Code in ~/work/acme at safe",
      durationMs: 92_000,
    },
    {
      at: ago(95),
      rule: "card-todo",
      subject: "ACME-139",
      state: "todo",
      outcome: "refused",
      code: "cooldown",
      detail: "Already ran for ACME-139/todo today",
    },
    {
      at: ago(210),
      rule: "monday-report",
      outcome: "ran",
      session: "codex:demo-weekly",
      detail: "Continued codex session in ~/work/sales at safe",
      durationMs: 65_000,
    },
  ];

  const cardRule: Omit<TriggerRuleSummary, "line" | "resumeLine"> = {
    name: "card-todo",
    paused: false,
    source: { kind: "notice", receiver: "spacesheep.dev", topic: "acme/tasks", event: "record.updated" },
    when: { state: ["todo"], for: ["studio-claude"] },
    subject: "^ACME-[0-9]{1,6}$",
    target: { kind: "start", harness: "claude-code" },
    folder: "~/work/acme",
    level: "edits",
    effectiveLevel: "edits",
    tools: ["mcp__board"],
    capPerDay: 5,
    runsToday: 2,
    words: "Card {subject} is yours and in {state}. Read it with the board tools, implement it, and move it to REVIEW.",
    lastRun: history[0],
  };

  const localBuildRule: Omit<TriggerRuleSummary, "line" | "resumeLine"> = {
    name: "local-build-fail",
    paused: false,
    source: { kind: "notice", receiver: receiverHost, topic: "local/ci", event: "build.failed" },
    when: { state: ["failed"] },
    subject: "^[A-Za-z0-9_-]{1,24}$",
    target: { kind: "start", harness: "claude-code" },
    folder: "~/work/acme",
    level: "safe",
    effectiveLevel: "safe",
    tools: [],
    capPerDay: 4,
    runsToday: 1,
    words: "Local build {subject} hit state {state}. Inspect the latest test failure log and propose a minimal fix.",
    lastRun: history[1],
  };

  const mondayRule: Omit<TriggerRuleSummary, "line" | "resumeLine"> = {
    name: "monday-report",
    paused: false,
    source: { kind: "clock", every: "mon 09:00" },
    target: { kind: "continue", session: "codex:demo-weekly" },
    folder: "~/work/sales",
    level: "safe",
    effectiveLevel: "safe",
    tools: [],
    capPerDay: 1,
    runsToday: 1,
    words: "Make last week's billing report from data/ into reports/ and summarize anomalies.",
    lastRun: history[3],
  };

  const nightlyRule: Omit<TriggerRuleSummary, "line" | "resumeLine"> = {
    name: "nightly-deps",
    paused: true,
    source: { kind: "clock", every: "day 02:30" },
    target: { kind: "start", harness: "codex" },
    folder: "~/work/acme",
    level: "read",
    effectiveLevel: "read",
    tools: [],
    capPerDay: 1,
    runsToday: 0,
    words: "Audit outdated npm and Cargo dependencies and write a short report to docs/deps-audit.md.",
  };

  const rules: TriggerRuleSummary[] = [cardRule, localBuildRule, mondayRule, nightlyRule].map((r) => ({
    ...r,
    line: buildTriggerAddLine(r),
    resumeLine: `sessionpipe trigger resume ${r.name}`,
  }));

  const receiverNotices: ReceiverNoticeEntry[] = [
    {
      id: "01K8DEMO0NOTICE0000000001",
      machineId: "m_demo-lab-macbook-pro",
      machineName: "lab",
      topic: "local/ci",
      subject: "PR-289",
      event: "build.failed",
      state: "failed",
      by: "git-hook",
      at: ago(42),
      expiresAt: inDay(42),
      status: "ran",
      session: "claude-code:demo-local-ci",
    },
    {
      id: "01K8DEMO0NOTICE0000000002",
      machineId: "m_demo-lab-macbook-pro",
      machineName: "lab",
      topic: "acme/tasks",
      subject: "ACME-142",
      event: "record.updated",
      state: "todo",
      for: "studio-claude",
      by: "misha",
      at: ago(14),
      expiresAt: inDay(14),
      status: "ran",
      session: "claude-code:demo-card-todo",
    },
  ];

  return { on: true, rules, history, receiverNotices };
}

export function registerTriggers(router: Router, guard: (h: Handler) => Handler, deps: TriggersRouteDeps): void {
  let demoState: DemoTriggersState | null = null;
  const getDemo = (): DemoTriggersState => {
    if (!demoState) demoState = makeDemoTriggersState(deps.receiverHost());
    return demoState;
  };

  const demoSnapshot = (): LocalTriggersSnapshot => {
    const d = getDemo();
    return {
      available: true,
      demo: true,
      on: d.on,
      machineMode: "inherit",
      machineFolders: ["~/work/acme", "~/work/sales"],
      receiverHost: deps.receiverHost(),
      rulesFile: "~/.config/sessionpipe/triggers.json",
      rules: d.rules,
      history: d.history,
      receiverNotices: d.receiverNotices,
      problems: [],
    };
  };

  const localGate = (isThisComputer: boolean): Reply | null => {
    if (deps.demo() || isThisComputer) return null;
    return {
      status: 403,
      json: { reason: "forbidden", error: "Local triggers are only accessible from this computer." },
    };
  };

  const base = ROUTES.ui.triggers;

  router.get(
    base,
    guard((ctx): Reply => {
      const denied = localGate(ctx.remote.thisComputer);
      if (denied) return denied;
      if (deps.demo()) return { status: 200, json: demoSnapshot() };
      const snap = readLocalTriggers({ ...deps.env, receiverHost: deps.receiverHost() }, deps.recentNotices(50));
      return { status: 200, json: snap };
    }),
  );

  router.post(
    `${base}/off`,
    guard(async (ctx): Promise<Reply> => {
      const denied = localGate(ctx.remote.thisComputer);
      if (denied) return denied;
      if (deps.demo()) {
        getDemo().on = false;
        return { status: 200, json: demoSnapshot() };
      }
      await narrowTriggersOff(deps.env);
      return {
        status: 200,
        json: readLocalTriggers({ ...deps.env, receiverHost: deps.receiverHost() }, deps.recentNotices(50)),
      };
    }),
  );

  router.post(
    `${base}/pause`,
    guard(async (ctx): Promise<Reply> => {
      const denied = localGate(ctx.remote.thisComputer);
      if (denied) return denied;
      const body: Record<string, unknown> =
        (await ctx.json<Record<string, unknown>>(16 * 1024).catch(() => ({}))) ?? {};
      const name = typeof body.name === "string" ? body.name : "";
      if (!TRIGGER_NAME_RE.test(name)) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a valid trigger rule name." } };
      }
      if (deps.demo()) {
        const d = getDemo();
        const rule = d.rules.find((r) => r.name === name);
        if (!rule) return { status: 404, json: { reason: "not_found", error: `Rule "${name}" not found.` } };
        rule.paused = true;
        return { status: 200, json: demoSnapshot() };
      }
      const ok = await narrowPauseRule(name, deps.env);
      if (!ok) return { status: 404, json: { reason: "not_found", error: `Rule "${name}" not found.` } };
      return {
        status: 200,
        json: readLocalTriggers({ ...deps.env, receiverHost: deps.receiverHost() }, deps.recentNotices(50)),
      };
    }),
  );

  router.post(
    `${base}/remove`,
    guard(async (ctx): Promise<Reply> => {
      const denied = localGate(ctx.remote.thisComputer);
      if (denied) return denied;
      const body: Record<string, unknown> =
        (await ctx.json<Record<string, unknown>>(16 * 1024).catch(() => ({}))) ?? {};
      const name = typeof body.name === "string" ? body.name : "";
      if (!TRIGGER_NAME_RE.test(name)) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a valid trigger rule name." } };
      }
      if (deps.demo()) {
        const d = getDemo();
        const before = d.rules.length;
        d.rules = d.rules.filter((r) => r.name !== name);
        if (d.rules.length === before)
          return { status: 404, json: { reason: "not_found", error: `Rule "${name}" not found.` } };
        return { status: 200, json: demoSnapshot() };
      }
      const ok = await narrowRemoveRule(name, deps.env);
      if (!ok) return { status: 404, json: { reason: "not_found", error: `Rule "${name}" not found.` } };
      return {
        status: 200,
        json: readLocalTriggers({ ...deps.env, receiverHost: deps.receiverHost() }, deps.recentNotices(50)),
      };
    }),
  );

  router.post(
    `${base}/test`,
    guard(async (ctx): Promise<Reply> => {
      const denied = localGate(ctx.remote.thisComputer);
      if (denied) return denied;
      const body: Record<string, unknown> =
        (await ctx.json<Record<string, unknown>>(16 * 1024).catch(() => ({}))) ?? {};
      const name = typeof body.name === "string" ? body.name : "";
      if (!TRIGGER_NAME_RE.test(name)) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a valid trigger rule name." } };
      }
      const snap = deps.demo()
        ? demoSnapshot()
        : readLocalTriggers({ ...deps.env, receiverHost: deps.receiverHost() }, deps.recentNotices(50));
      const rule = snap.rules.find((r) => r.name === name);
      if (!rule) return { status: 404, json: { reason: "not_found", error: `Rule "${name}" not found.` } };
      const input: TriggerTestInput = {
        name,
        ...(typeof body.subject === "string" ? { subject: body.subject } : {}),
        ...(typeof body.state === "string" ? { state: body.state } : {}),
        ...(typeof body.for === "string" ? { for: body.for } : {}),
        ...(typeof body.by === "string" ? { by: body.by } : {}),
      };
      return { status: 200, json: evaluateTriggerTest(rule, input, { triggersOn: snap.on }) };
    }),
  );

  router.post(
    `${base}/notice`,
    guard(async (ctx): Promise<Reply> => {
      const denied = localGate(ctx.remote.thisComputer);
      if (denied) return denied;
      const input = parseNoticeInput(await ctx.json(16 * 1024).catch(() => null));
      if (!input) {
        return {
          status: 400,
          json: {
            reason: "bad_request",
            error: "Send a valid notice: topic, subject, optional event, state, for, by, machineId.",
          },
        };
      }
      if (deps.demo()) {
        const d = getDemo();
        const now = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
        const id = `01K8DEMO${String(d.receiverNotices.length + 1).padStart(18, "0")}`;
        const matchingRule = d.rules.find(
          (r) => !r.paused && r.source.kind === "notice" && r.source.topic === input.topic,
        );
        const status = !d.on ? "refused" : matchingRule ? "queued" : "no_match";
        d.receiverNotices.unshift({
          id,
          machineId: "m_demo-lab-macbook-pro",
          machineName: "lab",
          topic: input.topic,
          subject: input.subject,
          event: input.event ?? "notice.fired",
          ...(input.state ? { state: input.state } : {}),
          ...(input.for ? { for: input.for } : {}),
          ...(input.by ? { by: input.by } : {}),
          at: now,
          expiresAt,
          status,
          ...(status === "refused" ? { code: "triggers_off" } : {}),
        });
        return {
          status: 202,
          json: {
            deliveries: [
              {
                machineId: "m_demo-lab-macbook-pro",
                machineName: "lab",
                id,
                result: !d.on ? "off" : matchingRule ? "queued" : "not_listed",
              },
            ],
          },
        };
      }
      return { status: 202, json: { deliveries: deps.offerNotice(input) } };
    }),
  );
}
