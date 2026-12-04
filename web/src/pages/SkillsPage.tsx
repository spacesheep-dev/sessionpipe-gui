// SPDX-License-Identifier: Apache-2.0
// Owned by: web. First-class Agent Skills & Collections workbench (`/skills`):
// compact hairline list rows, grouping/sorting, multi-select bulk organization,
// collection management, and a container-query responsive inspector with native
// harness switches, cross-device sync matrix, and SKILL.md / Files viewer.
import {
  type LocalSkill,
  type LocalSkillDetail,
  type LocalSkillsSnapshot,
  type MachineSkillItem,
  type MachineSummary,
  SKILL_HARNESS_IDS,
  type SkillCollection,
  type SkillHarnessId,
  type SkillLinkStatus,
} from "@shared/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CopyButton, CopyIconButton, HarnessGlyph, SearchInput, Segmented, Switch } from "../components/bits";
import { ChevronIcon, CloseIcon, NewFolderIcon, PlusIcon, RefreshIcon, ShieldInfoIcon } from "../components/Icons";
import { Markdown } from "../components/Markdown";
import { PageBar } from "../components/PageBar";
import { Select } from "../components/Select";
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

type ViewFilter = "all" | "library" | "adopt" | "scripts" | "conflicts" | "claude-synced";
type GroupMode = "none" | "source" | "collection" | "status";
type SortMode = "name" | "attention" | "devices" | "size";
type InspectorTab = "overview" | "docs" | "files";

const HARNESS_META: Record<SkillHarnessId, { label: string; short: string; native: boolean }> = {
  "claude-code": { label: "Claude Code", short: "Claude", native: false },
  codex: { label: "Codex", short: "Codex", native: true },
  "gemini-cli": { label: "Gemini CLI", short: "Gemini", native: false },
  antigravity: { label: "Antigravity", short: "AGY", native: true },
  cursor: { label: "Cursor", short: "Cursor", native: false },
};

const COLLECTION_COLORS = ["blue", "purple", "green", "amber", "pink"] as const;
const PREF_GROUP_KEY = "sessionpipe-gui.skills.group";
const PREF_SORT_KEY = "sessionpipe-gui.skills.sort";

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key) as T | null;
    if (v && allowed.includes(v)) return v;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function writePref(key: string, val: string) {
  try {
    localStorage.setItem(key, val);
  } catch {
    // ignore storage errors
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "");
}

function shortenPath(p: string): string {
  return p
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^[A-Z]:\\Users\\[^\\]+/i, "~");
}

function slugifyId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function linkStatusOf(skill: LocalSkill, h: SkillHarnessId): SkillLinkStatus | undefined {
  return skill.links.find((l) => l.harness === h);
}

function isHarnessActive(status?: SkillLinkStatus["status"]): boolean {
  return status === "linked" || status === "native" || status === "copied";
}

function needsAdopt(skill: LocalSkill): boolean {
  return !skill.canonicalPath && (skill.source === "discovered" || skill.source === "claude-synced");
}

function hasConflict(skill: LocalSkill): boolean {
  return skill.links.some((l) => l.status === "conflict");
}

function remoteSkillFor(machine: MachineSummary, slug: string): MachineSkillItem | undefined {
  return machine.control?.skills?.items.find((i) => i.slug === slug);
}

function machineSyncState(
  machine: MachineSummary,
  skill: LocalSkill,
): { kind: "synced" | "drifted" | "missing" | "unsupported"; label: string; item?: MachineSkillItem } {
  if (!machine.control?.skills) return { kind: "unsupported", label: "Update CLI" };
  const item = remoteSkillFor(machine, skill.slug);
  if (!item) return { kind: "missing", label: "Not installed" };
  if (item.hash === skill.hash) return { kind: "synced", label: "Synced", item };
  return { kind: "drifted", label: "Outdated", item };
}

function fileRequiresConfirm(file: { path: string; executable: boolean }): boolean {
  if (file.executable) return true;
  const lower = file.path.toLowerCase();
  return !(lower === "skill.md" || lower.startsWith("references/") || lower.startsWith("assets/"));
}

interface SkillGroup {
  id: string;
  label: string;
  color?: string;
  skills: LocalSkill[];
}

