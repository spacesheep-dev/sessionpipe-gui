// SPDX-License-Identifier: Apache-2.0
// Owned by: web. Triggers workbench (`/triggers`, RFC 0004 / CONTROL.md §14):
// inspect this computer's rules and run history, dry-run test rules, safely narrow
// (pause/remove/turn off), build shell-safe `sessionpipe trigger add` commands,
// and fire local receiver notices (`POST /api/notices`) during local development.
import type {
  LocalTriggersSnapshot,
  OfferNoticeDelivery,
  ReceiverNoticeEntry,
  StartPermission,
  TriggerHistoryEntry,
  TriggerTestResult,
} from "@shared/api";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CopyButton, HarnessGlyph, Segmented } from "../components/bits";
import { MoreButton } from "../components/ContextMenu";
import { PlusIcon, RefreshIcon, ShieldInfoIcon } from "../components/Icons";
import { PageBar } from "../components/PageBar";
import { useMachines } from "../data/hooks";
import { useRegular } from "../lib/device";
import { Link } from "../lib/router";
import { buildLocalNoticeCurl, buildTriggerAddLine, type TriggerDraft } from "../lib/triggerLine";
import {
  fetchLocalTriggers,
  pauseLocalTrigger,
  removeLocalTrigger,
  sendLocalNotice,
  testLocalTrigger,
  turnLocalTriggersOff,
} from "../lib/triggersApi";

type LeftTab = "rules" | "runs" | "receiver";
type RuleFilter = "all" | "notice" | "clock" | "paused";
type InspectorPane = "rule" | "builder" | "notice";

const HARNESS_CHOICES = [
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini-cli", label: "Gemini CLI" },
  { id: "antigravity", label: "Antigravity" },
] as const;

const LEVEL_CHOICES: { id: StartPermission; label: string; desc: string }[] = [
  { id: "read", label: "read", desc: "Read-only inspection" },
  { id: "safe", label: "safe", desc: "Edits in folder, no shell" },
  { id: "edits", label: "edits", desc: "File edits + safe tools" },
  { id: "auto", label: "auto", desc: "Clock rules only" },
];

const TOKEN_CHIPS = ["{subject}", "{state}", "{for}", "{by}"] as const;

function relativeTime(iso: string): string {
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff) || diff < 0) return "just now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function sessionHref(ref?: string): string | null {
  if (!ref) return null;
  const idx = ref.indexOf(":");
  if (idx <= 0 || idx === ref.length - 1) return null;
  return `/s/${encodeURIComponent(ref.slice(0, idx))}/${encodeURIComponent(ref.slice(idx + 1))}`;
}

function outcomeBadge(outcome: TriggerHistoryEntry["outcome"] | ReceiverNoticeEntry["status"]): {
  label: string;
  tone: "ok" | "warn" | "err" | "muted";
} {
  switch (outcome) {
    case "ran":
      return { label: "Ran", tone: "ok" };
    case "queued":
      return { label: "Queued", tone: "warn" };
    case "taken":
      return { label: "Running", tone: "warn" };
    case "refused":
      return { label: "Refused", tone: "muted" };
    case "no_match":
      return { label: "No match", tone: "muted" };
    case "duplicate":
      return { label: "Duplicate", tone: "muted" };
    case "expired":
      return { label: "Expired", tone: "muted" };
    case "missed":
      return { label: "Missed", tone: "muted" };
    case "failed":
      return { label: "Failed", tone: "err" };
  }
}

function defaultDraft(receiverHost: string): TriggerDraft {
  return {
    name: "local-build-fail",
    source: { kind: "notice", receiver: receiverHost || "localhost:4311", topic: "local/ci", event: "build.failed" },
    when: { state: ["failed"] },
    subject: "^[A-Za-z0-9_-]{1,24}$",
    target: { kind: "start", harness: "claude-code" },
    folder: "~/work/project",
    level: "safe",
    tools: [],
    capPerDay: 5,
    words: "Local build {subject} hit state {state}. Read the latest failure log and propose a minimal fix.",
  };
}

function presetDraft(kind: "local-build" | "task-card" | "weekly-clock", receiverHost: string): TriggerDraft {
  if (kind === "task-card") {
    return {
      name: "card-todo",
      source: { kind: "notice", receiver: "spacesheep.dev", topic: "acme/tasks", event: "record.updated" },
      when: { state: ["todo"], for: ["studio-claude"] },
      subject: "^ACME-[0-9]{1,6}$",
      target: { kind: "start", harness: "claude-code" },
      folder: "~/work/acme",
      level: "edits",
      tools: ["mcp__board"],
      capPerDay: 5,
      words:
        "Card {subject} is yours and in {state}. Read it with the board tools, implement it, and move it to REVIEW.",
    };
  }
  if (kind === "weekly-clock") {
    return {
      name: "monday-report",
      source: { kind: "clock", every: "mon 09:00" },
      target: { kind: "start", harness: "codex" },
      folder: "~/work/sales",
      level: "safe",
      tools: [],
      capPerDay: 1,
      words: "Build last week's summary report from data/ into reports/ and flag anomalies.",
    };
  }
  return defaultDraft(receiverHost);
}

