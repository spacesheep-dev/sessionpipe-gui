// SPDX-License-Identifier: Apache-2.0
// Owned by: web. First-class Agent Skills manager: canonical `~/.agents/skills` catalog,
// reusable Collections (local & Git-backed), per-harness link toggles across Claude Code,
// Codex, Gemini CLI, Antigravity & Cursor, and the Machines × Harnesses sync matrix.
import {
  type LocalSkill,
  type LocalSkillDetail,
  type LocalSkillsSnapshot,
  type MachineSummary,
  SKILL_HARNESS_IDS,
  type SkillCollection,
  type SkillHarnessId,
} from "@shared/api";
import { useCallback, useEffect, useMemo, useState } from "react";
import { HarnessGlyph } from "../components/bits";
import { CloseIcon, PlusIcon, RefreshIcon, ShieldInfoIcon } from "../components/Icons";
import { Markdown } from "../components/Markdown";
import { PageBar } from "../components/PageBar";
import { useRpId } from "../control/hooks";
import { canSign } from "../control/signer";
import { useMachines } from "../data/hooks";
import {
  addLocalSkill,
  adoptLocalSkill,
  deleteCollection,
  fetchLocalSkillDetail,
  fetchLocalSkills,
  linkLocalSkill,
  pushSkillToMachine,
  removeLocalSkill,
  syncCollection,
  unlinkLocalSkill,
  upsertCollection,
} from "../lib/skillsApi";

const HARNESS_META: Record<SkillHarnessId, { label: string; short: string; native?: boolean }> = {
  "claude-code": { label: "Claude Code", short: "Claude" },
  codex: { label: "Codex", short: "Codex", native: true },
  "gemini-cli": { label: "Gemini CLI", short: "Gemini" },
  antigravity: { label: "Antigravity", short: "AGY", native: true },
  cursor: { label: "Cursor", short: "Cursor" },
};