export function Skills() {
  const machines = useMachines();

  const [snap, setSnap] = useState<LocalSkillsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; err?: boolean } | null>(null);

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detail, setDetail] = useState<LocalSkillDetail | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");

  const [collectionFilter, setCollectionFilter] = useState<string>("all");
  const [harnessFilter, setHarnessFilter] = useState<string>("");
  const [viewFilter, setViewFilter] = useState<ViewFilter>("all");
  const [groupMode, setGroupMode] = useState<GroupMode>(() =>
    readPref<GroupMode>(PREF_GROUP_KEY, ["none", "source", "collection", "status"], "none"),
  );
  const [sortMode, setSortMode] = useState<SortMode>(() =>
    readPref<SortMode>(PREF_SORT_KEY, ["name", "attention", "devices", "size"], "name"),
  );
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");

  // Multi-select state for bulk actions
  const [checkedSlugs, setCheckedSlugs] = useState<Set<string>>(() => new Set());
  const lastClickedSlug = useRef<string | null>(null);

  // Modals & confirmations
  const [addOpen, setAddOpen] = useState(false);
  const [colModal, setColModal] = useState<{ mode: "create" } | { mode: "edit"; col: SkillCollection } | null>(null);
  const [removeStep, setRemoveStep] = useState<{ slug: string; force: boolean } | null>(null);
  const [confirmDeleteCol, setConfirmDeleteCol] = useState<string | null>(null);

  const pairedMachines = useMemo(
    () =>
      machines
        .filter((m) => !!m.control)
        .sort((a, b) => Number(!!b.control?.online) - Number(!!a.control?.online) || a.name.localeCompare(b.name)),
    [machines],
  );

  const onlineSkillMachines = useMemo(
    () => pairedMachines.filter((m) => m.control?.online && m.control?.skills),
    [pairedMachines],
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

  useEffect(() => {
    setRemoveStep(null);
  }, [selectedSlug]);

  const counts = useMemo(() => {
    const all = snap?.skills ?? [];
    return {
      total: all.length,
      library: all.filter((s) => !!s.canonicalPath).length,
      adopt: all.filter(needsAdopt).length,
      scripts: all.filter((s) => s.hasScripts).length,
      conflicts: all.filter(hasConflict).length,
      claudeSynced: all.filter((s) => s.source === "claude-synced").length,
    };
  }, [snap]);

  const collectionById = useMemo(() => {
    const m = new Map<string, SkillCollection>();
    for (const c of snap?.collections ?? []) m.set(c.id, c);
    return m;
  }, [snap]);

  const filteredSkills = useMemo(() => {
    if (!snap) return [];
    const q = query.trim().toLowerCase();
    const list = snap.skills.filter((s) => {
      if (collectionFilter !== "all" && !s.collections.includes(collectionFilter)) return false;
      if (harnessFilter && !s.harnesses.includes(harnessFilter as SkillHarnessId)) return false;
      if (viewFilter === "library" && !s.canonicalPath) return false;
      if (viewFilter === "adopt" && !needsAdopt(s)) return false;
      if (viewFilter === "scripts" && !s.hasScripts) return false;
      if (viewFilter === "conflicts" && !hasConflict(s)) return false;
      if (viewFilter === "claude-synced" && s.source !== "claude-synced") return false;
      if (q) {
        const hay = `${s.slug} ${s.name} ${s.description} ${s.collections.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const syncedCount = (s: LocalSkill) =>
      pairedMachines.filter((m) => machineSyncState(m, s).kind === "synced").length;
    const attentionScore = (s: LocalSkill) =>
      (hasConflict(s) ? 4 : 0) +
      (pairedMachines.some((m) => machineSyncState(m, s).kind === "drifted") ? 3 : 0) +
      (needsAdopt(s) ? 2 : 0) +
      (s.hasScripts ? 1 : 0);

    return [...list].sort((a, b) => {
      if (sortMode === "attention") {
        const d = attentionScore(b) - attentionScore(a);
        if (d !== 0) return d;
      } else if (sortMode === "devices") {
        const d = syncedCount(b) - syncedCount(a);
        if (d !== 0) return d;
      } else if (sortMode === "size") {
        const d = b.totalBytes - a.totalBytes;
        if (d !== 0) return d;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
  }, [snap, collectionFilter, harnessFilter, viewFilter, query, sortMode, pairedMachines]);

  const groupedSkills = useMemo<SkillGroup[]>(() => {
    if (groupMode === "none") return [{ id: "all", label: "", skills: filteredSkills }];

    if (groupMode === "source") {
      const managed: SkillGroup = { id: "source:managed", label: "Library", skills: [] };
      const symlink: SkillGroup = { id: "source:symlink", label: "Linked folders", skills: [] };
      const discovered: SkillGroup = { id: "source:discovered", label: "Needs adopt", skills: [] };
      const claudeSynced: SkillGroup = { id: "source:claude-synced", label: "Claude synced", skills: [] };
      for (const s of filteredSkills) {
        if (s.source === "managed") managed.skills.push(s);
        else if (s.source === "symlink") symlink.skills.push(s);
        else if (s.source === "claude-synced") claudeSynced.skills.push(s);
        else discovered.skills.push(s);
      }
      return [managed, symlink, discovered, claudeSynced].filter((g) => g.skills.length > 0);
    }

    if (groupMode === "status") {
      const attn: LocalSkill[] = [];
      const ready: LocalSkill[] = [];
      for (const s of filteredSkills) {
        if (hasConflict(s) || needsAdopt(s) || pairedMachines.some((m) => machineSyncState(m, s).kind === "drifted")) {
          attn.push(s);
        } else {
          ready.push(s);
        }
      }
      const out: SkillGroup[] = [];
      if (attn.length) out.push({ id: "status:attention", label: "Needs attention", skills: attn });
      if (ready.length) out.push({ id: "status:ready", label: "Ready", skills: ready });
      return out;
    }

    // Group by collection
    const byCol = new Map<string, SkillGroup>();
    for (const c of snap?.collections ?? []) {
      byCol.set(c.id, { id: `col:${c.id}`, label: c.name, color: c.color, skills: [] });
    }
    const uncat: LocalSkill[] = [];
    for (const s of filteredSkills) {
      if (s.collections.length === 0) {
        uncat.push(s);
      } else {
        let placed = false;
        for (const cid of s.collections) {
          const g = byCol.get(cid);
          if (g) {
            g.skills.push(s);
            placed = true;
          }
        }
        if (!placed) uncat.push(s);
      }
    }
    const out = [...byCol.values()].filter((g) => g.skills.length > 0);
    if (uncat.length) out.push({ id: "col:none", label: "Uncategorized", skills: uncat });
    return out;
  }, [filteredSkills, groupMode, snap, pairedMachines]);

  const activeSkill = useMemo(
    () =>
      filteredSkills.find((s) => s.slug === selectedSlug) ??
      snap?.skills.find((s) => s.slug === selectedSlug) ??
      filteredSkills[0] ??
      null,
    [filteredSkills, snap, selectedSlug],
  );

  // Keyboard navigation (↑/↓ or j/k, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (addOpen || colModal) {
        if (e.key === "Escape") {
          setAddOpen(false);
          setColModal(null);
        }
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }
      if (e.key === "Escape") {
        if (checkedSlugs.size > 0) setCheckedSlugs(new Set());
        else if (drawerOpen) setDrawerOpen(false);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "j") {
        if (filteredSkills.length === 0) return;
        e.preventDefault();
        const idx = filteredSkills.findIndex((s) => s.slug === activeSkill?.slug);
        const next = filteredSkills[Math.min(filteredSkills.length - 1, idx + 1)];
        if (next) setSelectedSlug(next.slug);
      } else if (e.key === "ArrowUp" || e.key === "k") {
        if (filteredSkills.length === 0) return;
        e.preventDefault();
        const idx = filteredSkills.findIndex((s) => s.slug === activeSkill?.slug);
        const prev = filteredSkills[Math.max(0, idx - 1)];
        if (prev) setSelectedSlug(prev.slug);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [addOpen, colModal, checkedSlugs.size, drawerOpen, filteredSkills, activeSkill?.slug]);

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
      setCheckedSlugs((prev) => {
        if (!prev.has(slug)) return prev;
        const copy = new Set(prev);
        copy.delete(slug);
        return copy;
      });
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
    const existing = linkStatusOf(skill, h);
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
          ? `Demo: "${skill.slug}" contains scripts — on a real machine this prompts for passkey confirm before installing on ${machine.name}.`
          : `Demo: Queued "${skill.slug}" (${skill.hash.slice(0, 8)}) for ${machine.name}.`,
      );
      return;
    }
    const existing = remoteSkillFor(machine, skill.slug);
    setBusy(`push:${id}:${skill.slug}`);
    setNotice(null);
    try {
      await pushSkillToMachine(id, skill.slug, {
        overwrite: !!existing,
        onTap: () => showNotice(`Approve with your passkey to install "${skill.slug}" on ${machine.name}…`),
      });
      showNotice(`Queued "${skill.slug}" for ${machine.name}.`);
    } catch (e) {
      showNotice((e as Error).message, true);
    } finally {
      setBusy(null);
    }
  };

  // Multi-select helpers
  const toggleCheck = (slug: string, shiftKey: boolean) => {
    setCheckedSlugs((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastClickedSlug.current) {
        const slugs = filteredSkills.map((s) => s.slug);
        const a = slugs.indexOf(lastClickedSlug.current);
        const b = slugs.indexOf(slug);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          for (let i = lo; i <= hi; i++) next.add(slugs[i]!);
          return next;
        }
      }
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
    lastClickedSlug.current = slug;
  };

  const selectedSkills = useMemo(() => {
    if (checkedSlugs.size === 0 || !snap) return [];
    return snap.skills.filter((s) => checkedSlugs.has(s.slug));
  }, [checkedSlugs, snap]);

  const bulkAdoptCandidates = useMemo(() => selectedSkills.filter(needsAdopt), [selectedSkills]);

  const handleBulkAdopt = async (targets: LocalSkill[]) => {
    if (targets.length === 0) return;
    setNotice(null);
    let done = 0;
    let failed = 0;
    let latest: LocalSkillsSnapshot | null = null;
    for (const s of targets) {
      setBusy(`Adopting ${done + 1}/${targets.length}…`);
      try {
        latest = await adoptLocalSkill(s.slug);
        done++;
      } catch {
        failed++;
      }
    }
    if (latest) setSnap(latest);
    setBusy(null);
    setCheckedSlugs(new Set());
    showNotice(
      failed === 0
        ? `Adopted ${done} ${done === 1 ? "skill" : "skills"} into ~/.agents/skills.`
        : `Adopted ${done} skills (${failed} failed).`,
      failed > 0 && done === 0,
    );
  };

  const handleBulkAssignCollection = async (colId: string) => {
    if (!colId) return;
    const col = collectionById.get(colId);
    if (!col) return;
    const merged = [...new Set([...col.skills, ...selectedSkills.map((s) => s.slug)])];
    await runMutation(
      `bulk-col:${col.id}`,
      () =>
        upsertCollection({
          id: col.id,
          name: col.name,
          description: col.description,
          color: col.color,
          skills: merged,
        }),
      `Added ${selectedSkills.length} ${selectedSkills.length === 1 ? "skill" : "skills"} to ${col.name}.`,
    );
    setCheckedSlugs(new Set());
  };

  const handleBulkLinkHarness = async (h: string) => {
    if (!h) return;
    const harness = h as SkillHarnessId;
    const targets = selectedSkills.filter((s) => !!s.canonicalPath);
    if (targets.length === 0) {
      showNotice("Adopt selected skills into the library before linking to a harness.", true);
      return;
    }
    let done = 0;
    let latest: LocalSkillsSnapshot | null = null;
    for (const s of targets) {
      setBusy(`Linking ${done + 1}/${targets.length}…`);
      try {
        latest = await linkLocalSkill(s.slug, [harness], false);
        done++;
      } catch {
        // leave conflicting entries untouched
      }
    }
    if (latest) setSnap(latest);
    setBusy(null);
    setCheckedSlugs(new Set());
    showNotice(`Linked ${done} of ${targets.length} skills into ${HARNESS_META[harness].label}.`);
  };

  const handleBulkPushMachine = async (machineId: string, targets: LocalSkill[]) => {
    if (!machineId) return;
    const machine = pairedMachines.find((m) => m.control?.machineId === machineId);
    if (!machine) return;
    const canonical = targets.filter((s) => !!s.canonicalPath);
    const promptOnly = canonical.filter((s) => !s.hasScripts);
    const scriptCount = canonical.length - promptOnly.length;
    if (promptOnly.length === 0) {
      showNotice(
        scriptCount > 0
          ? `${scriptCount} selected ${scriptCount === 1 ? "skill contains" : "skills contain"} scripts and must be pushed individually with passkey confirm.`
          : "Only library skills can be pushed to a remote device.",
        true,
      );
      return;
    }
    if (snap?.demo) {
      showNotice(
        `Demo: Queued ${promptOnly.length} ${promptOnly.length === 1 ? "skill" : "skills"} for ${machine.name}${scriptCount > 0 ? ` (${scriptCount} with scripts skipped for passkey confirm)` : ""}.`,
      );
      setCheckedSlugs(new Set());
      return;
    }
    let done = 0;
    for (const s of promptOnly) {
      setBusy(`Pushing ${done + 1}/${promptOnly.length}…`);
      try {
        await pushSkillToMachine(machineId, s.slug, { overwrite: !!remoteSkillFor(machine, s.slug) });
        done++;
      } catch {
        // continue remaining
      }
    }
    setBusy(null);
    setCheckedSlugs(new Set());
    showNotice(
      `Queued ${done} ${done === 1 ? "skill" : "skills"} for ${machine.name}${scriptCount > 0 ? ` (${scriptCount} with scripts require individual passkey confirm)` : ""}.`,
    );
  };

  const activeCollection =
    collectionFilter !== "all" ? (snap?.collections.find((c) => c.id === collectionFilter) ?? null) : null;

  const toggleGroupCollapsed = (id: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectGroupSlugs = (skills: LocalSkill[]) => {
    setCheckedSlugs((prev) => {
      const next = new Set(prev);
      const allIn = skills.every((s) => next.has(s.slug));
      for (const s of skills) {
        if (allIn) next.delete(s.slug);
        else next.add(s.slug);
      }
      return next;
    });
  };

  const allVisibleChecked = filteredSkills.length > 0 && filteredSkills.every((s) => checkedSlugs.has(s.slug));

  const metaText = useMemo(() => {
    if (!snap) return undefined;
    const parts = [`${counts.total} ${counts.total === 1 ? "skill" : "skills"}`];
    if (counts.adopt > 0) parts.push(`${counts.adopt} to adopt`);
    if (counts.conflicts > 0) parts.push(`${counts.conflicts} ${counts.conflicts === 1 ? "conflict" : "conflicts"}`);
    return parts.join(" · ");
  }, [snap, counts]);

  const busyStatusText = busy?.endsWith("…") ? busy : null;

  return (
    <div className="page skills-page">
      <PageBar
        title="Skills"
        meta={metaText}
        tools={
          snap?.available ? (
            <SearchInput value={query} onChange={setQuery} placeholder="Search skills" label="Search skills" />
          ) : undefined
        }
        actions={
          <div className="skills-bar-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void load()}
              disabled={loading || !!busy}
              aria-label="Refresh skills"
              title="Refresh skills"
            >
              <RefreshIcon size={16} />
            </button>
            {snap?.available && (
              <>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm skills-col-btn"
                  onClick={() => setColModal({ mode: "create" })}
                  disabled={!!busy}
                  aria-label="Collection"
                  title="New collection"
                >
                  <NewFolderIcon size={14} />
                  <span className="skills-btn-label">Collection</span>
                </button>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => setAddOpen(true)}
                  disabled={!!busy}
                >
                  <PlusIcon size={13} />
                  <span>
                    Add<span className="skills-btn-label"> skill</span>
                  </span>
                </button>
              </>
            )}
          </div>
        }
      />

      {!snap && !loading && (
        <div className="skills-empty-wrap">
          <div className="skills-empty">
            <p>
              Local skills management is available when opening <code>sessionpipe-gui</code> directly on this computer.
            </p>
            {pairedMachines.some((m) => m.control?.skills) && (
              <p className="skills-muted">
                Paired machines reporting skills:{" "}
                {pairedMachines
                  .filter((m) => m.control?.skills)
                  .map((m) => `${m.name} (${m.control?.skills?.items.length ?? 0})`)
                  .join(", ")}
                .
              </p>
            )}
          </div>
        </div>
      )}

      {snap?.available && (
        <>
          {/* Quiet single-row organization bar: Collections tabs + Group / Sort */}
          <div className="skills-subbar">
            <div className="skills-col-tabs" role="tablist" aria-label="Skill collections">
              <button
                type="button"
                role="tab"
                aria-selected={collectionFilter === "all"}
                className={`skills-col-tab${collectionFilter === "all" ? " is-active" : ""}`}
                onClick={() => {
                  setCollectionFilter("all");
                  setConfirmDeleteCol(null);
                }}
              >
                <span>All</span>
                <span className="skills-tab-count">{counts.total}</span>
              </button>
              {snap.collections.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="tab"
                  aria-selected={collectionFilter === c.id}
                  className={`skills-col-tab${collectionFilter === c.id ? " is-active" : ""}`}
                  onClick={() => {
                    setCollectionFilter(c.id);
                    setConfirmDeleteCol(null);
                  }}
                >
                  <span className={`skills-dot skills-dot--${c.color ?? "default"}`} />
                  <span>{c.name}</span>
                  {c.source.kind === "git" && <span className="skills-tab-tag">git</span>}
                  <span className="skills-tab-count">{c.skills.length}</span>
                </button>
              ))}
              {snap.collections.length === 0 && (
                <button type="button" className="skills-col-hint" onClick={() => setColModal({ mode: "create" })}>
                  + Organize into collections
                </button>
              )}
            </div>

            <div className="skills-org-controls">
              <Select<ViewFilter>
                value={viewFilter}
                onChange={setViewFilter}
                aria-label="Filter by status"
                className={`chipsel ${viewFilter !== "all" ? "chipsel-on" : ""}`}
                options={[
                  { value: "all", label: "All views" },
                  { value: "library", label: `Library (${counts.library})` },
                  { value: "adopt", label: `Needs adopt (${counts.adopt})` },
                  { value: "scripts", label: `Scripts (${counts.scripts})` },
                  ...(counts.conflicts > 0
                    ? [{ value: "conflicts" as const, label: `Conflicts (${counts.conflicts})` }]
                    : []),
                  ...(counts.claudeSynced > 0
                    ? [{ value: "claude-synced" as const, label: `Claude synced (${counts.claudeSynced})` }]
                    : []),
                ]}
              />
              <Select<string>
                value={harnessFilter}
                onChange={setHarnessFilter}
                aria-label="Filter by harness"
                className={`chipsel ${harnessFilter ? "chipsel-on" : ""}`}
                options={[
                  { value: "", label: "All harnesses" },
                  ...SKILL_HARNESS_IDS.map((h) => ({
                    value: h,
                    label: HARNESS_META[h].label,
                    icon: <HarnessGlyph name={h} size="sm" decorative />,
                  })),
                ]}
              />
              <Select<GroupMode>
                value={groupMode}
                onChange={(v) => {
                  setGroupMode(v);
                  writePref(PREF_GROUP_KEY, v);
                }}
                aria-label="Group skills"
                align="end"
                className={`chipsel ${groupMode !== "none" ? "chipsel-on" : ""}`}
                options={[
                  { value: "none", label: "Group: None" },
                  { value: "source", label: "Group: Source" },
                  { value: "collection", label: "Group: Collection" },
                  { value: "status", label: "Group: Status" },
                ]}
              />
              <Select<SortMode>
                value={sortMode}
                onChange={(v) => {
                  setSortMode(v);
                  writePref(PREF_SORT_KEY, v);
                }}
                aria-label="Sort skills"
                align="end"
                className={`chipsel ${sortMode !== "name" ? "chipsel-on" : ""}`}
                options={[
                  { value: "name", label: "Sort: Name" },
                  { value: "attention", label: "Sort: Needs attention" },
                  { value: "devices", label: "Sort: Devices" },
                  { value: "size", label: "Sort: Size" },
                ]}
              />
            </div>
          </div>

          {activeCollection && (
            <div className="skills-col-strip">
              <div className="skills-col-strip-info">
                <span className={`skills-dot skills-dot--${activeCollection.color ?? "default"}`} />
                <strong>{activeCollection.name}</strong>
                {activeCollection.description && <span className="skills-muted">{activeCollection.description}</span>}
                {activeCollection.source.kind === "git" && (
                  <span className="skills-mono skills-muted">
                    {activeCollection.source.repo}
                    {activeCollection.source.commit ? ` @ ${activeCollection.source.commit.slice(0, 7)}` : ""}
                  </span>
                )}
              </div>
              <div className="skills-col-strip-actions">
                {activeCollection.source.kind === "git" && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={!!busy}
                    onClick={() =>
                      void runMutation(
                        `sync:${activeCollection.id}`,
                        () => syncCollection(activeCollection.id, false),
                        `Synced "${activeCollection.name}" from Git.`,
                      )
                    }
                  >
                    Sync Git
                  </button>
                )}
                {onlineSkillMachines.length > 0 && filteredSkills.length > 0 && (
                  <Select<string>
                    value=""
                    onChange={(mId) => void handleBulkPushMachine(mId, filteredSkills)}
                    aria-label="Push collection to device"
                    className="chipsel"
                    options={[
                      { value: "", label: "Push collection…" },
                      ...onlineSkillMachines.map((m) => ({
                        value: m.control!.machineId,
                        label: `Push to ${m.name}`,
                      })),
                    ]}
                  />
                )}
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={!!busy}
                  onClick={() => setColModal({ mode: "edit", col: activeCollection })}
                >
                  Edit
                </button>
                {confirmDeleteCol === activeCollection.id ? (
                  <>
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={!!busy}
                      onClick={() => {
                        const id = activeCollection.id;
                        const name = activeCollection.name;
                        setCollectionFilter("all");
                        setConfirmDeleteCol(null);
                        void runMutation(`delcol:${id}`, () => deleteCollection(id), `Deleted collection "${name}".`);
                      }}
                    >
                      Confirm delete
                    </button>
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirmDeleteCol(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    disabled={!!busy}
                    onClick={() => setConfirmDeleteCol(activeCollection.id)}
                  >
                    Delete
                  </button>
                )}
              </div>
            </div>
          )}

          {(notice || busyStatusText) && (
            <div className={`skills-notice${notice?.err ? " is-err" : ""}`} role="status">
              <span>{busyStatusText ?? notice?.text}</span>
              {notice && !busyStatusText && (
                <button type="button" className="icon-btn" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
                  <CloseIcon size={14} />
                </button>
              )}
            </div>
          )}

          {/* Container-query adaptive 2-pane workbench */}
          <div className={`skills-workspace${drawerOpen ? " has-drawer" : ""}`}>
            <section className="skills-list-pane" aria-label="Skills list">
              {/* Selection / Bulk actions bar */}
              {checkedSlugs.size > 0 ? (
                <section className="skills-bulk-bar" aria-label="Bulk actions">
                  <label className="skills-bulk-all">
                    <input
                      type="checkbox"
                      checked={allVisibleChecked}
                      onChange={() => {
                        if (allVisibleChecked) setCheckedSlugs(new Set());
                        else setCheckedSlugs(new Set(filteredSkills.map((s) => s.slug)));
                      }}
                    />
                    <span>{checkedSlugs.size} selected</span>
                  </label>
                  <div className="skills-bulk-actions">
                    {bulkAdoptCandidates.length > 0 && (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        disabled={!!busy}
                        onClick={() => void handleBulkAdopt(bulkAdoptCandidates)}
                      >
                        Adopt ({bulkAdoptCandidates.length})
                      </button>
                    )}
                    {snap.collections.length > 0 && (
                      <Select<string>
                        value=""
                        onChange={(cid) => void handleBulkAssignCollection(cid)}
                        aria-label="Add selected to collection"
                        className="chipsel"
                        options={[
                          { value: "", label: "Add to collection…" },
                          ...snap.collections.map((c) => ({ value: c.id, label: c.name })),
                        ]}
                      />
                    )}
                    <Select<string>
                      value=""
                      onChange={(h) => void handleBulkLinkHarness(h)}
                      aria-label="Link selected to harness"
                      className="chipsel"
                      options={[
                        { value: "", label: "Link harness…" },
                        ...SKILL_HARNESS_IDS.filter((h) => !HARNESS_META[h].native).map((h) => ({
                          value: h,
                          label: HARNESS_META[h].label,
                          icon: <HarnessGlyph name={h} size="sm" decorative />,
                        })),
                      ]}
                    />
                    {onlineSkillMachines.length > 0 && (
                      <Select<string>
                        value=""
                        onChange={(mId) => void handleBulkPushMachine(mId, selectedSkills)}
                        aria-label="Push selected to device"
                        className="chipsel"
                        options={[
                          { value: "", label: "Push to device…" },
                          ...onlineSkillMachines.map((m) => ({
                            value: m.control!.machineId,
                            label: m.name,
                          })),
                        ]}
                      />
                    )}
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCheckedSlugs(new Set())}>
                      Clear
                    </button>
                  </div>
                </section>
              ) : (
                filteredSkills.length > 0 && (
                  <div className="skills-list-head">
                    <label className="skills-select-all" title="Select all visible skills">
                      <input
                        type="checkbox"
                        checked={false}
                        onChange={() => setCheckedSlugs(new Set(filteredSkills.map((s) => s.slug)))}
                      />
                      <span>
                        {filteredSkills.length === counts.total
                          ? `${filteredSkills.length} skills`
                          : `${filteredSkills.length} of ${counts.total}`}
                      </span>
                    </label>
                    {viewFilter === "adopt" && filteredSkills.length > 1 && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={!!busy}
                        onClick={() => void handleBulkAdopt(filteredSkills)}
                      >
                        Adopt all ({filteredSkills.length})
                      </button>
                    )}
                    {(viewFilter !== "all" || harnessFilter || collectionFilter !== "all" || query) && (
                      <button
                        type="button"
                        className="skills-clear-filters"
                        onClick={() => {
                          setViewFilter("all");
                          setHarnessFilter("");
                          setCollectionFilter("all");
                          setQuery("");
                        }}
                      >
                        Reset filters
                      </button>
                    )}
                  </div>
                )
              )}

              <div className="skills-list-scroll">
                {filteredSkills.length === 0 ? (
                  <div className="skills-empty">
                    <p>No skills match the current filter.</p>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => {
                        setCollectionFilter("all");
                        setHarnessFilter("");
                        setViewFilter("all");
                        setQuery("");
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                ) : (
                  groupedSkills.map((group) => {
                    const isCollapsed = collapsedGroups.has(group.id);
                    const groupAllChecked =
                      group.skills.length > 0 && group.skills.every((s) => checkedSlugs.has(s.slug));
                    return (
                      <div key={group.id} className="skills-group">
                        {groupMode !== "none" && (
                          <div className="skills-group-head">
                            <button
                              type="button"
                              className="skills-group-toggle"
                              aria-expanded={!isCollapsed}
                              onClick={() => toggleGroupCollapsed(group.id)}
                            >
                              <ChevronIcon direction={isCollapsed ? "right" : "down"} size={12} />
                              {group.color && <span className={`skills-dot skills-dot--${group.color}`} />}
                              <span>{group.label}</span>
                              <span className="skills-group-count">{group.skills.length}</span>
                            </button>
                            <button
                              type="button"
                              className="skills-group-select"
                              onClick={() => selectGroupSlugs(group.skills)}
                            >
                              {groupAllChecked ? "Deselect" : "Select"}
                            </button>
                          </div>
                        )}

                        {!isCollapsed && (
                          <ul className="skills-rows">
                            {group.skills.map((skill) => {
                              const selected = activeSkill?.slug === skill.slug;
                              const checked = checkedSlugs.has(skill.slug);
                              const conflict = hasConflict(skill);
                              const adoptable = needsAdopt(skill);
                              const showSlug = skill.slug.toLowerCase() !== skill.name.trim().toLowerCase();
                              const syncedMachines = pairedMachines.filter(
                                (m) => machineSyncState(m, skill).kind === "synced",
                              ).length;
                              const driftedMachines = pairedMachines.filter(
                                (m) => machineSyncState(m, skill).kind === "drifted",
                              ).length;

                              return (
                                <li
                                  key={`${group.id}:${skill.slug}`}
                                  className={`skill-row${selected ? " is-selected" : ""}${checked ? " is-checked" : ""}`}
                                  aria-current={selected ? "true" : undefined}
                                >
                                  <label className="skill-row-check" aria-label={`Select ${skill.name}`}>
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => {}}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleCheck(skill.slug, e.shiftKey);
                                      }}
                                    />
                                  </label>

                                  <button
                                    type="button"
                                    className="skill-row-main"
                                    onClick={() => {
                                      setSelectedSlug(skill.slug);
                                      setDrawerOpen(true);
                                    }}
                                  >
                                    <span className="skill-row-grid">
                                      <span className="skill-row-body">
                                        <span className="skill-row-top">
                                          <span className="skill-row-name">{skill.name}</span>
                                          {showSlug && <span className="skill-row-slug skills-mono">{skill.slug}</span>}
                                          {skill.collections.map((cid) => {
                                            const c = collectionById.get(cid);
                                            if (!c) return null;
                                            return (
                                              <span
                                                key={cid}
                                                className={`skills-dot skills-dot--${c.color ?? "default"}`}
                                                title={c.name}
                                              />
                                            );
                                          })}
                                          {conflict && <span className="skill-flag skill-flag--err">conflict</span>}
                                          {driftedMachines > 0 && (
                                            <span className="skill-flag skill-flag--scripts">outdated</span>
                                          )}
                                          {skill.hasScripts && (
                                            <span
                                              className="skill-flag skill-flag--scripts"
                                              title="Contains scripts or runnable files (passkey confirm on remote push)"
                                            >
                                              <ShieldInfoIcon size={11} />
                                              scripts
                                            </span>
                                          )}
                                          {adoptable && <span className="skill-flag">adopt</span>}
                                          {skill.source === "symlink" && <span className="skill-flag">symlink</span>}
                                        </span>
                                        {skill.description && (
                                          <span className="skill-row-desc">{skill.description}</span>
                                        )}
                                      </span>

                                      <span className="skill-row-trail" aria-hidden="true">
                                        <span className="skill-glyphs">
                                          {SKILL_HARNESS_IDS.map((h) => {
                                            const st = linkStatusOf(skill, h)?.status;
                                            const on = isHarnessActive(st);
                                            const isConf = st === "conflict";
                                            return (
                                              <span
                                                key={h}
                                                className={`skill-glyph${on ? " is-on" : ""}${isConf ? " is-conflict" : ""}`}
                                                title={`${HARNESS_META[h].label}: ${st ?? "not linked"}`}
                                              >
                                                <HarnessGlyph name={h} size="sm" decorative />
                                              </span>
                                            );
                                          })}
                                        </span>
                                        {pairedMachines.length > 0 && (
                                          <span
                                            className={`skill-dev-count${driftedMachines > 0 ? " is-drifted" : ""}`}
                                            title={
                                              driftedMachines > 0
                                                ? `${driftedMachines} paired machine(s) outdated`
                                                : `Synced on ${syncedMachines} of ${pairedMachines.length} paired machines`
                                            }
                                          >
                                            {syncedMachines}/{pairedMachines.length}
                                          </span>
                                        )}
                                      </span>
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Scrim for narrow-container slide-over inspector */}
            {drawerOpen && (
              <button
                type="button"
                className="skills-drawer-scrim"
                aria-label="Close inspector"
                onClick={() => setDrawerOpen(false)}
              />
            )}

            {/* Native Get Info Inspector */}
            <aside className={`skills-inspector${drawerOpen ? " is-open" : ""}`} aria-label="Skill inspector">
              {!activeSkill ? (
                <div className="skills-inspector-empty">
                  Select a skill to inspect its harnesses, devices, and files.
                </div>
              ) : (
                <>
                  <header className="skill-insp-header">
                    <div className="skill-insp-title-row">
                      <div className="skill-insp-title">
                        <h2>{activeSkill.name}</h2>
                        <div className="skill-insp-meta skills-mono">
                          {[
                            activeSkill.slug.toLowerCase() !== activeSkill.name.trim().toLowerCase()
                              ? activeSkill.slug
                              : null,
                            activeSkill.hash.slice(0, 8),
                            `${activeSkill.fileCount} ${activeSkill.fileCount === 1 ? "file" : "files"} (${formatBytes(activeSkill.totalBytes)})`,
                            activeSkill.source === "symlink" ? "symlink" : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>

                      <div className="skill-insp-actions">
                        {!activeSkill.canonicalPath && (
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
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
                                {removeStep.force ? "Force remove" : "Confirm"}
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
                        <button
                          type="button"
                          className="icon-btn skill-insp-close"
                          aria-label="Close inspector"
                          onClick={() => setDrawerOpen(false)}
                        >
                          <CloseIcon size={16} />
                        </button>
                      </div>
                    </div>

                    <div className="skill-insp-tabs">
                      <Segmented<InspectorTab>
                        label="Inspector view"
                        value={inspectorTab}
                        onChange={setInspectorTab}
                        options={[
                          { value: "overview", label: "Overview" },
                          { value: "docs", label: "SKILL.md" },
                          { value: "files", label: `Files (${detail?.files.length ?? activeSkill.fileCount})` },
                        ]}
                      />
                    </div>
                  </header>

                  <div className="skill-insp-body">
                    {inspectorTab === "overview" && (
                      <>
                        {activeSkill.description && <p className="skill-insp-desc">{activeSkill.description}</p>}

                        {activeSkill.canonicalPath && (
                          <div className="skill-kv-well">
                            <span className="skill-kv-label">Library</span>
                            <span className="skill-kv-val skills-mono" title={activeSkill.canonicalPath}>
                              {shortenPath(activeSkill.canonicalPath)}
                              {activeSkill.linkedTarget ? ` → ${shortenPath(activeSkill.linkedTarget)}` : ""}
                            </span>
                            <CopyIconButton text={activeSkill.canonicalPath} label="Copy path" />
                          </div>
                        )}

                        {activeSkill.hasScripts && (
                          <div className="skill-scripts-callout">
                            <ShieldInfoIcon size={14} />
                            <span>
                              Contains scripts or runnable files. Remote installs require a fresh passkey confirm on the
                              target device.
                            </span>
                          </div>
                        )}

                        {/* Harnesses on this computer — clean inset grouped list with native Switches */}
                        <section className="skill-insp-section">
                          <div className="skill-section-head">
                            <h3>Harnesses on this computer</h3>
                            <span className="skills-muted skills-mono">{shortenPath(snap.dir)}</span>
                          </div>
                          <div className="skill-inset-list">
                            {SKILL_HARNESS_IDS.map((h) => {
                              const st = linkStatusOf(activeSkill, h);
                              const meta = HARNESS_META[h];
                              const active = isHarnessActive(st?.status);
                              const isNative = st?.status === "native";
                              const isConflict = st?.status === "conflict";
                              return (
                                <div key={h} className="skill-inset-row">
                                  <div className="skill-inset-lead">
                                    <HarnessGlyph name={h} size="sm" decorative />
                                    <span className="skill-inset-name">{meta.label}</span>
                                  </div>
                                  <div className="skill-inset-trail">
                                    <span
                                      className={`skill-inset-state${active ? " is-on" : ""}${isConflict ? " is-conflict" : ""}`}
                                    >
                                      {st?.status ?? "not linked"}
                                    </span>
                                    {isNative ? (
                                      <span className="skill-native-note" title="Reads ~/.agents/skills natively">
                                        auto
                                      </span>
                                    ) : isConflict ? (
                                      <button
                                        type="button"
                                        className="btn btn--ghost btn--sm"
                                        disabled={!!busy}
                                        onClick={() => void handleToggleHarness(activeSkill, h)}
                                      >
                                        Replace
                                      </button>
                                    ) : (
                                      <Switch
                                        on={active}
                                        disabled={!!busy}
                                        label={`${active ? "Unlink" : "Link"} ${activeSkill.name} for ${meta.label}`}
                                        onChange={() => void handleToggleHarness(activeSkill, h)}
                                      />
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </section>

                        {/* Collections membership */}
                        <section className="skill-insp-section">
                          <div className="skill-section-head">
                            <h3>Collections</h3>
                            <button
                              type="button"
                              className="skills-inline-link"
                              onClick={() => setColModal({ mode: "create" })}
                            >
                              + New
                            </button>
                          </div>
                          {snap.collections.length === 0 ? (
                            <p className="skills-muted">
                              No collections yet. Group skills into collections to sync or push them together across
                              devices.
                            </p>
                          ) : (
                            <div className="skill-col-tags">
                              {snap.collections.map((c) => {
                                const member = c.skills.includes(activeSkill.slug);
                                return (
                                  <button
                                    key={c.id}
                                    type="button"
                                    className={`skill-col-tag${member ? " is-on" : ""}`}
                                    disabled={!!busy}
                                    onClick={() => void handleToggleCollectionMembership(c, activeSkill.slug)}
                                  >
                                    <span className={`skills-dot skills-dot--${c.color ?? "default"}`} />
                                    <span>{c.name}</span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </section>

                        {/* Devices × Harnesses sync matrix */}
                        <section className="skill-insp-section">
                          <div className="skill-section-head">
                            <h3>Devices</h3>
                            <span className="skills-muted">
                              {pairedMachines.length} paired {pairedMachines.length === 1 ? "machine" : "machines"}
                            </span>
                          </div>
                          {pairedMachines.length === 0 ? (
                            <p className="skills-muted">
                              Pair another machine with <code>sessionpipe connect</code> to sync skills across devices.
                            </p>
                          ) : (
                            <div className="skill-inset-list">
                              {pairedMachines.map((m) => {
                                const st = machineSyncState(m, activeSkill);
                                const online = !!m.control?.online;
                                const canPush = online && !!m.control?.skills && !!activeSkill.canonicalPath;
                                return (
                                  <div key={m.name} className="skill-inset-row skill-matrix-row">
                                    <div className="skill-inset-lead">
                                      <span className={`skill-lamp${online ? " is-online" : ""}`} />
                                      <span className="skill-inset-name">{m.name}</span>
                                      <span className={`skill-state-text is-${st.kind}`}>{st.label}</span>
                                    </div>
                                    <div className="skill-inset-trail">
                                      {st.item && st.item.harnesses.length > 0 && (
                                        <span className="skill-glyphs" title="Linked harnesses on device">
                                          {st.item.harnesses.map((h) => {
                                            const hMeta = HARNESS_META[h as SkillHarnessId];
                                            return (
                                              <span key={h} className="skill-glyph is-on" title={hMeta?.label ?? h}>
                                                <HarnessGlyph name={h} size="sm" decorative />
                                              </span>
                                            );
                                          })}
                                        </span>
                                      )}
                                      <button
                                        type="button"
                                        className={`btn btn--sm${st.kind === "synced" ? " btn--ghost" : ""}`}
                                        disabled={!canPush || !!busy}
                                        title={
                                          !activeSkill.canonicalPath
                                            ? "Adopt this skill into ~/.agents/skills first"
                                            : !online
                                              ? `${m.name} is offline`
                                              : !m.control?.skills
                                                ? `${m.name} needs sessionpipe 0.21+`
                                                : activeSkill.hasScripts
                                                  ? "Requires passkey confirm (contains scripts)"
                                                  : `Push ${activeSkill.slug} to ${m.name}`
                                        }
                                        onClick={() => void handlePushRemote(activeSkill, m)}
                                      >
                                        {activeSkill.hasScripts && <ShieldInfoIcon size={12} />}
                                        {st.kind === "drifted" ? "Update" : st.kind === "synced" ? "Re-sync" : "Push"}
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </section>
                      </>
                    )}

                    {inspectorTab === "docs" && (
                      <div className="skill-docs-pane">
                        {detail?.skillMd ? (
                          <>
                            <div className="skill-docs-head">
                              <span className="skills-muted skills-mono">SKILL.md</span>
                              <CopyButton text={detail.skillMd} label="Copy" small />
                            </div>
                            <div className="skill-md-box">
                              <Markdown text={stripFrontmatter(detail.skillMd)} />
                            </div>
                          </>
                        ) : (
                          <p className="skills-muted">Loading SKILL.md…</p>
                        )}
                      </div>
                    )}

                    {inspectorTab === "files" && (
                      <div className="skill-inset-list">
                        {(detail?.files ?? []).map((f) => (
                          <div key={f.path} className="skill-inset-row skill-file-row">
                            <span className="skills-mono skill-file-path">{f.path}</span>
                            <span className="skill-inset-trail">
                              {fileRequiresConfirm(f) && (
                                <span className="skill-flag skill-flag--scripts">
                                  <ShieldInfoIcon size={11} />
                                  {f.executable ? "exec" : "confirm"}
                                </span>
                              )}
                              <span className="skills-muted skills-mono">{formatBytes(f.size)}</span>
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </aside>
          </div>
        </>
      )}

      {addOpen && snap && (
        <AddSkillModal
          collections={snap.collections}
          busy={!!busy}
          onClose={() => setAddOpen(false)}
          onSubmit={async (payload) => {
            await runMutation("add-skill", () => addLocalSkill(payload), `Imported skill(s) from ${payload.source}.`);
            setAddOpen(false);
          }}
        />
      )}

      {colModal && (
        <CollectionModal
          initial={colModal.mode === "edit" ? colModal.col : undefined}
          busy={!!busy}
          onClose={() => setColModal(null)}
          onSubmit={async (payload) => {
            await runMutation(
              `col-save:${payload.id}`,
              () => upsertCollection(payload),
              colModal.mode === "edit"
                ? `Updated collection "${payload.name}".`
                : `Created collection "${payload.name}".`,
            );
            setCollectionFilter(payload.id);
            setColModal(null);
          }}
        />
      )}
    </div>
  );
}

function AddSkillModal({
  collections,
  busy,
  onClose,
  onSubmit,
}: {
  collections: SkillCollection[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (body: {
    source: string;
    ref?: string;
    subpath?: string;
    collectionId?: string;
    harnesses?: SkillHarnessId[];
    overwrite?: boolean;
  }) => Promise<void>;
}) {
  const [source, setSource] = useState("");
  const [ref, setRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const [collectionId, setCollectionId] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [harnesses, setHarnesses] = useState<SkillHarnessId[]>([...SKILL_HARNESS_IDS]);

  const toggleHarness = (h: SkillHarnessId) =>
    setHarnesses((cur) => (cur.includes(h) ? cur.filter((x) => x !== h) : [...cur, h]));

  return (
    <div className="skills-modal-backdrop">
      <button type="button" className="skills-modal-scrim" aria-label="Close modal" onClick={onClose} />
      <dialog open className="skills-modal" aria-label="Add skill">
        <div className="skills-modal-head">
          <h3>Add skill or Git repo</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={16} />
          </button>
        </div>
        <form
          className="skills-modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!source.trim()) return;
            void onSubmit({
              source: source.trim(),
              ...(ref.trim() ? { ref: ref.trim() } : {}),
              ...(subpath.trim() ? { subpath: subpath.trim() } : {}),
              ...(collectionId ? { collectionId } : {}),
              harnesses,
              overwrite,
            });
          }}
        >
          <label className="skills-field">
            <span>Git repository or local folder path</span>
            <input
              type="text"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="owner/repo, https://github.com/org/skills.git, or ~/skills/my-skill"
              required
            />
          </label>
          <div className="skills-field-row">
            <label className="skills-field">
              <span>Branch / ref (optional)</span>
              <input type="text" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="main" />
            </label>
            <label className="skills-field">
              <span>Subpath (optional)</span>
              <input type="text" value={subpath} onChange={(e) => setSubpath(e.target.value)} placeholder="skills" />
            </label>
          </div>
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
          <div className="skills-field">
            <span>Link into harnesses</span>
            <div className="skills-check-row">
              {SKILL_HARNESS_IDS.map((h) => (
                <label key={h} className="skills-check">
                  <input type="checkbox" checked={harnesses.includes(h)} onChange={() => toggleHarness(h)} />
                  <span>{HARNESS_META[h].label}</span>
                </label>
              ))}
            </div>
          </div>
          <label className="skills-check">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            <span>Overwrite existing skill in library if slug already exists</span>
          </label>
          <div className="skills-modal-foot">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy || !source.trim()}>
              {busy ? "Importing…" : "Import"}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

function CollectionModal({
  initial,
  busy,
  onClose,
  onSubmit,
}: {
  initial?: SkillCollection;
  busy: boolean;
  onClose: () => void;
  onSubmit: (body: {
    id: string;
    name: string;
    description?: string;
    color: string;
    skills: string[];
  }) => Promise<void>;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [color, setColor] = useState<string>(initial?.color ?? "blue");
  const isEdit = !!initial;

  return (
    <div className="skills-modal-backdrop">
      <button type="button" className="skills-modal-scrim" aria-label="Close modal" onClick={onClose} />
      <dialog open className="skills-modal" aria-label={isEdit ? "Edit collection" : "New collection"}>
        <div className="skills-modal-head">
          <h3>{isEdit ? "Edit collection" : "New collection"}</h3>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <CloseIcon size={16} />
          </button>
        </div>
        <form
          className="skills-modal-form"
          onSubmit={(e) => {
            e.preventDefault();
            const id = initial?.id ?? slugifyId(name);
            if (!id) return;
            void onSubmit({
              id,
              name: name.trim(),
              ...(description.trim() ? { description: description.trim() } : {}),
              color,
              skills: initial?.skills ?? [],
            });
          }}
        >
          <label className="skills-field">
            <span>Name</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Frontend Craft"
              required
            />
          </label>
          <label className="skills-field">
            <span>Description (optional)</span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="UI, animation, and review skills shared across devices"
            />
          </label>
          <div className="skills-field">
            <span>Color</span>
            <div className="skills-color-row">
              {COLLECTION_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={c}
                  className={`skills-color-pick skills-dot--${c}${color === c ? " is-active" : ""}`}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          </div>
          <div className="skills-modal-foot">
            <button type="button" className="btn btn--ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy || !slugifyId(name)}>
              {busy ? "Saving…" : isEdit ? "Save changes" : "Create collection"}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