export function Triggers() {
  const regular = useRegular();
  const machines = useMachines();
  const [snap, setSnap] = useState<LocalTriggersSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [leftTab, setLeftTab] = useState<LeftTab>("rules");
  const [filter, setFilter] = useState<RuleFilter>("all");
  const [pane, setPane] = useState<InspectorPane>("rule");
  const [selectedName, setSelectedName] = useState<string | null>(null);

  // Dry-run test form state
  const [testSubject, setTestSubject] = useState("ACME-142");
  const [testState, setTestState] = useState("todo");
  const [testFor, setTestFor] = useState("studio-claude");
  const [testBy, setTestBy] = useState("");
  const [testResult, setTestResult] = useState<TriggerTestResult | null>(null);

  // Rule builder state
  const [draft, setDraft] = useState<TriggerDraft>(() => defaultDraft("localhost:4311"));
  const [whenStateInput, setWhenStateInput] = useState("failed");
  const [whenForInput, setWhenForInput] = useState("");
  const [whenByInput, setWhenByInput] = useState("");
  const [toolsInput, setToolsInput] = useState("");

  // Local notice sender state
  const [noticeTopic, setNoticeTopic] = useState("local/ci");
  const [noticeSubject, setNoticeSubject] = useState("PR-290");
  const [noticeEvent, setNoticeEvent] = useState("build.failed");
  const [noticeState, setNoticeState] = useState("failed");
  const [noticeFor, setNoticeFor] = useState("");
  const [noticeBy, setNoticeBy] = useState("git-hook");
  const [noticeDeliveries, setNoticeDeliveries] = useState<OfferNoticeDelivery[] | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchLocalTriggers();
      setSnap(next);
      if (next?.receiverHost) {
        setDraft((prev) =>
          prev.source.kind === "notice" && prev.source.receiver === "localhost:4311"
            ? { ...prev, source: { ...prev.source, receiver: next.receiverHost } }
            : prev,
        );
      }
    } catch (e) {
      setError((e as Error).message || "Failed to load local triggers.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rules = snap?.rules ?? [];

  useEffect(() => {
    if (!rules.length) {
      setSelectedName(null);
      return;
    }
    if (!selectedName || !rules.some((r) => r.name === selectedName)) {
      setSelectedName(rules[0]!.name);
    }
  }, [rules, selectedName]);

  const selectedRule = useMemo(() => rules.find((r) => r.name === selectedName) ?? null, [rules, selectedName]);

  useEffect(() => {
    if (!selectedRule) return;
    setTestResult(null);
    setTestSubject(selectedRule.name === "local-build-fail" ? "PR-290" : "ACME-142");
    setTestState(selectedRule.when?.state?.[0] ?? "");
    setTestFor(selectedRule.when?.for?.[0] ?? "");
    setTestBy(selectedRule.when?.by?.[0] ?? "");
  }, [selectedRule]);

  const filteredRules = useMemo(() => {
    return rules.filter((r) => {
      if (filter === "notice") return r.source.kind === "notice";
      if (filter === "clock") return r.source.kind === "clock";
      if (filter === "paused") return r.paused;
      return true;
    });
  }, [rules, filter]);

  const runsTodayTotal = useMemo(() => rules.reduce((acc, r) => acc + r.runsToday, 0), [rules]);

  const builderLine = useMemo(() => {
    const parseList = (s: string) =>
      s
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
    const when =
      draft.source.kind === "notice"
        ? {
            ...(parseList(whenStateInput).length ? { state: parseList(whenStateInput) } : {}),
            ...(parseList(whenForInput).length ? { for: parseList(whenForInput) } : {}),
            ...(parseList(whenByInput).length ? { by: parseList(whenByInput) } : {}),
          }
        : undefined;
    const level: StartPermission = draft.source.kind === "notice" && draft.level === "auto" ? "edits" : draft.level;
    return buildTriggerAddLine({
      ...draft,
      when,
      level,
      tools: parseList(toolsInput),
    });
  }, [draft, whenStateInput, whenForInput, whenByInput, toolsInput]);

  const localOrigin = typeof location !== "undefined" ? location.origin : "http://localhost:4311";

  const noticeCurl = useMemo(
    () =>
      buildLocalNoticeCurl(localOrigin, {
        topic: noticeTopic,
        subject: noticeSubject,
        event: noticeEvent,
        state: noticeState,
        for: noticeFor,
        by: noticeBy,
      }),
    [localOrigin, noticeTopic, noticeSubject, noticeEvent, noticeState, noticeFor, noticeBy],
  );

  const applyPreset = (kind: "local-build" | "task-card" | "weekly-clock") => {
    const p = presetDraft(kind, snap?.receiverHost ?? "localhost:4311");
    setDraft(p);
    setWhenStateInput(p.when?.state?.join(", ") ?? "");
    setWhenForInput(p.when?.for?.join(", ") ?? "");
    setWhenByInput(p.when?.by?.join(", ") ?? "");
    setToolsInput(p.tools.join(", "));
  };

  const handleTurnOff = async () => {
    setBusy(true);
    setBanner(null);
    try {
      const next = await turnLocalTriggersOff();
      setSnap(next);
      setBanner({
        tone: "ok",
        text: "Triggers turned off on this computer. Run `sessionpipe triggers on` in your terminal to re-enable.",
      });
    } catch (e) {
      setBanner({ tone: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async (name: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const next = await pauseLocalTrigger(name);
      setSnap(next);
      setBanner({ tone: "ok", text: `Paused rule "${name}". Resume it in your terminal when ready.` });
    } catch (e) {
      setBanner({ tone: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (name: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const next = await removeLocalTrigger(name);
      setSnap(next);
      setBanner({ tone: "ok", text: `Removed rule "${name}".` });
    } catch (e) {
      setBanner({ tone: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleRunTest = async () => {
    if (!selectedRule) return;
    setBusy(true);
    try {
      const res = await testLocalTrigger({
        name: selectedRule.name,
        subject: testSubject,
        state: testState,
        for: testFor,
        by: testBy,
      });
      setTestResult(res);
    } catch (e) {
      setBanner({ tone: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleSendNotice = async () => {
    setBusy(true);
    setBanner(null);
    setNoticeDeliveries(null);
    try {
      const res = await sendLocalNotice({
        topic: noticeTopic.trim(),
        subject: noticeSubject.trim(),
        ...(noticeEvent.trim() ? { event: noticeEvent.trim() } : {}),
        ...(noticeState.trim() ? { state: noticeState.trim() } : {}),
        ...(noticeFor.trim() ? { for: noticeFor.trim() } : {}),
        ...(noticeBy.trim() ? { by: noticeBy.trim() } : {}),
      });
      setNoticeDeliveries(res.deliveries);
      await load();
      const queued = res.deliveries.filter((d) => d.result === "queued" || d.result === "replaced").length;
      setBanner({
        tone: "ok",
        text: queued
          ? `Delivered notice "${noticeSubject}" on ${noticeTopic} to ${queued} ${queued === 1 ? "machine" : "machines"}.`
          : `Notice sent. No paired machine was listening on "${noticeTopic}" with triggers enabled.`,
      });
    } catch (e) {
      setBanner({ tone: "err", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const summaryLine = useMemo(() => {
    if (!snap) return loading ? "Loading local triggers..." : "Unavailable on this host";
    const parts = [
      snap.on ? "Active" : "Off",
      `${rules.length} ${rules.length === 1 ? "rule" : "rules"}`,
      `${runsTodayTotal} ${runsTodayTotal === 1 ? "run" : "runs"} today`,
    ];
    if (snap.demo) parts.push("Demo");
    return parts.join(" · ");
  }, [snap, loading, rules.length, runsTodayTotal]);

  return (
    <section className="triggers-page" aria-label="Triggers">
      <PageBar
        title="Triggers"
        meta={summaryLine}
        actions={
          <div className="triggers-bar-actions">
            {!regular && (
              <button
                type="button"
                className={`btn btn--sm ${pane === "notice" ? "btn--accent" : ""}`}
                onClick={() => setPane("notice")}
              >
                Send notice
              </button>
            )}
            <button
              type="button"
              className={`btn btn--sm ${pane === "builder" ? "btn--accent" : "btn--primary"}`}
              onClick={() => setPane("builder")}
            >
              <PlusIcon /> New rule
            </button>
            {regular ? (
              <MoreButton
                label="Trigger actions"
                title={() => "Triggers"}
                build={() => [
                  { label: "Send notice", run: () => setPane("notice") },
                  { label: "Refresh", disabled: loading, run: load },
                  snap?.on && { label: "Turn off", danger: true, disabled: busy, run: handleTurnOff },
                ]}
              />
            ) : (
              <>
                {snap?.on ? (
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={busy}
                    onClick={handleTurnOff}
                    title="Stop all trigger rules on this computer immediately"
                  >
                    Turn off
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn--sm btn--icon"
                  disabled={loading}
                  onClick={() => void load()}
                  aria-label="Refresh triggers"
                  title="Refresh"
                >
                  <RefreshIcon />
                </button>
              </>
            )}
          </div>
        }
      />

      <div className="triggers-subbar">
        <Segmented<LeftTab>
          label="Triggers section"
          value={leftTab}
          onChange={setLeftTab}
          options={[
            { value: "rules", label: `Rules (${rules.length})` },
            { value: "runs", label: `Recent runs (${snap?.history.length ?? 0})` },
            { value: "receiver", label: `Machines & notices (${snap?.receiverNotices.length ?? 0})` },
          ]}
        />
        {leftTab === "rules" ? (
          <fieldset className="triggers-filters" aria-label="Filter rules">
            {(
              [
                ["all", "All"],
                ["notice", "Notice"],
                ["clock", "Clock"],
                ["paused", "Paused"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`triggers-pill ${filter === id ? "is-active" : ""}`}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </fieldset>
        ) : null}
      </div>

      {banner ? (
        <div className={`triggers-banner triggers-banner--${banner.tone}`} role="status">
          <span>{banner.text}</span>
          <button type="button" className="triggers-banner-close" onClick={() => setBanner(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      ) : null}

      {snap && !snap.on ? (
        <div className="triggers-off-strip">
          <div className="triggers-off-copy">
            <strong>Triggers are off on this computer.</strong>
            <span>No rule will fire until you turn them on at this computer's terminal.</span>
          </div>
          <div className="triggers-off-cmd">
            <code>sessionpipe triggers on</code>
            <CopyButton text="sessionpipe triggers on" label="Copy" />
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="triggers-empty">
          <p>{error}</p>
        </div>
      ) : (
        <div className="triggers-split">
          <div className="triggers-list-pane">
            {leftTab === "rules" ? (
              filteredRules.length === 0 ? (
                <div className="triggers-empty">
                  <p className="triggers-empty-title">No trigger rules match this filter.</p>
                  <p className="triggers-empty-sub">
                    Build a clock or notice rule with New rule, then paste the command in your terminal to approve it.
                  </p>
                  <button type="button" className="btn btn--sm btn--primary" onClick={() => setPane("builder")}>
                    <PlusIcon /> New rule
                  </button>
                </div>
              ) : (
                <ul className="triggers-list" aria-label="Trigger rules">
                  {filteredRules.map((rule) => {
                    const active = pane === "rule" && selectedName === rule.name;
                    const harness =
                      rule.target.kind === "start" ? rule.target.harness : rule.target.session.split(":")[0]!;
                    return (
                      <li key={rule.name} className="triggers-row-li">
                        <button
                          type="button"
                          className={`triggers-row ${active ? "is-selected" : ""} ${rule.paused ? "is-paused" : ""}`}
                          onClick={() => {
                            setSelectedName(rule.name);
                            setPane("rule");
                          }}
                        >
                          <span className="triggers-row-grid">
                            <span className="triggers-row-main">
                              <span className="triggers-row-top">
                                <span className="triggers-row-name">{rule.name}</span>
                                <span className={`triggers-kind triggers-kind--${rule.source.kind}`}>
                                  {rule.source.kind === "notice" ? "Notice" : "Clock"}
                                </span>
                                {rule.paused ? (
                                  <span className="triggers-badge triggers-badge--paused">Paused</span>
                                ) : null}
                              </span>
                              <span className="triggers-row-sub">
                                {rule.source.kind === "notice"
                                  ? `${rule.source.receiver} · ${rule.source.topic}`
                                  : `Every ${rule.source.every}`}
                                {" · "}
                                {rule.folder}
                              </span>
                            </span>
                            <span className="triggers-row-meta">
                              <span className="triggers-row-harness" title={harness}>
                                <HarnessGlyph name={harness} size="sm" />
                                <span>{rule.effectiveLevel}</span>
                              </span>
                              <span className="triggers-row-cap">
                                {rule.runsToday}/{rule.capPerDay} today
                              </span>
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : leftTab === "runs" ? (
              (snap?.history.length ?? 0) === 0 ? (
                <div className="triggers-empty">
                  <p className="triggers-empty-title">No trigger runs recorded yet.</p>
                  <p className="triggers-empty-sub">Every run and refusal appears here once your rules start firing.</p>
                </div>
              ) : (
                <ul className="triggers-history">
                  {snap!.history.map((item, idx) => {
                    const badge = outcomeBadge(item.outcome);
                    const href = sessionHref(item.session);
                    return (
                      <li key={`${item.at}-${item.rule}-${idx}`} className="triggers-history-row">
                        <span className={`triggers-dot triggers-dot--${badge.tone}`} aria-hidden="true" />
                        <div className="triggers-history-body">
                          <div className="triggers-history-top">
                            <strong>{item.rule}</strong>
                            {item.subject ? <code className="triggers-chip">{item.subject}</code> : null}
                            <span className={`triggers-outcome triggers-outcome--${badge.tone}`}>{badge.label}</span>
                            <span className="triggers-time">{relativeTime(item.at)}</span>
                          </div>
                          {item.detail ? <div className="triggers-history-detail">{item.detail}</div> : null}
                          {href ? (
                            <Link className="triggers-session-link" to={href}>
                              Open triggered session ({item.session})
                            </Link>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : (
              <div className="triggers-receiver-view">
                <div className="triggers-section-head">
                  <h3>Connected machines</h3>
                  <span>Topics advertised in hello.triggers</span>
                </div>
                {machines.length === 0 ? (
                  <p className="triggers-muted-note">
                    No paired machines yet. Pair a computer with this receiver first.
                  </p>
                ) : (
                  <ul className="triggers-machines">
                    {machines.map((m) => {
                      const trig = m.control?.triggers;
                      return (
                        <li key={m.name} className="triggers-machine-row">
                          <div className="triggers-machine-top">
                            <strong>{m.name}</strong>
                            <span className={`triggers-outcome triggers-outcome--${trig?.on ? "ok" : "muted"}`}>
                              {trig ? (trig.on ? "Triggers on" : "Triggers off") : "Older daemon"}
                            </span>
                          </div>
                          <div className="triggers-topic-chips">
                            {trig?.topics.length ? (
                              trig.topics.map((t) => (
                                <code key={t} className="triggers-chip">
                                  {t}
                                </code>
                              ))
                            ) : (
                              <span className="triggers-muted-note">No topics subscribed for this receiver.</span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                <div className="triggers-section-head">
                  <h3>Recent receiver notices</h3>
                  <span>Offered via POST /api/notices</span>
                </div>
                {(snap?.receiverNotices.length ?? 0) === 0 ? (
                  <p className="triggers-muted-note">
                    No notices sent through this receiver yet. Use Send notice or POST /api/notices from a local build
                    script.
                  </p>
                ) : (
                  <ul className="triggers-history">
                    {snap!.receiverNotices.map((n) => {
                      const badge = outcomeBadge(n.status);
                      const href = sessionHref(n.session);
                      return (
                        <li key={n.id} className="triggers-history-row">
                          <span className={`triggers-dot triggers-dot--${badge.tone}`} aria-hidden="true" />
                          <div className="triggers-history-body">
                            <div className="triggers-history-top">
                              <strong>{n.topic}</strong>
                              <code className="triggers-chip">{n.subject}</code>
                              {n.state ? <code className="triggers-chip">state={n.state}</code> : null}
                              <span className={`triggers-outcome triggers-outcome--${badge.tone}`}>{badge.label}</span>
                              <span className="triggers-time">{relativeTime(n.at)}</span>
                            </div>
                            <div className="triggers-history-detail">
                              Machine: {n.machineName}
                              {n.event ? ` · event=${n.event}` : ""}
                              {n.code ? ` · ${n.code}` : ""}
                            </div>
                            {href ? (
                              <Link className="triggers-session-link" to={href}>
                                Open session ({n.session})
                              </Link>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>

          <aside className="triggers-inspector" aria-label="Trigger inspector">
            {pane === "builder" ? (
              <div className="triggers-panel">
                <div className="triggers-panel-head">
                  <div>
                    <h2>New trigger rule</h2>
                    <p className="triggers-panel-sub">
                      Build the exact terminal command. Rules are always approved by typing <code>yes</code> at your
                      machine.
                    </p>
                  </div>
                </div>

                <div className="triggers-presets">
                  <span>Presets:</span>
                  <button type="button" className="triggers-pill" onClick={() => applyPreset("local-build")}>
                    Local build failure
                  </button>
                  <button type="button" className="triggers-pill" onClick={() => applyPreset("task-card")}>
                    Task card in TODO
                  </button>
                  <button type="button" className="triggers-pill" onClick={() => applyPreset("weekly-clock")}>
                    Monday report (clock)
                  </button>
                </div>

                <div className="triggers-form">
                  <label className="triggers-field">
                    <span>Rule name</span>
                    <input
                      type="text"
                      value={draft.name}
                      onChange={(e) =>
                        setDraft((d) => ({ ...d, name: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, "") }))
                      }
                      placeholder="card-todo"
                    />
                  </label>

                  <div className="triggers-field">
                    <span>Trigger source</span>
                    <Segmented<"notice" | "clock">
                      label="Source kind"
                      value={draft.source.kind}
                      onChange={(kind) =>
                        setDraft((d) => ({
                          ...d,
                          source:
                            kind === "notice"
                              ? {
                                  kind: "notice",
                                  receiver: snap?.receiverHost ?? "localhost:4311",
                                  topic: "local/ci",
                                  event: "build.failed",
                                }
                              : { kind: "clock", every: "mon 09:00" },
                          level: kind === "notice" && d.level === "auto" ? "edits" : d.level,
                        }))
                      }
                      options={[
                        { value: "notice", label: "Notice (webhook / board)" },
                        { value: "clock", label: "Clock (local schedule)" },
                      ]}
                    />
                  </div>

                  {draft.source.kind === "notice" ? (
                    <>
                      <div className="triggers-form-grid">
                        <label className="triggers-field">
                          <span>Receiver host</span>
                          <input
                            type="text"
                            value={draft.source.receiver}
                            onChange={(e) =>
                              setDraft((d) =>
                                d.source.kind === "notice"
                                  ? { ...d, source: { ...d.source, receiver: e.target.value } }
                                  : d,
                              )
                            }
                            placeholder="localhost:4311 or spacesheep.dev"
                          />
                        </label>
                        <label className="triggers-field">
                          <span>Topic</span>
                          <input
                            type="text"
                            value={draft.source.topic}
                            onChange={(e) =>
                              setDraft((d) =>
                                d.source.kind === "notice"
                                  ? { ...d, source: { ...d.source, topic: e.target.value } }
                                  : d,
                              )
                            }
                            placeholder="local/ci or acme/tasks"
                          />
                        </label>
                      </div>
                      <div className="triggers-form-grid">
                        <label className="triggers-field">
                          <span>Event (optional)</span>
                          <input
                            type="text"
                            value={draft.source.event ?? ""}
                            onChange={(e) =>
                              setDraft((d) =>
                                d.source.kind === "notice"
                                  ? { ...d, source: { ...d.source, event: e.target.value } }
                                  : d,
                              )
                            }
                            placeholder="record.updated or build.failed"
                          />
                        </label>
                        <label className="triggers-field">
                          <span>Subject regex (optional)</span>
                          <input
                            type="text"
                            value={draft.subject ?? ""}
                            onChange={(e) => setDraft((d) => ({ ...d, subject: e.target.value }))}
                            placeholder="^ACME-[0-9]{1,6}$"
                          />
                        </label>
                      </div>
                      <div className="triggers-form-grid triggers-form-grid--3">
                        <label className="triggers-field">
                          <span>when state=</span>
                          <input
                            type="text"
                            value={whenStateInput}
                            onChange={(e) => setWhenStateInput(e.target.value)}
                            placeholder="todo"
                          />
                        </label>
                        <label className="triggers-field">
                          <span>when for=</span>
                          <input
                            type="text"
                            value={whenForInput}
                            onChange={(e) => setWhenForInput(e.target.value)}
                            placeholder="studio-claude"
                          />
                        </label>
                        <label className="triggers-field">
                          <span>when by=</span>
                          <input
                            type="text"
                            value={whenByInput}
                            onChange={(e) => setWhenByInput(e.target.value)}
                            placeholder="teammate"
                          />
                        </label>
                      </div>
                    </>
                  ) : (
                    <label className="triggers-field">
                      <span>Schedule (--every)</span>
                      <input
                        type="text"
                        value={draft.source.every}
                        onChange={(e) => setDraft((d) => ({ ...d, source: { kind: "clock", every: e.target.value } }))}
                        placeholder="mon 09:00, day 08:30, or 2h"
                      />
                    </label>
                  )}

                  <div className="triggers-form-grid">
                    <label className="triggers-field">
                      <span>Agent harness</span>
                      <select
                        value={draft.target.kind === "start" ? draft.target.harness : "claude-code"}
                        onChange={(e) =>
                          setDraft((d) => ({ ...d, target: { kind: "start", harness: e.target.value } }))
                        }
                      >
                        {HARNESS_CHOICES.map((h) => (
                          <option key={h.id} value={h.id}>
                            {h.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="triggers-field">
                      <span>Folder</span>
                      <input
                        type="text"
                        value={draft.folder}
                        onChange={(e) => setDraft((d) => ({ ...d, folder: e.target.value }))}
                        placeholder="~/work/project"
                      />
                    </label>
                  </div>

                  <div className="triggers-form-grid">
                    <label className="triggers-field">
                      <span>Permission level</span>
                      <select
                        value={draft.level}
                        onChange={(e) => setDraft((d) => ({ ...d, level: e.target.value as StartPermission }))}
                      >
                        {LEVEL_CHOICES.map((lv) => (
                          <option
                            key={lv.id}
                            value={lv.id}
                            disabled={draft.source.kind === "notice" && lv.id === "auto"}
                          >
                            {lv.label} ({lv.desc})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="triggers-field">
                      <span>Daily cap</span>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={draft.capPerDay}
                        onChange={(e) =>
                          setDraft((d) => ({ ...d, capPerDay: Math.max(1, Number(e.target.value) || 1) }))
                        }
                      />
                    </label>
                  </div>

                  <label className="triggers-field">
                    <span>Allowed MCP tools (comma-separated, optional)</span>
                    <input
                      type="text"
                      value={toolsInput}
                      onChange={(e) => setToolsInput(e.target.value)}
                      placeholder="mcp__board, mcp__github"
                    />
                  </label>

                  <label className="triggers-field">
                    <span>Prompt words</span>
                    <textarea
                      rows={3}
                      value={draft.words}
                      onChange={(e) => setDraft((d) => ({ ...d, words: e.target.value }))}
                    />
                    {draft.source.kind === "notice" ? (
                      <div className="triggers-token-bar">
                        <span>Insert token:</span>
                        {TOKEN_CHIPS.map((tok) => (
                          <button
                            key={tok}
                            type="button"
                            className="triggers-chip-btn"
                            onClick={() =>
                              setDraft((d) => ({
                                ...d,
                                words: `${d.words}${d.words.endsWith(" ") || !d.words ? "" : " "}${tok}`,
                              }))
                            }
                          >
                            {tok}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </label>
                </div>

                <div className="triggers-cmd-box">
                  <div className="triggers-cmd-head">
                    <span>Run in your terminal</span>
                    <CopyButton text={builderLine} label="Copy command" />
                  </div>
                  <pre className="triggers-code">{builderLine}</pre>
                  <p className="triggers-security-note">
                    <ShieldInfoIcon />
                    <span>
                      sessionpipe shows the plain-English rule and asks you to type <code>yes</code>. No receiver or web
                      page can silently widen what this computer runs.
                    </span>
                  </p>
                </div>
              </div>
            ) : pane === "notice" ? (
              <div className="triggers-panel">
                <div className="triggers-panel-head">
                  <div>
                    <h2>Send local notice</h2>
                    <p className="triggers-panel-sub">
                      Fire an unsigned RFC 0004 notice to this receiver's paired machines, or copy the <code>curl</code>{" "}
                      snippet into a git hook, Makefile, or test script.
                    </p>
                  </div>
                </div>

                <div className="triggers-form">
                  <div className="triggers-form-grid">
                    <label className="triggers-field">
                      <span>Topic</span>
                      <input
                        type="text"
                        value={noticeTopic}
                        onChange={(e) => setNoticeTopic(e.target.value)}
                        placeholder="local/ci"
                      />
                    </label>
                    <label className="triggers-field">
                      <span>Subject</span>
                      <input
                        type="text"
                        value={noticeSubject}
                        onChange={(e) => setNoticeSubject(e.target.value)}
                        placeholder="PR-290"
                      />
                    </label>
                  </div>
                  <div className="triggers-form-grid">
                    <label className="triggers-field">
                      <span>Event</span>
                      <input
                        type="text"
                        value={noticeEvent}
                        onChange={(e) => setNoticeEvent(e.target.value)}
                        placeholder="build.failed"
                      />
                    </label>
                    <label className="triggers-field">
                      <span>State</span>
                      <input
                        type="text"
                        value={noticeState}
                        onChange={(e) => setNoticeState(e.target.value)}
                        placeholder="failed"
                      />
                    </label>
                  </div>
                  <div className="triggers-form-grid">
                    <label className="triggers-field">
                      <span>For (optional)</span>
                      <input
                        type="text"
                        value={noticeFor}
                        onChange={(e) => setNoticeFor(e.target.value)}
                        placeholder="studio-claude"
                      />
                    </label>
                    <label className="triggers-field">
                      <span>By (optional)</span>
                      <input
                        type="text"
                        value={noticeBy}
                        onChange={(e) => setNoticeBy(e.target.value)}
                        placeholder="git-hook"
                      />
                    </label>
                  </div>
                  <div className="triggers-actions-row">
                    <button
                      type="button"
                      className="btn btn--sm btn--primary"
                      disabled={busy}
                      onClick={handleSendNotice}
                    >
                      Send notice now
                    </button>
                  </div>
                </div>

                {noticeDeliveries ? (
                  <div className="triggers-test-card triggers-test-card--ok">
                    <strong>Delivery result</strong>
                    <ul className="triggers-delivery-list">
                      {noticeDeliveries.map((d) => (
                        <li key={`${d.machineId}-${d.id}`}>
                          <code>{d.machineName}</code>: <strong>{d.result}</strong>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <div className="triggers-cmd-box">
                  <div className="triggers-cmd-head">
                    <span>Fire from local scripts or git hooks</span>
                    <CopyButton text={noticeCurl} label="Copy curl" />
                  </div>
                  <pre className="triggers-code">{noticeCurl}</pre>
                </div>
              </div>
            ) : selectedRule ? (
              <div className="triggers-panel">
                <div className="triggers-panel-head">
                  <div>
                    <div className="triggers-panel-title-row">
                      <h2>{selectedRule.name}</h2>
                      <span className={`triggers-kind triggers-kind--${selectedRule.source.kind}`}>
                        {selectedRule.source.kind === "notice" ? "Notice" : "Clock"}
                      </span>
                      {selectedRule.paused ? (
                        <span className="triggers-badge triggers-badge--paused">Paused</span>
                      ) : null}
                    </div>
                    <p className="triggers-panel-sub">
                      {selectedRule.source.kind === "notice"
                        ? `Listens to ${selectedRule.source.receiver} on topic ${selectedRule.source.topic}`
                        : `Runs locally on schedule "${selectedRule.source.every}"`}
                    </p>
                  </div>
                  <div className="triggers-panel-actions">
                    {!selectedRule.paused ? (
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={busy}
                        onClick={() => void handlePause(selectedRule.name)}
                      >
                        Pause
                      </button>
                    ) : (
                      <CopyButton text={selectedRule.resumeLine} label="Copy resume" />
                    )}
                    <button
                      type="button"
                      className="btn btn--sm btn--danger"
                      disabled={busy}
                      onClick={() => void handleRemove(selectedRule.name)}
                    >
                      Remove
                    </button>
                  </div>
                </div>

                <dl className="triggers-facts">
                  <div>
                    <dt>Target</dt>
                    <dd>
                      {selectedRule.target.kind === "start"
                        ? `Start ${selectedRule.target.harness}`
                        : `Continue ${selectedRule.target.session}`}
                    </dd>
                  </div>
                  <div>
                    <dt>Folder</dt>
                    <dd>
                      <code>{selectedRule.folder}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Effective level</dt>
                    <dd>
                      <code>{selectedRule.effectiveLevel}</code>
                      {selectedRule.effectiveWhy ? (
                        <span className="triggers-fact-note"> ({selectedRule.effectiveWhy})</span>
                      ) : null}
                    </dd>
                  </div>
                  <div>
                    <dt>Daily cap</dt>
                    <dd>
                      {selectedRule.runsToday} / {selectedRule.capPerDay} today
                    </dd>
                  </div>
                  {selectedRule.when?.state?.length ? (
                    <div>
                      <dt>When state</dt>
                      <dd>{selectedRule.when.state.join(", ")}</dd>
                    </div>
                  ) : null}
                  {selectedRule.when?.for?.length ? (
                    <div>
                      <dt>When for</dt>
                      <dd>{selectedRule.when.for.join(", ")}</dd>
                    </div>
                  ) : null}
                  {selectedRule.subject ? (
                    <div>
                      <dt>Subject regex</dt>
                      <dd>
                        <code>{selectedRule.subject}</code>
                      </dd>
                    </div>
                  ) : null}
                  {selectedRule.tools.length ? (
                    <div>
                      <dt>MCP tools</dt>
                      <dd>
                        {selectedRule.tools.map((t) => (
                          <code key={t} className="triggers-chip">
                            {t}
                          </code>
                        ))}
                      </dd>
                    </div>
                  ) : null}
                </dl>

                <div className="triggers-words-card">
                  <div className="triggers-cmd-head">
                    <span>Prompt words</span>
                  </div>
                  <p className="triggers-words-body">{selectedRule.words}</p>
                </div>

                <div className="triggers-test-box">
                  <div className="triggers-cmd-head">
                    <span>Dry-run test (runs nothing)</span>
                    <button type="button" className="btn btn--sm" disabled={busy} onClick={handleRunTest}>
                      Test rule
                    </button>
                  </div>
                  {selectedRule.source.kind === "notice" ? (
                    <div className="triggers-form-grid triggers-form-grid--3">
                      <label className="triggers-field">
                        <span>subject</span>
                        <input
                          type="text"
                          value={testSubject}
                          onChange={(e) => setTestSubject(e.target.value)}
                          placeholder="ACME-142"
                        />
                      </label>
                      <label className="triggers-field">
                        <span>state</span>
                        <input
                          type="text"
                          value={testState}
                          onChange={(e) => setTestState(e.target.value)}
                          placeholder="todo"
                        />
                      </label>
                      <label className="triggers-field">
                        <span>for</span>
                        <input
                          type="text"
                          value={testFor}
                          onChange={(e) => setTestFor(e.target.value)}
                          placeholder="studio-claude"
                        />
                      </label>
                    </div>
                  ) : null}

                  {testResult ? (
                    <div
                      className={`triggers-test-card ${testResult.wouldRun ? "triggers-test-card--ok" : "triggers-test-card--no"}`}
                    >
                      <strong>{testResult.wouldRun ? "Would run" : "Would not run"}</strong>
                      {testResult.wouldRun ? (
                        <>
                          <p>
                            {testResult.target} in <code>{testResult.folder}</code> at{" "}
                            <code>{testResult.effectiveLevel}</code>.
                          </p>
                          <pre className="triggers-code">{testResult.renderedWords}</pre>
                        </>
                      ) : (
                        <p>{testResult.reason}</p>
                      )}
                    </div>
                  ) : null}
                </div>

                <div className="triggers-cmd-box">
                  <div className="triggers-cmd-head">
                    <span>Recreate command (trigger line)</span>
                    <CopyButton text={selectedRule.line} label="Copy line" />
                  </div>
                  <pre className="triggers-code">{selectedRule.line}</pre>
                </div>
              </div>
            ) : (
              <div className="triggers-empty">
                <p className="triggers-empty-title">Select a rule or build a new one.</p>
                <p className="triggers-empty-sub">
                  Local rules live in <code>~/.config/sessionpipe/triggers.json</code> and stay on this computer.
                </p>
              </div>
            )}
          </aside>
        </div>
      )}
    </section>
  );
}