type StatusFilter = "all" | "needs-adopt" | "scripts" | "conflicts";

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function slugify(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function stripFrontmatter(md: string): string {
  const norm = md.replace(/\r\n/g, "\n");
  if (!norm.startsWith("---\n")) return norm;
  const end = norm.indexOf("\n---", 3);
  return end < 0 ? norm : norm.slice(end + 4).replace(/^\n/, "");
}

function machineSkillState(
  skill: LocalSkill,
  m: MachineSummary,
): { kind: "synced" | "drifted" | "missing" | "unsupported"; harnesses: string[] } {
  const ms = m.control?.skills;
  if (!ms) return { kind: "unsupported", harnesses: [] };
  const found = ms.items.find((i) => i.slug === skill.slug);
  if (!found) return { kind: "missing", harnesses: [] };
  return {
    kind: found.hash === skill.hash ? "synced" : "drifted",
    harnesses: found.harnesses,
  };
}

export function Skills() {
  const machines = useMachines();
  const rp = useRpId();
  const [snap, setSnap] = useState<LocalSkillsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; err?: boolean } | null>(null);

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [detail, setDetail] = useState<LocalSkillDetail | null>(null);
  const [detailTab, setDetailTab] = useState<"docs" | "files">("docs");

  const [collectionFilter, setCollectionFilter] = useState<string>("all");
  const [harnessFilter, setHarnessFilter] = useState<SkillHarnessId | "all">("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");

  const [addOpen, setAddOpen] = useState(false);
  const [colOpen, setColOpen] = useState(false);
  const [removeStep, setRemoveStep] = useState<{ slug: string; force: boolean } | null>(null);

  const pairedMachines = useMemo(
    () =>
      machines
        .filter((m) => !!m.control)
        .sort((a, b) => Number(!!b.control?.online) - Number(!!a.control?.online) || a.name.localeCompare(b.name)),
    [machines],
  );

  const showNotice = useCallback((text: string, err = false) => {
    setNotice({ text, err });
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await fetchLocalSkills();
      setSnap(next);
      setSelectedSlug((cur) => {
        if (cur && next?.skills.some((s) => s.slug === cur)) return cur;
        return next?.skills[0]?.slug ?? null;
      });
    } catch (e) {
      showNotice((e as Error).message, true);
    } finally {
      setLoading(false);
    }
  }, [showNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!selectedSlug || !snap?.available) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    fetchLocalSkillDetail(selectedSlug)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSlug, snap]);

  const filteredSkills = useMemo(() => {
    const list = snap?.skills ?? [];
    const q = query.trim().toLowerCase();
    return list.filter((s) => {
      if (collectionFilter !== "all" && !s.collections.includes(collectionFilter)) return false;
      if (harnessFilter !== "all" && !s.harnesses.includes(harnessFilter)) return false;
      if (statusFilter === "needs-adopt" && s.source !== "discovered" && s.source !== "claude-synced") return false;
      if (statusFilter === "scripts" && !s.hasScripts) return false;
      if (statusFilter === "conflicts" && !s.links.some((l) => l.status === "conflict")) return false;
      if (q) {
        const hay = `${s.slug} ${s.name} ${s.description} ${s.collections.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [snap, collectionFilter, harnessFilter, statusFilter, query]);

  const activeSkill = useMemo(
    () =>
      filteredSkills.find((s) => s.slug === selectedSlug) ??
      snap?.skills.find((s) => s.slug === selectedSlug) ??
      filteredSkills[0] ??
      null,
    [filteredSkills, snap, selectedSlug],
  );

  const counts = useMemo(() => {
    const all = snap?.skills ?? [];
    return {
      total: all.length,
      needsAdopt: all.filter((s) => s.source === "discovered" || s.source === "claude-synced").length,
      scripts: all.filter((s) => s.hasScripts).length,
      conflicts: all.filter((s) => s.links.some((l) => l.status === "conflict")).length,
    };
  }, [snap]);

  const runMutation = async (label: string, fn: () => Promise<LocalSkillsSnapshot>, doneText: string) => {
    setBusy(label);
    setNotice(null);
    try {
      const next = await fn();
      setSnap(next);
      showNotice(doneText);
    } catch (e) {
      showNotice((e as Error).message, true);
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmRemove = async (slug: string, force: boolean) => {
    setBusy(`rm:${slug}`);
    setNotice(null);
    try {
      const next = await removeLocalSkill(slug, true, force);
      setSnap(next);
      setRemoveStep(null);
      showNotice(`Removed "${slug}" from library and harnesses.`);
    } catch (e) {
      const msg = (e as Error).message;
      if (!force && msg.toLowerCase().includes("unmanaged")) {
        setRemoveStep({ slug, force: true });
        showNotice(
          `"${slug}" is an unmanaged folder in ~/.agents/skills. Click "Force remove" to delete it permanently.`,
          true,
        );
      } else {
        setRemoveStep(null);
        showNotice(msg, true);
      }
    } finally {
      setBusy(null);
    }
  };

  const handleToggleHarness = async (skill: LocalSkill, h: SkillHarnessId) => {
    const existing = skill.links.find((l) => l.harness === h);
    if (existing?.status === "native") return;
    if (!skill.canonicalPath) {
      await runMutation(
        `adopt:${skill.slug}`,
        () => adoptLocalSkill(skill.slug),
        `Adopted "${skill.slug}" into ~/.agents/skills and linked across harnesses.`,
      );
      return;
    }
    if (existing?.status === "linked" || existing?.status === "copied") {
      await runMutation(
        `unlink:${skill.slug}:${h}`,
        () => unlinkLocalSkill(skill.slug, [h]),
        `Unlinked "${skill.slug}" from ${HARNESS_META[h].label}.`,
      );
    } else {
      const force = existing?.status === "conflict" || existing?.status === "unmanaged";
      await runMutation(
        `link:${skill.slug}:${h}`,
        () => linkLocalSkill(skill.slug, [h], force),
        `Linked "${skill.slug}" into ${HARNESS_META[h].label}.`,
      );
    }
  };

  const handleToggleCollectionMembership = async (col: SkillCollection, slug: string) => {
    const has = col.skills.includes(slug);
    const nextSkills = has ? col.skills.filter((s) => s !== slug) : [...col.skills, slug];
    await runMutation(
      `col:${col.id}:${slug}`,
      () =>
        upsertCollection({
          id: col.id,
          name: col.name,
          description: col.description,
          color: col.color,
          skills: nextSkills,
        }),
      has ? `Removed "${slug}" from ${col.name}.` : `Added "${slug}" to ${col.name}.`,
    );
  };

  const handlePushRemote = async (skill: LocalSkill, machine: MachineSummary) => {
    const id = machine.control?.machineId;
    if (!id) return;
    if (snap?.demo) {
      showNotice(
        skill.hasScripts
          ? `Demo: "${skill.slug}" contains scripts/ — on a real machine this prompts for passkey confirm before installing on ${machine.name}.`
          : `Demo: Queued "${skill.slug}" (${skill.hash.slice(0, 8)}) for ${machine.name}.`,
      );
      return;
    }
    setBusy(`push:${id}:${skill.slug}`);
    setNotice(null);
    try {
      await pushSkillToMachine(id, skill.slug, {
        overwrite: true,
        onTap: () => showNotice(`Confirm with your passkey to install "${skill.slug}" on ${machine.name}…`),
      });
      showNotice(`Sent "${skill.slug}" to ${machine.name}. Waiting for daemon ack…`);
    } catch (e) {
      showNotice((e as Error).message, true);
    } finally {
      setBusy(null);
    }
  };

  const activeCollection = snap?.collections.find((c) => c.id === collectionFilter) ?? null;

  return (
    <div className="page skills-page">
      <PageBar
        title="Skills"
        actions={
          <div className="skills-bar-actions">
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => void load()}
              disabled={loading || !!busy}
              aria-label="Refresh skills"
            >
              <RefreshIcon size={15} />
              <span>Refresh</span>
            </button>
            {snap?.available && (
              <>
                <button type="button" className="btn btn--ghost" onClick={() => setColOpen(true)}>
                  <PlusIcon size={15} />
                  <span>Collection</span>
                </button>
                <button type="button" className="btn" onClick={() => setAddOpen(true)}>
                  <PlusIcon size={15} />
                  <span>Add skill</span>
                </button>
              </>
            )}
          </div>
        }
      />

      <div className="skills-shell">
        {/* Summary & Collections strip */}
        <section className="skills-top">
          <div className="skills-collections" role="tablist" aria-label="Skill collections">
            <button
              type="button"
              role="tab"
              aria-selected={collectionFilter === "all"}
              className={`skills-col-pill${collectionFilter === "all" ? " is-active" : ""}`}
              onClick={() => setCollectionFilter("all")}
            >
              <span>All skills</span>
              <span className="skills-col-count">{counts.total}</span>
            </button>
            {(snap?.collections ?? []).map((col) => (
              <button
                key={col.id}
                type="button"
                role="tab"
                aria-selected={collectionFilter === col.id}
                className={`skills-col-pill${collectionFilter === col.id ? " is-active" : ""}`}
                onClick={() => setCollectionFilter(col.id)}
              >
                <span className={`skills-col-dot skills-col-dot--${col.color ?? "default"}`} aria-hidden="true" />
                <span>{col.name}</span>
                {col.source.kind === "git" && <span className="skills-col-tag">git</span>}
                <span className="skills-col-count">{col.skills.length}</span>
              </button>
            ))}
          </div>

          {activeCollection && (
            <div className="skills-col-banner">
              <div className="skills-col-banner-text">
                <strong>{activeCollection.name}</strong>
                {activeCollection.description && <span className="skills-muted">{activeCollection.description}</span>}
                {activeCollection.source.kind === "git" && (
                  <span className="skills-mono skills-muted">
                    {activeCollection.source.repo}
                    {activeCollection.source.commit ? ` @ ${activeCollection.source.commit.slice(0, 7)}` : ""}
                  </span>
                )}
              </div>
              <div className="skills-col-banner-actions">
                {activeCollection.source.kind === "git" && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={!!busy}
                    onClick={() =>
                      void runMutation(
                        `sync:${activeCollection.id}`,
                        () => syncCollection(activeCollection.id),
                        `Synced collection "${activeCollection.name}".`,
                      )
                    }
                  >
                    Sync Git
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={!!busy}
                  onClick={() => {
                    const id = activeCollection.id;
                    const name = activeCollection.name;
                    setCollectionFilter("all");
                    void runMutation(`delcol:${id}`, () => deleteCollection(id), `Deleted collection "${name}".`);
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          )}

          <div className="skills-toolbar">
            <input
              type="search"
              className="skills-search"
              placeholder="Search skills by name, slug, or description…"
              aria-label="Search skills"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="skills-filters">
              <fieldset className="skills-seg" aria-label="Filter by status">
                {(
                  [
                    ["all", "All"],
                    ["needs-adopt", `Adopt (${counts.needsAdopt})`],
                    ["scripts", `Scripts (${counts.scripts})`],
                    ["conflicts", `Conflicts (${counts.conflicts})`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`skills-seg-btn${statusFilter === id ? " is-active" : ""}`}
                    onClick={() => setStatusFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </fieldset>
              <fieldset className="skills-seg" aria-label="Filter by harness">
                <button
                  type="button"
                  className={`skills-seg-btn${harnessFilter === "all" ? " is-active" : ""}`}
                  onClick={() => setHarnessFilter("all")}
                >
                  All harnesses
                </button>
                {SKILL_HARNESS_IDS.map((h) => (
                  <button
                    key={h}
                    type="button"
                    className={`skills-seg-btn${harnessFilter === h ? " is-active" : ""}`}
                    onClick={() => setHarnessFilter(h)}
                  >
                    {HARNESS_META[h].short}
                  </button>
                ))}
              </fieldset>
            </div>
          </div>

          {notice && (
            <div className={`skills-notice${notice.err ? " is-err" : ""}`} role="status">
              <span>{notice.text}</span>
              <button type="button" className="icon-btn" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
                <CloseIcon size={14} />
              </button>
            </div>
          )}
        </section>

        {/* Main Master-Detail split */}
        {loading && !snap ? (
          <div className="skills-empty">Loading skills library…</div>
        ) : !snap?.available ? (
          <div className="skills-empty">
            <p>Local skills library inspection is available when opening sessionpipe GUI on this computer.</p>
            {pairedMachines.length > 0 && (
              <p className="skills-muted">
                {pairedMachines.length} paired machine(s) are connected; open this page on your host computer to push or
                edit canonical skills.
              </p>
            )}
          </div>
        ) : (
          <div className="skills-split">
            {/* Left: Skill catalog */}
            <section className="skills-list" aria-label="Installed skills">
              {filteredSkills.length === 0 ? (
                <div className="skills-empty">
                  <p>No skills match the current filter.</p>
                  {counts.total === 0 && (
                    <button type="button" className="btn" onClick={() => setAddOpen(true)}>
                      Add your first skill
                    </button>
                  )}
                </div>
              ) : (
                filteredSkills.map((skill) => {
                  const selected = activeSkill?.slug === skill.slug;
                  const hasConflict = skill.links.some((l) => l.status === "conflict");
                  const needsAdopt = skill.source === "discovered" || skill.source === "claude-synced";
                  const syncedMachines = pairedMachines.filter(
                    (m) => machineSkillState(skill, m).kind === "synced",
                  ).length;
                  const driftedMachines = pairedMachines.filter(
                    (m) => machineSkillState(skill, m).kind === "drifted",
                  ).length;
                  return (
                    <button
                      key={skill.slug}
                      type="button"
                      className={`skill-card${selected ? " is-selected" : ""}`}
                      onClick={() => setSelectedSlug(skill.slug)}
                    >
                      <div className="skill-card-head">
                        <div className="skill-card-title">
                          <span className="skill-name">{skill.name}</span>
                          <span className="skill-slug skills-mono">{skill.slug}</span>
                        </div>
                        <div className="skill-card-badges">
                          {skill.hasScripts && (
                            <span className="skill-badge skill-badge--scripts" title="Contains executable scripts/">
                              <ShieldInfoIcon size={12} />
                              <span>scripts</span>
                            </span>
                          )}
                          {hasConflict && <span className="skill-badge skill-badge--warn">conflict</span>}
                          {needsAdopt && <span className="skill-badge skill-badge--info">unmanaged</span>}
                          {skill.source === "symlink" && <span className="skill-badge">symlink</span>}
                        </div>
                      </div>
                      {skill.description && <p className="skill-desc">{skill.description}</p>}
                      <div className="skill-card-foot">
                        <div className="skill-harnesses-row">
                          {SKILL_HARNESS_IDS.map((h) => {
                            const link = skill.links.find((l) => l.harness === h);
                            const cls = link ? ` is-${link.status}` : " is-off";
                            return (
                              <span
                                key={h}
                                className={`skill-h-chip${cls}`}
                                title={`${HARNESS_META[h].label}: ${link ? link.status : "not linked"}`}
                              >
                                {HARNESS_META[h].short}
                              </span>
                            );
                          })}
                        </div>
                        {pairedMachines.length > 0 && (
                          <span className={`skill-sync-meta${driftedMachines > 0 ? " is-drifted" : ""}`}>
                            {driftedMachines > 0
                              ? `${driftedMachines} outdated`
                              : `${syncedMachines}/${pairedMachines.length} devices`}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </section>

            {/* Right: Detail Inspector */}
            <aside className="skills-inspector" aria-label="Skill inspector">
              {!activeSkill ? (
                <div className="skills-empty">Select a skill to inspect its harnesses, devices, and SKILL.md.</div>
              ) : (
                <>
                  <header className="skill-insp-head">
                    <div className="skill-insp-title">
                      <h2>{activeSkill.name}</h2>
                      <div className="skill-insp-meta skills-mono">
                        <span>{activeSkill.slug}</span>
                        <span>·</span>
                        <span>{activeSkill.hash.slice(0, 8)}</span>
                        <span>·</span>
                        <span>
                          {activeSkill.fileCount} {activeSkill.fileCount === 1 ? "file" : "files"} (
                          {formatBytes(activeSkill.totalBytes)})
                        </span>
                      </div>
                    </div>
                    <div className="skill-insp-actions">
                      {!activeSkill.canonicalPath && (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={!!busy}
                          onClick={() =>
                            void runMutation(
                              `adopt:${activeSkill.slug}`,
                              () => adoptLocalSkill(activeSkill.slug),
                              `Adopted "${activeSkill.slug}" into ~/.agents/skills.`,
                            )
                          }
                        >
                          Adopt to library
                        </button>
                      )}
                      {activeSkill.canonicalPath &&
                        (removeStep?.slug === activeSkill.slug ? (
                          <>
                            <button
                              type="button"
                              className="btn btn--sm"
                              disabled={!!busy}
                              onClick={() => void handleConfirmRemove(activeSkill.slug, removeStep.force)}
                            >
                              {removeStep.force ? "Force remove" : "Confirm remove"}
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              disabled={!!busy}
                              onClick={() => setRemoveStep(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            disabled={!!busy}
                            onClick={() => setRemoveStep({ slug: activeSkill.slug, force: false })}
                          >
                            Remove
                          </button>
                        ))}
                    </div>
                  </header>

                  {activeSkill.description && <p className="skill-insp-desc">{activeSkill.description}</p>}

                  {activeSkill.canonicalPath && (
                    <div className="skill-path-row skills-mono">
                      <span className="skills-muted">Library</span>
                      <span>
                        {activeSkill.canonicalPath}
                        {activeSkill.linkedTarget ? ` → ${activeSkill.linkedTarget}` : ""}
                      </span>
                    </div>
                  )}

                  {activeSkill.hasScripts && (
                    <div className="skill-scripts-callout">
                      <ShieldInfoIcon size={15} />
                      <span>
                        Contains executable files under <code>scripts/</code>. Pushing to a remote machine always
                        requires an explicit passkey confirmation.
                      </span>
                    </div>
                  )}

                  {/* Section 1: This Computer — Harnesses */}
                  <section className="skill-insp-section">
                    <div className="skill-section-head">
                      <h3>Harnesses on this computer</h3>
                      <span className="skills-muted">Canonical: {snap.dir}</span>
                    </div>
                    <div className="skill-harness-grid">
                      {SKILL_HARNESS_IDS.map((h) => {
                        const link = activeSkill.links.find((l) => l.harness === h);
                        const meta = HARNESS_META[h];
                        const isNative = link?.status === "native";
                        const isOn = !!link && link.status !== "conflict";
                        const statusLabel = link ? link.status : "not linked";
                        return (
                          <button
                            key={h}
                            type="button"
                            className={`skill-harness-tile${link ? ` is-${link.status}` : ""}`}
                            disabled={!!busy || isNative}
                            onClick={() => void handleToggleHarness(activeSkill, h)}
                            title={
                              isNative
                                ? `${meta.label} reads ~/.agents/skills natively`
                                : link?.status === "conflict"
                                  ? `Replace conflicting copy in ${meta.label}`
                                  : isOn
                                    ? `Unlink from ${meta.label}`
                                    : `Link to ${meta.label}`
                            }
                          >
                            <div className="skill-harness-tile-top">
                              <HarnessGlyph name={h} size="sm" decorative />
                              <span className="skill-harness-name">{meta.label}</span>
                            </div>
                            <span className={`skill-harness-state is-${link?.status ?? "off"}`}>
                              {link?.status === "conflict" ? "Conflict · Replace" : statusLabel}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  {/* Section 2: Collections membership */}
                  {snap.collections.length > 0 && (
                    <section className="skill-insp-section">
                      <div className="skill-section-head">
                        <h3>Collections</h3>
                      </div>
                      <div className="skill-col-assign">
                        {snap.collections.map((col) => {
                          const member = activeSkill.collections.includes(col.id);
                          return (
                            <button
                              key={col.id}
                              type="button"
                              className={`skills-col-pill${member ? " is-active" : ""}`}
                              disabled={!!busy}
                              onClick={() => void handleToggleCollectionMembership(col, activeSkill.slug)}
                            >
                              <span
                                className={`skills-col-dot skills-col-dot--${col.color ?? "default"}`}
                                aria-hidden="true"
                              />
                              <span>{col.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {/* Section 3: Machines × Harnesses Sync Matrix */}
                  <section className="skill-insp-section">
                    <div className="skill-section-head">
                      <h3>Devices</h3>
                      <span className="skills-muted">
                        {pairedMachines.length} paired {pairedMachines.length === 1 ? "machine" : "machines"}
                      </span>
                    </div>
                    {pairedMachines.length === 0 ? (
                      <p className="skills-muted">
                        Pair another computer on the Machines page to sync skills across devices.
                      </p>
                    ) : (
                      <div className="skill-matrix">
                        {pairedMachines.map((m) => {
                          const st = machineSkillState(activeSkill, m);
                          const online = !!m.control?.online;
                          const canPush =
                            !!activeSkill.canonicalPath &&
                            st.kind !== "unsupported" &&
                            (snap.demo === true || canSign(rp));
                          const pushLabel =
                            st.kind === "drifted" ? "Update" : st.kind === "missing" ? "Push" : "Re-sync";
                          return (
                            <div key={m.control?.machineId ?? m.name} className="skill-matrix-row">
                              <div className="skill-matrix-machine">
                                <span className={`skill-lamp${online ? " is-online" : ""}`} aria-hidden="true" />
                                <span className="skill-matrix-name">{m.name}</span>
                                <span className={`skill-state-pill is-${st.kind}`}>
                                  {st.kind === "synced"
                                    ? "Synced"
                                    : st.kind === "drifted"
                                      ? "Outdated"
                                      : st.kind === "missing"
                                        ? "Not installed"
                                        : "Update daemon"}
                                </span>
                              </div>
                              <div className="skill-matrix-right">
                                <div className="skill-matrix-harnesses">
                                  {(m.control?.skills?.harnesses ?? []).map((h) => (
                                    <span
                                      key={h}
                                      className={`skill-h-chip${st.harnesses.includes(h) ? " is-linked" : " is-off"}`}
                                    >
                                      {HARNESS_META[h as SkillHarnessId]?.short ?? h}
                                    </span>
                                  ))}
                                </div>
                                {st.kind !== "unsupported" && (
                                  <button
                                    type="button"
                                    className={`btn btn--sm${st.kind === "synced" ? " btn--ghost" : ""}`}
                                    disabled={!canPush || !!busy}
                                    onClick={() => void handlePushRemote(activeSkill, m)}
                                    title={
                                      activeSkill.hasScripts
                                        ? "Requires passkey confirm (skill contains scripts/)"
                                        : `Push "${activeSkill.slug}" to ${m.name}`
                                    }
                                  >
                                    {activeSkill.hasScripts && <ShieldInfoIcon size={13} />}
                                    <span>{pushLabel}</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Section 4: SKILL.md & Files */}
                  <section className="skill-insp-section">
                    <div className="skill-section-head">
                      <div className="skills-seg" role="tablist">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === "docs"}
                          className={`skills-seg-btn${detailTab === "docs" ? " is-active" : ""}`}
                          onClick={() => setDetailTab("docs")}
                        >
                          SKILL.md
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === "files"}
                          className={`skills-seg-btn${detailTab === "files" ? " is-active" : ""}`}
                          onClick={() => setDetailTab("files")}
                        >
                          Files ({detail?.files.length ?? activeSkill.fileCount})
                        </button>
                      </div>
                    </div>
                    {detailTab === "docs" ? (
                      <div className="skill-md-box">
                        {detail ? (
                          <Markdown text={stripFrontmatter(detail.skillMd)} />
                        ) : (
                          <p className="skills-muted">Loading SKILL.md…</p>
                        )}
                      </div>
                    ) : (
                      <ul className="skill-file-list">
                        {(detail?.files ?? []).map((f) => (
                          <li key={f.path} className="skill-file-row skills-mono">
                            <span>{f.path}</span>
                            <span className="skill-file-meta">
                              {f.executable && <span className="skill-badge skill-badge--scripts">exec</span>}
                              <span className="skills-muted">{formatBytes(f.size)}</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </>
              )}
            </aside>
          </div>
        )}
      </div>

      {addOpen && (
        <AddSkillDialog
          collections={snap?.collections ?? []}
          onClose={() => setAddOpen(false)}
          onSubmit={async (payload) => {
            await runMutation("add", () => addLocalSkill(payload), `Imported from "${payload.source}".`);
            setAddOpen(false);
          }}
        />
      )}

      {colOpen && (
        <NewCollectionDialog
          skills={snap?.skills ?? []}
          onClose={() => setColOpen(false)}
          onSubmit={async (payload) => {
            await runMutation("create-col", () => upsertCollection(payload), `Created collection "${payload.name}".`);
            setCollectionFilter(payload.id);
            setColOpen(false);
          }}
        />
      )}
    </div>
  );
}

function AddSkillDialog({
  collections,
  onClose,
  onSubmit,
}: {
  collections: SkillCollection[];
  onClose: () => void;
  onSubmit: (payload: {
    source: string;
    ref?: string;
    subpath?: string;
    collectionId?: string;
    harnesses: SkillHarnessId[];
    overwrite: boolean;
  }) => Promise<void>;
}) {
  const [source, setSource] = useState("");
  const [ref, setRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const [collectionId, setCollectionId] = useState("");
  const [harnesses, setHarnesses] = useState<SkillHarnessId[]>([...SKILL_HARNESS_IDS]);
  const [overwrite, setOverwrite] = useState(false);
  const [saving, setSaving] = useState(false);

  const toggleH = (h: SkillHarnessId) =>
    setHarnesses((cur) => (cur.includes(h) ? cur.filter((x) => x !== h) : [...cur, h]));

  return (
    <div className="skills-modal-backdrop">
      <button type="button" className="skills-modal-scrim" aria-label="Close dialog" onClick={onClose} />
      <dialog open className="skills-modal" aria-label="Add skill or Git collection">
        <div className="skills-modal-head">
          <h3>Add skill or Git repo</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={16} />
          </button>
        </div>
        <form
          className="skills-modal-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!source.trim()) return;
            setSaving(true);
            try {
              await onSubmit({
                source: source.trim(),
                ...(ref.trim() ? { ref: ref.trim() } : {}),
                ...(subpath.trim() ? { subpath: subpath.trim() } : {}),
                ...(collectionId ? { collectionId } : {}),
                harnesses,
                overwrite,
              });
            } finally {
              setSaving(false);
            }
          }}
        >
          <label className="skills-field">
            <span>Git repository or local folder path</span>
            <input
              type="text"
              required
              placeholder="owner/repo, https://github.com/org/skills.git, or ~/skills/my-skill"
              value={source}
              onChange={(e) => setSource(e.target.value)}
            />
          </label>
          <div className="skills-field-row">
            <label className="skills-field">
              <span>Branch / ref (optional)</span>
              <input type="text" placeholder="main" value={ref} onChange={(e) => setRef(e.target.value)} />
            </label>
            <label className="skills-field">
              <span>Subpath (optional)</span>
              <input type="text" placeholder="skills" value={subpath} onChange={(e) => setSubpath(e.target.value)} />
            </label>
          </div>
          {collections.length > 0 && (
            <label className="skills-field">
              <span>Add to collection (optional)</span>
              <select value={collectionId} onChange={(e) => setCollectionId(e.target.value)}>
                <option value="">Auto / none</option>
                {collections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="skills-field">
            <span>Link into harnesses</span>
            <div className="skills-check-row">
              {SKILL_HARNESS_IDS.map((h) => (
                <label key={h} className="skills-check">
                  <input type="checkbox" checked={harnesses.includes(h)} onChange={() => toggleH(h)} />
                  <span>{HARNESS_META[h].label}</span>
                </label>
              ))}
            </div>
          </div>
          <label className="skills-check">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            <span>Overwrite existing skill if slug already exists</span>
          </label>
          <div className="skills-modal-foot">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn" disabled={saving || !source.trim()}>
              {saving ? "Importing…" : "Import"}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

function NewCollectionDialog({
  skills,
  onClose,
  onSubmit,
}: {
  skills: LocalSkill[];
  onClose: () => void;
  onSubmit: (payload: {
    id: string;
    name: string;
    description?: string;
    color: string;
    skills: string[];
  }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState("blue");
  const [picked, setPicked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const id = slugify(name);
  const toggleSkill = (slug: string) =>
    setPicked((cur) => (cur.includes(slug) ? cur.filter((x) => x !== slug) : [...cur, slug]));

  return (
    <div className="skills-modal-backdrop">
      <button type="button" className="skills-modal-scrim" aria-label="Close dialog" onClick={onClose} />
      <dialog open className="skills-modal" aria-label="New skill collection">
        <div className="skills-modal-head">
          <h3>New collection</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={16} />
          </button>
        </div>
        <form
          className="skills-modal-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!id) return;
            setSaving(true);
            try {
              await onSubmit({
                id,
                name: name.trim(),
                ...(description.trim() ? { description: description.trim() } : {}),
                color,
                skills: picked,
              });
            } finally {
              setSaving(false);
            }
          }}
        >
          <label className="skills-field">
            <span>Collection name</span>
            <input
              type="text"
              required
              placeholder="Frontend Craft"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            {id && <span className="skills-muted skills-mono">id: {id}</span>}
          </label>
          <label className="skills-field">
            <span>Description (optional)</span>
            <input
              type="text"
              placeholder="Reusable skills synced across dev machines"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <div className="skills-field">
            <span>Color</span>
            <div className="skills-color-row">
              {["blue", "purple", "green", "amber", "pink"].map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`skills-color-pick skills-col-dot--${c}${color === c ? " is-active" : ""}`}
                  aria-label={c}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          </div>
          {skills.length > 0 && (
            <div className="skills-field">
              <span>Include skills</span>
              <div className="skills-check-row">
                {skills.map((s) => (
                  <label key={s.slug} className="skills-check">
                    <input type="checkbox" checked={picked.includes(s.slug)} onChange={() => toggleSkill(s.slug)} />
                    <span>{s.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="skills-modal-foot">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn" disabled={saving || !id}>
              {saving ? "Creating…" : "Create collection"}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
