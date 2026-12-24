// SPDX-License-Identifier: Apache-2.0
// The Board groups sessions under sticky headers by status (Needs you first),
// by folder and project, or by time. Status and Organized fold Done into its
// own section. Time keeps finished sessions with their families because a day
// of silence makes a session Done. Otherwise the older buckets would be empty.
// Sessions hidden on this device come last (lib/hidden.ts).
//
// The bar filters by machine, agent, label, folder and text. Right-clicking
// empty space opens the view options. A signed start gets a Starting row
// until its first event arrives (STEER-SPEC B.5). In Time it counts in Today.
//
// Keep the list still under the hand (POLISH-PLAN.md §6 #1). While the pointer,
// keyboard cursor or a row menu holds the list, cards update in place. Departing
// rows fade and new ones wait. On release the rows slide into their new sections
// (lib/motion.ts). Explicit filter and grouping changes take effect at once.
// Navigation and jump hints follow the cards left visible after folding.
//
// The listening state names this machine and its hooked agents until the first
// session arrives. If the stream drops, keep the rows and stop their clocks.
import type { ArrangementFolder, ControlActivity, Info, SessionSummary } from "@shared/api";
import { ROUTES, SESSION_STATES, splitKey } from "@shared/api";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBehind, useCatchingUp } from "../account/current";
import {
  ChipSelect,
  CommandWell,
  EmptyState,
  HarnessGlyph,
  Listening,
  SearchInput,
  Segmented,
  Since,
  StateDot,
} from "../components/bits";
import { type MenuList, MoreButton, useContextMenu } from "../components/ContextMenu";
import { type BoardFilter, boardFilterItems, boardFilterSummary, FilterMenu } from "../components/FilterMenu";
import { FolderIcon, folderMenuItems, GroupLamp, PinIcon, PlusSmallIcon, ProjectIcon } from "../components/GroupBits";
import { BOARD_GROUPS, GroupMenu, groupItems } from "../components/GroupMenu";
import { ChevronIcon } from "../components/Icons";
import { LabelChip, useLabelKeys } from "../components/LabelDot";
import { LensChip, LensNote } from "../components/LensChip";
import { NoConnection } from "../components/NoConnection";
import { OfflineLine } from "../components/OfflineLine";
import { BarStatus, PageBar } from "../components/PageBar";
import {
  BesideButton,
  cardHides,
  lensMenu,
  SessionCard,
  setShowCounts,
  useBackgroundMenu,
  useShowCounts,
  useStickyTop,
} from "../components/SessionCard";
import { SessionTree } from "../components/SessionTree";
import { machineHome, tildify } from "../control/folders";
import { useAnswersOut, usePendingStarts } from "../control/hooks";
import { ComposeButton } from "../control/NewSession";
import { aliasHidden, canStartHere, openNewSession, setBoardFilter } from "../control/newSessionState";
import { useStartTitles } from "../control/Starting";
import { cliCommand } from "../control/words";
import {
  bySectionThenRecent,
  needsYouNow,
  useAppState,
  useArrangement,
  useFirstLoad,
  useHideKeys,
  useLabels,
  useSessionTree,
  useStore,
  useStreamDown,
  useUnreadKeys,
} from "../data/hooks";
import type { Store } from "../data/store";
import { agentFound } from "../lib/agents";
import { onArranged, requestFolderPrompt } from "../lib/arrange";
import { foldsAway, sectionOf, waitingIn } from "../lib/delegated";
import { phoneLayout, usePhoneLayout, useRegular } from "../lib/device";
import { useFolded } from "../lib/folded";
import { harnessMark, repoBranch, STATE_HEADING, STATE_HINT, sessionTitle } from "../lib/format";
import { hiddenRows, inItsPlace, isHidden, useHidden } from "../lib/hidden";
import { focusSearch, inPanel, useListNav } from "../lib/keys";
import { type LabelFilter, labelName, labelPasses, labelQuery, requestLabelRename } from "../lib/labels";
import { isUnread, setUnread } from "../lib/marks";
import { calmNextCommit, type Held, useFlip, useHeldOrder, useListHold, usePresence } from "../lib/motion";
import { accountMode, apiFetch } from "../lib/net";
import { groupByProject, type ProjectGroup, projectOf, projectStart } from "../lib/projects";
import { pageBarBottom, useResizeAnchor } from "../lib/resizeAnchor";
import { Link, navigate, searchAll, sessionPath } from "../lib/router";
import { type BoardGroup, type Lens, setMode, setSettings, useAppSettings, useLens } from "../lib/settings";
import { hintFor, useBindingVersion, useShortcut } from "../lib/shortcuts";
import { openSession, openSplit, useSplitKey } from "../lib/split";
import { useToday } from "../lib/time";
import { TIME_SHELF, type TimeBucketId, type TimeGroup, timeGroups, timeSlots } from "../lib/timeBuckets";
import { arrangeTree, type Loud, louder, loudOf, rollUp } from "../lib/tree";
import { NEW_WORDS as N } from "../native/accountWords";
import { useSetupStatus } from "../setup/api";

function setBoardGroup(boardGroup: BoardGroup) {
  calmNextCommit();
  setSettings({ boardGroup });
}

/** Whether a search finds one of a session's agents (their type or what they were asked). */
const agentsMatch = (s: SessionSummary, q: string): boolean => (s.agents ?? []).some((a) => agentFound(a, q));

const matches = (s: SessionSummary, q: string) => {
  if (!q) return true;
  const hay = [
    sessionTitle(s),
    s.cwd,
    repoBranch(s),
    s.machine,
    s.model,
    s.harness,
    s.id,
    s.lastAssistant,
    s.progress?.assistant,
    s.openAttentions.map((a) => a.message).join(" "),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .every((w) => hay.includes(w));
};

/** The board's view options: the page's right-click menu, its "⋯" and (Show done) the
 *  Done header's. Built when a menu opens, from the state of the last render. An `empty`
 *  board has no rows to find, fold, count, label or mark: its menu is how sessions open,
 *  and the mode. */
function viewItems(o: {
  empty: boolean;
  filtered: boolean;
  clear: () => void;
  showDone: boolean;
  setShowDone: (v: boolean) => void;
  boardGroup: BoardGroup;
  beside: boolean;
  lens: Lens;
  simple: boolean;
  counts: boolean;
  /** What the filters show, folded Done rows included, that has news unseen. */
  unread: SessionSummary[];
  markRead: () => void;
}): MenuList {
  const rows = !o.empty;
  return [
    rows && { label: "Find…", action: "search.focus", run: () => void focusSearch() },
    rows && o.filtered && { label: "Clear filters", run: o.clear },
    rows && {
      label: "Group by",
      items: groupItems({ kind: "board", value: o.boardGroup, onChange: setBoardGroup }),
    },
    rows && { label: "New folder…", run: () => requestFolderPrompt({ mode: "create" }) },
    rows &&
      o.boardGroup !== "time" && {
        label: "Show done sessions",
        checked: o.showDone,
        run: () => o.setShowDone(!o.showDone),
      },
    rows && !o.simple && { label: "Show counts", checked: o.counts, run: () => setShowCounts(!o.counts) },
    rows && { label: "Edit labels…", run: () => requestLabelRename() },
    rows && { label: "Mark all as read", disabled: o.unread.length === 0 || undefined, run: o.markRead },
    { sep: true },
    // The phone has no beside: every session opens as its page, so there is nothing to choose.
    !phoneLayout() && {
      label: "Open sessions",
      items: [
        { label: "Beside", radio: true, checked: o.beside, run: () => setSettings({ openSessions: "beside" }) },
        { label: "As a page", radio: true, checked: !o.beside, run: () => setSettings({ openSessions: "page" }) },
      ],
    },
    ...(rows ? lensMenu(o.lens, o.simple) : []),
    { sep: true },
    {
      label: "Mode",
      items: [
        { label: "Simple", radio: true, checked: o.simple, run: () => setMode("simple") },
        { label: "Advanced", radio: true, checked: !o.simple, run: () => setMode("advanced") },
      ],
    },
  ];
}

/** Done stays open or folded across a visit to a session and back (Mail keeps it). */
let doneOpen = false;
/** Hidden stays open or folded too, and across reloads on this device. */
const HIDDEN_OPEN_KEY = "sessionpipe-gui.board.hiddenOpen";
let hiddenOpen = (() => {
  try {
    return localStorage.getItem(HIDDEN_OPEN_KEY) === "1";
  } catch {
    return false;
  }
})();
/** The once-only line under the first row ever seen on this device. */
const FIRST_ROW_KEY = "sessionpipe-gui.board.firstRow";
const firstRowSeen = () => {
  try {
    return localStorage.getItem(FIRST_ROW_KEY) === "1";
  } catch {
    return true;
  }
};
const markFirstRow = () => {
  try {
    localStorage.setItem(FIRST_ROW_KEY, "1");
  } catch {
    // a private window: it may say it again
  }
};
/** The empty state's exit before the first row comes in (POLISH-PLAN.md §3.3). */
const EMPTY_EXIT_MS = 160;

export function Board() {
  const store = useStore();
  const tree = useSessionTree();
  const { all } = tree;
  const { snapshotAt, marks } = useAppState();
  const firstLoad = useFirstLoad();
  // An account reading its history: the board it has stays as it is until the history is in.
  const behind = useBehind();
  const catchingUp = useCatchingUp();
  const [q, setQ] = useState("");
  const [machine, setMachine] = useState("");
  const [harness, setHarness] = useState("");
  const [label, setLabelFilter] = useState<LabelFilter>("");
  const [folder, setFolder] = useState("");
  const labels = useLabels();
  const lq = useMemo(() => labelQuery(labels, q), [labels, q]);
  const [showDone, setShowDoneState] = useState(doneOpen);
  const setShowDone = useCallback((v: boolean | ((was: boolean) => boolean)) => {
    setShowDoneState((was) => {
      const next = typeof v === "function" ? v(was) : v;
      doneOpen = next;
      return next;
    });
  }, []);
  const lens = useLens();
  const { mode, openSessions, boardGroup, sidebarGroup } = useAppSettings();
  const time = boardGroup === "time";
  const today = useToday();
  const organized = boardGroup === "organized";
  const [folded, setFolded] = useFolded();
  useEffect(
    () =>
      onArranged((_words, what) => {
        if (what?.move.kind === "folder") setFolded(`f:${what.move.folderId}`, false);
      }),
    [setFolded],
  );
  const simple = mode === "simple";
  const counts = useShowCounts() && !simple;
  const beside = openSessions === "beside";
  const openKey = useSplitKey();
  const started = useStartTitles();
  const page = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useStickyTop(page);
  // A phone unfolded, folded or turned: the card being read stays where it was under the
  // bar (lib/resizeAnchor.ts).
  useResizeAnchor({
    rows: "article.card[data-flip]",
    key: "data-flip",
    root: () => listRef.current,
    barBottom: pageBarBottom(() => page.current),
  });
  const hidden = useHidden();
  const downAt = useStreamDown();

  const machines = useMemo(() => [...new Set(all.map((s) => s.machine).filter((m): m is string => !!m))].sort(), [all]);
  const harnesses = useMemo(() => [...new Set(all.map((s) => s.harness))].sort(), [all]);
  // New session takes the board's machine and harness when the filter names one of each.
  useEffect(() => {
    setBoardFilter({ machine, harness });
    return () => setBoardFilter({});
  }, [machine, harness]);

  // Starts from here that have no session yet, and the alias window (newSessionState.ts).
  const { pending, starts, recentStart, now, paired } = usePendingStarts({ machine, harness });
  const aliased = useCallback(
    (s: SessionSummary) =>
      recentStart &&
      aliasHidden(
        s,
        starts,
        (name) => paired.find((m) => m.name === name)?.control?.machineId,
        (id) => machineHome(paired.find((m) => m.control?.machineId === id)?.control),
        now,
      ),
    [recentStart, starts, paired, now],
  );

  // The one session tree (lib/tree.ts), the sidebar's too: a subagent's session under its
  // parent, a session another one asked (`delegatedBy`: sessionpipe ask, a handoff) under
  // the asking session as long as that session is drawn on the board and on the same
  // machine (the daemon only ever asks there, so a child naming a parent elsewhere is a
  // hook's say-so, not lineage), and over both what the person arranged (placed under
  // another, brought to the top level, pinned). Drawn means every filter the roots go
  // through (machine, harness, label, the query's label part, hidden on this device, an
  // alias of a start) and not folded away in Done while the child still runs; a parent any
  // of those takes off the board leaves the child a root of its own. A row draws every
  // session under it at any depth; nothing leaves the board.
  // A session under another that needs you, in a way that lifts that row into Needs you
  // (sectionFor): such a child also stays under a done parent while Done is folded.
  const needsHere = useCallback(
    (c: SessionSummary) => c.state === "needs_you" && !isHidden(hidden, c.key, c.stateSince, true),
    [hidden],
  );
  const arrangement = useArrangement();
  const customFolders = arrangement.folders ?? [];
  const inFolderMap = arrangement.inFolder;
  useEffect(() => {
    if (folder && folder !== "none" && !customFolders.some((f) => f.id === folder)) {
      setFolder("");
    }
  }, [folder, customFolders]);
  const folderPasses = useCallback(
    (key: string) => {
      if (!folder) return true;
      const fid = inFolderMap?.[key];
      if (folder === "none") return !fid || !customFolders.some((f) => f.id === fid);
      return fid === folder;
    },
    [folder, inFolderMap, customFolders],
  );
  const drawnHere = useCallback(
    (s: SessionSummary) => !isHidden(hidden, s.key, s.stateSince, s.state === "needs_you"),
    [hidden],
  );
  const { roots, childrenOf, treeNodes } = useMemo(() => {
    const drawn = (p: SessionSummary) =>
      (!machine || p.machine === machine) &&
      (!harness || p.harness === harness) &&
      labelPasses(labels, p.key, label) &&
      folderPasses(p.key) &&
      lq.test(p.key) &&
      !aliased(p) &&
      drawnHere(p);
    const t = arrangeTree({
      all,
      arrangement,
      drawn,
      hangs: (s, p) => !foldsAway(s, p, showDone || time, needsHere),
      needs: needsHere,
    });
    return { roots: t.roots.map((n) => n.s), childrenOf: t.childrenOf, treeNodes: t.nodes };
  }, [
    all,
    arrangement,
    machine,
    harness,
    labels,
    label,
    folderPasses,
    lq,
    aliased,
    drawnHere,
    showDone,
    time,
    needsHere,
  ]);
  // A row is in Needs you while a session under it needs you (one hidden on this device in
  // that state, which the Inbox badge leaves out, takes it nowhere), so the section holds
  // every session the badge counts; it goes back when the child stops needing you.
  const sectionFor = useCallback(
    (s: SessionSummary) => sectionOf(s, childrenOf.get(s.key), needsHere),
    [childrenOf, needsHere],
  );

  const passes = useCallback(
    (s: SessionSummary) =>
      !aliased(s) &&
      (!machine || s.machine === machine) &&
      (!harness || s.harness === harness) &&
      labelPasses(labels, s.key, label) &&
      folderPasses(s.key) &&
      lq.test(s.key) &&
      (matches(s, lq.rest) ||
        agentsMatch(s, lq.rest) ||
        (childrenOf.get(s.key) ?? []).some((c) => matches(c, lq.rest))),
    [machine, harness, label, labels, folderPasses, lq, childrenOf, aliased],
  );
  const { visible, groupOf } = useMemo(() => {
    const rows = roots.filter((s) => passes(s) && drawnHere(s));
    if (!time) return { visible: rows.sort(bySectionThenRecent(sectionFor)), groupOf: sectionFor };
    const slots = timeSlots(
      rows.map((s) => treeNodes.get(s.key)!),
      { today, drawn: drawnHere },
    );
    const buckets = new Map(slots.map(({ node, bucket }) => [node.s.key, bucket]));
    return { visible: slots.map(({ node }) => node.s), groupOf: (s: SessionSummary) => buckets.get(s.key)! };
  }, [roots, passes, drawnHere, time, sectionFor, treeNodes, today]);

  // Held still under the hand: rows keep their place and section; new ones wait.
  const listHold = useListHold(listRef, { idle: false });
  // A filter is an explicit change: apply it even while focus holds the old rows.
  const filterKey = JSON.stringify([q, machine, harness, label, folder, boardGroup]);
  const heldFilter = useRef(filterKey);
  const hold = listHold && heldFilter.current === filterKey;
  heldFilter.current = filterKey;
  const heldAll = useHeldOrder(visible, keyOf, hold, groupOf);
  const known = useRef<Set<string>>(new Set());
  // Held, new rows wait; but a list that has shown nothing yet (a first snapshot, a tree
  // just opened, the very first session) shows what it has at once.
  if (!hold || known.current.size === 0) known.current = new Set(heldAll.map((h) => h.key));
  // A row that leaves the Hidden group (Unhide, or it needs you) takes its place at once.
  const wasHidden = useRef<Set<string>>(new Set());
  for (const h of heldAll) if (wasHidden.current.has(h.key)) known.current.add(h.key);
  // A row the person hid leaves at once, held or not: that was their own hand.
  const held = hold
    ? heldAll.filter(
        (h) =>
          known.current.has(h.key) &&
          !(h.gone && isHidden(hidden, h.key, h.item.stateSince, h.item.state === "needs_you")),
      )
    : heldAll;
  // The Hidden group, under the same filters (lib/hidden.ts), less a row still held in
  // its old place (a prompt answered under the pointer), which joins it when the hold ends.
  const holding = held
    .filter((h) => h.gone)
    .map((h) => h.key)
    .join("\n");
  const hiddenList = useMemo(
    () => hiddenRows(hidden, roots, passes, new Set(holding.split("\n"))),
    [roots, passes, hidden, holding],
  );
  wasHidden.current = new Set(hiddenList.map((s) => s.key));
  useFlip(listRef);

  const groups = useMemo(() => {
    const g = new Map<string, Held<SessionSummary>[]>();
    for (const st of SESSION_STATES) g.set(st, []);
    for (const h of held) g.get(h.group)?.push(h);
    return g;
  }, [held]);
  // Needs you counts the sessions that still need you, as the Inbox badge does, a child
  // under its row included: one whose every prompt has its answer out, or that has moved
  // on under the hand, keeps its place and counts no more.
  const asked = useMemo(
    () =>
      groups
        .get("needs_you")!
        .flatMap((h) => [h.item, ...(childrenOf.get(h.key) ?? [])].flatMap((s) => s.openAttentions)),
    [groups, childrenOf],
  );
  const answered = useAnswersOut(asked);
  const stillNeeds = waitingIn(
    groups
      .get("needs_you")!
      .filter((h) => !h.gone)
      .map((h) => h.item),
    (s) => childrenOf.get(s.key),
    (s) => needsYouNow(s, hidden, answered),
  );

  const [showHidden, setShowHiddenState] = useState(hiddenOpen);
  const toggleHidden = useCallback(() => {
    setShowHiddenState((was) => {
      hiddenOpen = !was;
      try {
        localStorage.setItem(HIDDEN_OPEN_KEY, hiddenOpen ? "1" : "0");
      } catch {
        // a private window: it stays as it is for this visit
      }
      return hiddenOpen;
    });
  }, []);
  const hiddenHeld = useMemo(
    () => hiddenList.map((s) => ({ key: s.key, item: s, group: "hidden", gone: false })),
    [hiddenList],
  );

  const unreadOf = useCallback((s: SessionSummary) => isUnread(s, marks), [marks]);

  const activeHeld = useMemo(() => {
    if (time) return held;
    const list: Held<SessionSummary>[] = [];
    for (const st of SESSION_STATES) if (st !== "done") list.push(...groups.get(st)!);
    return list;
  }, [groups, held, time]);
  const activeByKey = useMemo(() => new Map(activeHeld.map((h) => [h.key, h])), [activeHeld]);
  const pinSet = useMemo(() => new Set(arrangement.pinned), [arrangement.pinned]);
  const pinnedActive = useMemo(
    () =>
      organized || time
        ? arrangement.pinned.map((k) => activeByKey.get(k)).filter((h): h is Held<SessionSummary> => !!h)
        : [],
    [organized, time, arrangement.pinned, activeByKey],
  );
  const folderIdSet = useMemo(() => new Set(customFolders.map((f) => f.id)), [customFolders]);
  const visibleFolders = useMemo(
    () => (folder === "none" ? [] : folder ? customFolders.filter((f) => f.id === folder) : customFolders),
    [customFolders, folder],
  );
  const folderItems = useMemo(() => {
    const map = new Map<string, Held<SessionSummary>[]>();
    if (!organized) return map;
    for (const f of customFolders) map.set(f.id, []);
    for (const h of activeHeld) {
      if (pinSet.has(h.key)) continue;
      const fid = inFolderMap?.[h.key];
      if (fid && map.has(fid)) map.get(fid)!.push(h);
    }
    return map;
  }, [organized, customFolders, activeHeld, pinSet, inFolderMap]);
  const unassignedActive = useMemo(() => {
    if (!organized) return [];
    return activeHeld.filter((h) => {
      if (pinSet.has(h.key)) return false;
      const fid = inFolderMap?.[h.key];
      return !fid || !folderIdSet.has(fid);
    });
  }, [organized, activeHeld, pinSet, inFolderMap, folderIdSet]);
  const heldNodes = useMemo(() => {
    if (!organized && !time) return [];
    return activeHeld.map((h) => ({
      group: h.group,
      node: treeNodes.get(h.key) ?? { s: h.item, level: 0, kids: [], placed: false },
    }));
  }, [organized, time, activeHeld, treeNodes]);
  const orgRoll = useMemo(
    () =>
      rollUp(
        heldNodes.map(({ node }) => node),
        { unread: unreadOf, drawn: drawnHere },
      ),
    [heldNodes, unreadOf, drawnHere],
  );
  const folderLoud = useMemo(() => {
    const out = new Map<string, Loud>();
    if (!organized) return out;
    for (const f of visibleFolders) {
      let l: Loud = "none";
      for (const h of folderItems.get(f.id) ?? []) {
        l = louder(l, loudOf(h.item, unreadOf));
        l = louder(l, orgRoll.get(h.key)?.loud ?? "none");
      }
      out.set(f.id, l);
    }
    return out;
  }, [organized, visibleFolders, folderItems, unreadOf, orgRoll]);
  const projectGroups = useMemo(() => {
    if (!organized) return [];
    const nodes = unassignedActive.map((h) => treeNodes.get(h.key) ?? { s: h.item, level: 0, kids: [], placed: false });
    return groupByProject(nodes, orgRoll, { unread: unreadOf, overrides: arrangement.projectOverrides });
  }, [organized, unassignedActive, treeNodes, orgRoll, unreadOf, arrangement.projectOverrides]);
  const { projectStarts, unmatchedPending } = useMemo(() => {
    const byProject = new Map<string, ControlActivity[]>();
    const unmatched: ControlActivity[] = [];
    if (!organized || pending.length === 0) return { projectStarts: byProject, unmatchedPending: unmatched };
    const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/");
    for (const a of pending) {
      let hit: string | undefined;
      if (a.cwd) {
        const info = projectOf({ cwd: a.cwd });
        const cleanCwd = norm(a.cwd);
        const match =
          projectGroups.find((pg) => pg.key === info.key) ??
          projectGroups.find((pg) => pg.roots.some((n) => n.s.cwd && norm(n.s.cwd) === cleanCwd));
        hit = match?.key;
      }
      if (hit) {
        const list = byProject.get(hit) ?? [];
        list.push(a);
        byProject.set(hit, list);
      } else {
        unmatched.push(a);
      }
    }
    return { projectStarts: byProject, unmatchedPending: unmatched };
  }, [organized, pending, projectGroups]);

  const filtered = !!(q || machine || harness || label || folder);
  const [expandedTimes, setExpandedTimes] = useState<ReadonlySet<TimeBucketId>>(new Set());
  const timeSections = useMemo(() => {
    if (!time) return [];
    const rows = heldNodes.filter(({ node }) => !pinSet.has(node.s.key));
    return timeGroups(rows, orgRoll, unreadOf, pending.length).map((group) => {
      const foldKey = `t:${group.id}`;
      const closed = !filtered && folded.has(foldKey);
      const expanded = expandedTimes.has(group.id);
      const limit = closed ? 0 : expanded ? group.count : TIME_SHELF;
      const starting = group.id === "today" ? pending.slice(0, limit) : [];
      const items = group.roots.slice(0, limit - starting.length).map((n) => activeByKey.get(n.s.key)!);
      return { group, foldKey, closed, expanded, starting, items };
    });
  }, [time, heldNodes, pinSet, orgRoll, unreadOf, pending, filtered, folded, expandedTimes, activeByKey]);

  const ordered = useMemo(() => {
    const list = [...pinnedActive];
    if (time) {
      for (const section of timeSections) list.push(...section.items);
    } else if (organized) {
      for (const f of visibleFolders) {
        if (folded.has(`f:${f.id}`)) continue;
        list.push(...(folderItems.get(f.id) ?? []));
      }
      for (const pg of projectGroups) {
        if (folded.has(`p:${pg.key}`)) continue;
        for (const n of pg.roots) {
          const h = activeByKey.get(n.s.key);
          if (h) list.push(h);
        }
      }
      if (showDone) list.push(...groups.get("done")!);
    } else {
      for (const st of SESSION_STATES) if (st !== "done" || showDone) list.push(...groups.get(st)!);
    }
    if (showHidden) list.push(...hiddenHeld);
    return list;
  }, [
    organized,
    time,
    timeSections,
    pinnedActive,
    visibleFolders,
    folded,
    folderItems,
    projectGroups,
    activeByKey,
    groups,
    showDone,
    showHidden,
    hiddenHeld,
  ]);
  const hrefs = useMemo(() => ordered.map((h) => sessionPath(h.item.harness, h.item.id)), [ordered]);
  const keys = useMemo(() => ordered.map((h) => h.key), [ordered]);

  const clear = useCallback(() => {
    setQ("");
    setMachine("");
    setHarness("");
    setLabelFilter("");
    setFolder("");
  }, []);
  const clearRef = useRef<() => boolean>(() => false);
  clearRef.current = () => {
    if (!filtered) return false;
    clear();
    return true;
  };
  const { cursor, follow } = useListNav(hrefs, true, keys, {
    peek: "board.peek",
    clear: () => clearRef.current(),
    store,
  });
  const cursorKey = ordered[cursor]?.key;
  // `a` and `d` with no row of the board to take them (none under the cursor; the row
  // under it has its own, components/SessionCard.tsx): taken and dropped, so they never
  // answer a session open beside it; with the focus in that panel they are the panel's.
  const drop = () => (inPanel() ? false : undefined);
  useShortcut("board.allow", drop, { enabled: !cursorKey, priority: 1 });
  useShortcut("board.deny", drop, { enabled: !cursorKey, priority: 1 });
  // ⌥⌘1 … ⌥⌘7 label the row under the cursor, ⌥⌘0 clears it; u marks it read or unread.
  useLabelKeys(() => (cursorKey ? [cursorKey] : []));
  useUnreadKeys(() => (ordered[cursor] ? [ordered[cursor]!.item] : []));
  const doneUnread = useMemo(() => groups.get("done")!.filter((h) => isUnread(h.item, marks)).length, [groups, marks]);
  // e hides or unhides it, ⇧E hides it until it needs you; the cursor keeps its place.
  useHideKeys(
    () => ordered[cursor]?.item,
    () => follow(inItsPlace(hrefs, cursor)),
  );
  const hiddenByLens = useMemo(() => ordered.reduce((n, h) => n + cardHides(h.item, lens), 0), [ordered, lens]);
  // ⇧⌘F with words in the field takes them to Search; with none, or with the focus in a
  // session open beside the board, it is Search as anywhere.
  useShortcut(
    "search.global",
    () => {
      if (!lq.rest.trim() || inPanel()) return false;
      searchAll(q);
      requestAnimationFrame(() => focusSearch());
    },
    { priority: 1 },
  );

  const view = () => {
    const unread = visible.filter((s) => isUnread(s, store.get().marks));
    const markRead = () => setUnread(store, unread, false);
    return viewItems({
      empty,
      filtered,
      clear,
      showDone,
      setShowDone,
      boardGroup,
      beside,
      lens,
      simple,
      counts,
      unread,
      markRead,
    });
  };
  const pageMenu = useBackgroundMenu(view, { title: () => "Board" });
  const doneMenu = useContextMenu(() => [
    { label: "Show done sessions", checked: showDone, run: () => setShowDone((v) => !v) },
  ]);
  const hiddenMenu = useContextMenu(() => [{ label: "Show hidden sessions", checked: showHidden, run: toggleHidden }]);

  const doneCount = groups.get("done")!.length;
  const none = all.length === 0 && pending.length === 0;
  // A board an account drew empty before any of its history came (its first read was
  // refused), with history coming now: still loading, not the first run.
  const filling = !!snapshotAt && behind && none;
  const loaded = !!snapshotAt && !filling;
  const empty = loaded && none;
  // The listening state leaves over 160 ms before the first row comes in.
  const emptyShown = usePresence(empty, EMPTY_EXIT_MS);
  const [witnessed, setWitnessed] = useState(false);
  useEffect(() => {
    if (empty && !firstRowSeen()) setWitnessed(true);
  }, [empty]);
  const firstHint = witnessed && !empty && !emptyShown.mounted && all.length > 0;
  const mac = (useSetupStatus().status?.platform ?? "darwin") === "darwin";
  useEffect(() => {
    if (firstHint) markFirstRow();
  }, [firstHint]);

  const row = (h: Held<SessionSummary>, i: number, hiddenRow?: boolean) => {
    const s = h.item;
    const below = orgRoll.get(s.key)?.loud;
    return (
      <SessionCard
        key={h.key}
        s={s}
        children={childrenOf.get(s.key)}
        familyActivity={below === "needs_you" || below === "working" ? below : undefined}
        cursor={s.key === cursorKey ? cursor : undefined}
        lens={lens}
        simple={simple}
        open={s.key === openKey}
        openTab={s.agents?.length ? openKey : null}
        agentsMatch={lq.rest && agentsMatch(s, lq.rest) ? lq.rest : undefined}
        onlyMachine={setMachine}
        onlyHarness={setHarness}
        gone={h.gone}
        frozenAt={downAt}
        startTitle={started.get(s.key)}
        counts={counts}
        jump={i < 9 ? i + 1 : undefined}
        held={hold}
        hidden={hiddenRow}
      />
    );
  };
  let index = 0;

  const ready = loaded && !emptyShown.mounted;
  // Counts that change after the first paint cross-fade; the first paint just shows them.
  useEffect(() => {
    if (ready) listRef.current?.setAttribute("data-settled", "");
  }, [ready]);
  const noMatch =
    ready && !empty && visible.length === 0 && hiddenList.length === 0 && pending.length === 0 && all.length > 0;

  const phone = usePhoneLayout();
  const regular = useRegular();
  const compactProjects = phone && !regular && organized;
  const filterState: BoardFilter = {
    machines,
    machine,
    setMachine,
    harnesses,
    harness,
    setHarness,
    labels,
    label,
    setLabel: setLabelFilter,
  };
  const folderName = !folder
    ? ""
    : folder === "none"
      ? "No folder"
      : (customFolders.find((f) => f.id === folder)?.name ?? "");
  const anyFilterOn = !!(machine || harness || label || folder);
  const fullFilterSummary = [boardFilterSummary(filterState), folderName].filter(Boolean).join(" · ");
  const buildFilterMenu = (): MenuList => {
    const base = boardFilterItems(filterState);
    if (customFolders.length === 0 && !folder) return base;
    const withoutClear = base.filter((i) => !(i && "label" in i && i.label === "Clear filters"));
    const folderSub = {
      label: folder ? `Folder: ${folderName}` : "Folder",
      items: [
        { label: "All folders", radio: true, checked: !folder, run: () => setFolder("") },
        ...customFolders.map((f) => ({
          label: f.name,
          swatch: f.color,
          radio: true,
          checked: folder === f.id,
          run: () => setFolder(f.id),
        })),
        { label: "No folder", radio: true, checked: folder === "none", run: () => setFolder("none") },
      ],
    };
    return [
      ...withoutClear,
      withoutClear.length > 0 && { sep: true as const },
      folderSub,
      anyFilterOn && { sep: true as const },
      anyFilterOn && {
        label: "Clear filters",
        run: () => {
          setMachine("");
          setHarness("");
          setLabelFilter("");
          setFolder("");
        },
      },
    ];
  };
  // The field narrows what the board holds; the way on to every session, what was sent
  // included, is Search, which the end of a filtered list and ⇧⌘F take its words to.
  const search = <SearchInput value={q} onChange={setQ} placeholder="Filter" label="Filter sessions" />;
  const words = lq.rest.trim();
  const moreShown = ready && !!words && !noMatch && !emptyShown.mounted;

  return (
    <div
      className={`page board${downAt ? " board--down" : ""}`}
      ref={page}
      {...pageMenu}
      data-held={hold ? "" : undefined}
    >
      <PageBar
        title="Board"
        meta={catchingUp ? <BarStatus>{N.catchingUp}</BarStatus> : undefined}
        connSaid={
          // Before the first snapshot the page itself says where the connection stands
          // (its loading rows, or the state below with its own Retry).
          firstLoad !== null
        }
        tools={
          // Not before the first snapshot: the filters it decides would push the search
          // over as they arrive (the layout shift the board had on every load).
          !loaded || emptyShown.mounted ? null : phone ? (
            <>
              {search}
              {machines.length > 1 && (
                <ChipSelect
                  value={machine}
                  options={machines}
                  onChange={setMachine}
                  all="All machines"
                  label="Machine"
                />
              )}
              {harnesses.length > 1 && (
                <ChipSelect
                  value={harness}
                  options={harnesses}
                  onChange={setHarness}
                  all="All agents"
                  label="Agent"
                  optionLabel={(h) => harnessMark(h).label}
                  icon={(h) => <HarnessGlyph name={h} size="sm" />}
                />
              )}
              <LabelChip value={label} onChange={setLabelFilter} />
              {(customFolders.length > 0 || !!folder) && (
                <ChipSelect
                  value={folder}
                  options={[...customFolders.map((f) => f.id), "none"]}
                  onChange={setFolder}
                  all="All folders"
                  label="Folder"
                  optionLabel={(id) =>
                    id === "none" ? "No folder" : (customFolders.find((f) => f.id === id)?.name ?? id)
                  }
                />
              )}
              {anyFilterOn && (
                <button type="button" className="btn btn--ghost btn--sm" onClick={clear}>
                  Clear
                </button>
              )}
              <LensChip />
            </>
          ) : (
            // Keep search last on desktop so a wider Filter button or a switch
            // between Status, Organized and Time leaves the field in place.
            <>
              {buildFilterMenu().length > 0 && (
                <FilterMenu
                  on={anyFilterOn}
                  summary={fullFilterSummary}
                  hint={
                    customFolders.length > 0
                      ? "Filter by machine, agent, label or folder"
                      : "Filter by machine, agent or label"
                  }
                  build={buildFilterMenu}
                />
              )}
              <GroupMenu kind="board" value={boardGroup} onChange={setBoardGroup} />
              <LensChip />
              {search}
            </>
          )
        }
        actions={
          <>
            <MoreButton build={view} label="View options" title={() => "Board"} />
            {(!compactProjects || noMatch || !ready) && <ComposeButton className="compose-btn--phone" />}
          </>
        }
      />

      <LensNote lens={lens} hidden={hiddenByLens} />

      {firstLoad === "loading" || filling ? (
        // While the page bar says "Catching up…", it is the one that says so.
        <div
          className="skeleton board-skeleton"
          role="status"
          aria-label={behind ? N.catchingUpSpoken : "Loading sessions"}
          aria-hidden={catchingUp || undefined}
        >
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton-row" />
          ))}
        </div>
      ) : firstLoad ? (
        <NoConnection slow={firstLoad === "slow"} />
      ) : null}
      {emptyShown.mounted && (
        <div className="board-empty" data-closing={emptyShown.closing ? "" : undefined}>
          {accountMode() ? <AccountFirstRun paired={paired[0]?.name} /> : <FirstRun paired={paired[0]?.name} />}
        </div>
      )}
      {phone && ready && !emptyShown.mounted && (
        <div className="board-view-bar">
          <Segmented label="Group sessions" value={boardGroup} onChange={setBoardGroup} options={BOARD_GROUPS} />
        </div>
      )}
      {noMatch && (
        <NoMatch
          q={q}
          machine={machine}
          harness={harness}
          label={label ? (label === "none" ? "no label" : labelName(labels, label)) : ""}
          folder={folderName}
          clear={clear}
          clearSearch={() => setQ("")}
        />
      )}

      {/* Always there once loaded, so its place is set before the rows (no shift) and the
          first row of all is a new row to useFlip (its entrance). */}
      <div className="board-list" ref={listRef} hidden={!ready || noMatch || undefined}>
        {ready && <OfflineLine machine={machine} hold={hold} />}
        {ready && !compactProjects && unmatchedPending.length > 0 && (
          <section className="group group--working" aria-label={`${unmatchedPending.length} starting`}>
            <h2 className="group-head group-head--org">
              <span className="group-org-name">Starting</span>
              <span key={unmatchedPending.length} className="group-count num">
                {unmatchedPending.length}
              </span>
            </h2>
            <div className="grid">
              {unmatchedPending.map((a) => (
                <StartingCard key={a.id} a={a} machine={paired.find((m) => m.control?.machineId === a.machineId)} />
              ))}
            </div>
          </section>
        )}
        {ready && !compactProjects && pinnedActive.length > 0 && (
          <section className="group group--pinned" aria-label={`${pinnedActive.length} pinned`}>
            <h2 className="group-head group-head--org">
              <PinIcon className="group-org-glyph" />
              <span className="group-org-name">Pinned</span>
              <span key={pinnedActive.length} className="group-count num">
                {pinnedActive.length}
              </span>
            </h2>
            <div className="grid">{pinnedActive.map((h) => row(h, index++))}</div>
          </section>
        )}
        {ready && compactProjects ? (
          <SessionTree
            touch
            open={null}
            grouping={sidebarGroup === "focus" ? "focus" : "project"}
            filter={filtered ? passes : undefined}
          />
        ) : ready && time ? (
          timeSections.map(({ group, foldKey, closed, expanded, starting, items }) => (
            <TimeGroupSection
              key={group.id}
              group={group}
              folded={closed}
              expanded={expanded}
              onToggle={
                filtered
                  ? undefined
                  : () => {
                      calmNextCommit();
                      setFolded(foldKey, !closed);
                    }
              }
              onMore={() => {
                calmNextCommit();
                setExpandedTimes((was) => {
                  const next = new Set(was);
                  if (next.has(group.id)) next.delete(group.id);
                  else next.add(group.id);
                  return next;
                });
              }}
            >
              {starting.map((a) => (
                <StartingCard key={a.id} a={a} machine={paired.find((m) => m.control?.machineId === a.machineId)} />
              ))}
              {items.map((h) => row(h, index++))}
            </TimeGroupSection>
          ))
        ) : ready && organized ? (
          <>
            {folder !== "none" && (
              <div className="board-org-tier">
                <span className="board-org-tier-label">Folders</span>
                <button type="button" className="board-org-new" onClick={() => requestFolderPrompt({ mode: "create" })}>
                  <PlusSmallIcon size={14} />
                  <span>New folder</span>
                </button>
              </div>
            )}
            {visibleFolders.map((f) => {
              const items = folderItems.get(f.id) ?? [];
              const origIndex = customFolders.findIndex((x) => x.id === f.id);
              const foldKey = `f:${f.id}`;
              const isFolded = folded.has(foldKey);
              return (
                <OrgFolderGroup
                  key={f.id}
                  folder={f}
                  index={origIndex}
                  total={customFolders.length}
                  folded={isFolded}
                  onToggle={() => {
                    calmNextCommit();
                    setFolded(foldKey, !isFolded);
                  }}
                  count={items.length}
                  loud={folderLoud.get(f.id) ?? "none"}
                  store={store}
                >
                  {!isFolded && items.map((h) => row(h, index++))}
                </OrgFolderGroup>
              );
            })}
            {projectGroups.length > 0 && (
              <div className="board-org-tier">
                <span className="board-org-tier-label">Projects</span>
              </div>
            )}
            {projectGroups.map((pg) => {
              const foldKey = `p:${pg.key}`;
              const isFolded = folded.has(foldKey);
              const starting = projectStarts.get(pg.key) ?? [];
              const items = pg.roots.map((n) => activeByKey.get(n.s.key)).filter((h): h is Held<SessionSummary> => !!h);
              const pairedLatest = projectStart(pg, (s) =>
                canStartHere(
                  s,
                  paired.find((m) => m.name === s.machine),
                ),
              );
              const loud = starting.length > 0 ? louder(pg.loud, "working") : pg.loud;
              return (
                <OrgProjectGroup
                  key={pg.key}
                  group={pg}
                  folded={isFolded}
                  onToggle={() => {
                    calmNextCommit();
                    setFolded(foldKey, !isFolded);
                  }}
                  count={items.length + starting.length}
                  loud={loud}
                  pairedLatest={pairedLatest}
                >
                  {!isFolded && (
                    <>
                      {starting.map((a) => (
                        <StartingCard
                          key={a.id}
                          a={a}
                          machine={paired.find((m) => m.control?.machineId === a.machineId)}
                        />
                      ))}
                      {items.map((h) => row(h, index++))}
                    </>
                  )}
                </OrgProjectGroup>
              );
            })}
          </>
        ) : (
          ready &&
          SESSION_STATES.filter((st) => st !== "done").map((st) => {
            const list = groups.get(st)!;
            const starting = st === "working" ? pending : [];
            if (list.length === 0 && starting.length === 0) return null;
            const n = st === "needs_you" ? stillNeeds : list.length + starting.length;
            return (
              <section
                key={st}
                className={`group group--${st}`}
                aria-label={n > 0 ? `${n} ${STATE_HEADING[st](n)}` : STATE_HEADING[st](n)}
              >
                <h2 className="group-head" title={STATE_HINT[st]}>
                  {STATE_HEADING[st](n)}
                  {n > 0 && (
                    <span key={n} className="group-count num">
                      {n}
                    </span>
                  )}
                </h2>
                <div className="grid">
                  {starting.map((a) => (
                    <StartingCard key={a.id} a={a} machine={paired.find((m) => m.control?.machineId === a.machineId)} />
                  ))}
                  {list.map((h) => row(h, index++))}
                </div>
                {firstHint && st === SESSION_STATES.find((x) => x !== "done" && groups.get(x)!.length > 0) && (
                  <p className="board-first">
                    <span>
                      This came from your terminal. Pair this {mac ? "Mac" : "machine"} to answer it from your phone.
                    </span>
                    <button type="button" className="btn btn--sm" onClick={() => navigate("/phone")}>
                      Pair
                    </button>
                  </p>
                )}
              </section>
            );
          })
        )}

        {ready && !compactProjects && !time && doneCount > 0 && (
          <section className="group group--done" aria-label={`${doneCount} done`}>
            <h2 className="group-head" {...doneMenu}>
              <button
                type="button"
                className="group-toggle"
                onClick={() => setShowDone((v) => !v)}
                aria-expanded={showDone}
                title={STATE_HINT.done}
              >
                Done
                <span key={doneCount} className="group-count num">
                  {doneCount}
                </span>
                {!showDone && doneUnread > 0 && (
                  <>
                    {" "}
                    <span className="group-note num">{doneUnread} unread</span>
                  </>
                )}
                <svg className="group-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                  <path
                    d="M6 4l4 4-4 4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </h2>
            {showDone && <div className="grid grid--done">{groups.get("done")!.map((h) => row(h, index++))}</div>}
          </section>
        )}

        {/* What this device hid, under the same filters: folded, the fold is the switch. */}
        {ready && hiddenHeld.length > 0 && (
          <section className="group group--hidden" aria-label={`${hiddenHeld.length} hidden`}>
            <h2 className="group-head" {...hiddenMenu}>
              <button type="button" className="group-toggle" onClick={toggleHidden} aria-expanded={showHidden}>
                Hidden
                <span key={hiddenHeld.length} className="group-count num">
                  {hiddenHeld.length}
                </span>
                <svg className="group-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                  <path
                    d="M6 4l4 4-4 4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </h2>
            {showHidden && <div className="grid grid--hidden">{hiddenHeld.map((h) => row(h, index++, true))}</div>}
          </section>
        )}

        {moreShown && <SearchMore q={q.trim()} />}
      </div>
    </div>
  );
}

const keyOf = (s: SessionSummary) => s.key;

/** The end of a list the field narrows: the way on to Search, for every session with
 *  these words, what was sent included. Its key (⇧⌘F, or what it is bound to) with a
 *  pointer; a chevron for a finger, or with no key. */
function SearchMore({ q }: { q: string }) {
  useBindingVersion();
  const key = hintFor("search.global");
  return (
    <button
      type="button"
      className="board-more"
      aria-label={`Search every session for “${q}”`}
      onClick={() => searchAll(q)}
    >
      <svg className="board-more-glyph" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <span className="board-more-text">
        Search every session for “<span className="board-more-q">{q}</span>”
      </span>
      {key && <kbd className="board-more-key">{key}</kbd>}
      <svg className="board-more-go" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path
          d="M6 4l4 4-4 4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

/** Nothing passes the filter: say what was asked, and the one way back. */
function NoMatch({
  q,
  machine,
  harness,
  label,
  folder,
  clear,
  clearSearch,
}: {
  q: string;
  machine: string;
  harness: string;
  label: string;
  folder: string;
  clear: () => void;
  clearSearch: () => void;
}) {
  const where = [
    harness && `${harnessMark(harness).label} `,
    "sessions",
    machine && ` on ${machine}`,
    label && ` with ${label === "no label" ? "no label" : `the ${label} label`}`,
    folder && (folder === "No folder" ? " outside custom folders" : ` in ${folder}`),
  ]
    .filter(Boolean)
    .join("");
  const only = !!q && !machine && !harness && !label && !folder;
  return (
    <EmptyState
      center
      className="board-nomatch"
      title={q ? `No ${only ? "sessions" : where} match “${q}”` : `No ${where}`}
      actions={
        only ? (
          <>
            <button type="button" className="btn btn--primary" onClick={() => searchAll(q)}>
              Search every session for “{q.trim()}”
            </button>
            <button type="button" className="btn" onClick={clearSearch}>
              Clear filter
            </button>
          </>
        ) : (
          <button type="button" className="btn" onClick={clear}>
            Clear filters
          </button>
        )
      }
    >
      {only ? null : "Other sessions are hidden by the filter."}
    </EmptyState>
  );
}

/** The first run, as a listening state at the content's optical centre: what to do (one
 *  line naming this machine and the first agent whose hooks are on), its command, and the
 *  live wait itself, which names every hooked agent. An agent with no command to type (an
 *  app) gets no command; with no hooked agent known, Claude Code stands in. When
 *  sessionpipe is not installed, the install command instead. */
function FirstRun({ paired }: { paired?: string }) {
  const setup = useSetupStatus();
  const st = setup.status;
  const on = (st?.harnesses ?? []).filter((h) => h.installed && h.hooks === "on");
  const lead = on.find((h) => cliCommand(h.name)) ?? on[0];
  const name = lead ? shortName(lead.label) : "Claude Code";
  const cmd = lead ? cliCommand(lead.name) : "claude";
  const here = st?.daemon.name ?? st?.tls.hostname?.replace(/\.local\.?$/, "");
  const sp = st?.sessionpipe.installed;
  const demo = (
    <button type="button" className="btn btn--ghost" onClick={() => location.assign("/?mock=1")}>
      Try the demo
    </button>
  );
  return (
    <EmptyState
      center
      title="Waiting for your first session"
      actions={
        paired ? (
          <>
            <button type="button" className="btn" onClick={() => openNewSession({ machine: paired })}>
              Start a session on {paired}
            </button>
            {demo}
          </>
        ) : (
          <>
            {demo}
            <Link to="/connect" className="btn btn--ghost">
              Pair another machine
            </Link>
          </>
        )
      }
    >
      {st && sp === false ? (
        <>
          <p>Install sessionpipe's hooks on this machine, then start an agent in any terminal.</p>
          <CommandWell command="npx sessionpipe install" />
        </>
      ) : (
        <>
          <p>
            Start a new {name} session{cmd ? " in any terminal" : ""} on{" "}
            {here ? <strong>{here}</strong> : "this machine"}.
          </p>
          {cmd && <CommandWell command={cmd} />}
        </>
      )}
      <Listening>{on.map((h) => shortName(h.label)).join(", ")}</Listening>
    </EmptyState>
  );
}

/** The first run on a spacesheep account. Nothing on this phone listens for a terminal,
 *  there are no hooks of its own to install, and it has no sample board to put in its
 *  place: the wait, and the one way on there is (a session on a paired computer, or the
 *  machines of the account). */
function AccountFirstRun({ paired }: { paired?: string }) {
  // How the account's relay stands, asked of the page's own backend while the board is empty.
  const [relay, setRelay] = useState<string | null>(null);
  useEffect(() => {
    let off = false;
    const read = () =>
      void apiFetch(ROUTES.ui.info)
        .then((r) => r.json() as Promise<Info>)
        .then((i) => {
          if (!off) setRelay(i.sources?.spacesheep?.state ?? null);
        })
        .catch(() => {});
    read();
    const t = window.setInterval(read, 2000);
    return () => {
      off = true;
      window.clearInterval(t);
    };
  }, []);
  // spacesheep asked this app to wait before the account was read once: an empty board says
  // nothing of whether there are sessions. The words are the ones Settings has for this state.
  if (relay === "limited")
    return (
      <EmptyState center title="This app is reading too often for spacesheep">
        It catches up by itself.
      </EmptyState>
    );
  return (
    <EmptyState
      center
      title="Waiting for your first session"
      actions={
        paired ? (
          <button type="button" className="btn" onClick={() => openNewSession({ machine: paired })}>
            Start a session on {paired}
          </button>
        ) : (
          <Link to="/machines" className="btn">
            Machines
          </Link>
        )
      }
    >
      Start an agent on a computer paired with this account and it appears here.
    </EmptyState>
  );
}

/** "Gemini CLI" reads as "Gemini" in a sentence. */
const shortName = (label: string) => label.replace(/ CLI$/, "");

/** A start on its way: the board's row grammar, from the signed start alone (its first
 *  line, the machine, the folder), "starting" where a session's state would be. */
function StartingCard({
  a,
  machine,
}: {
  a: ControlActivity;
  machine: { name: string; control?: { online: boolean; tilde?: boolean } } | undefined;
}) {
  const { harness, id } = splitKey(a.session!);
  const title = (a.text ?? "").split("\n")[0]!.trim().slice(0, 120) || "New session";
  const name = machine?.name ?? "the machine";
  const line =
    a.outcome === "taken" || a.outcome === "progress"
      ? `Starting on ${name}`
      : machine?.control?.online
        ? `Sent to ${name}`
        : `Waiting for ${name}`;
  return (
    <article className="card card--working card--starting" data-starting={a.session}>
      <div className="card-row">
        <Link
          to={sessionPath(harness, id)}
          className="card-link"
          title={title}
          data-nav-item=""
          plainClick={() => openSession(a.session!, "primary")}
          modClick={(o) => openSession(a.session!, o.background ? "background" : "other")}
        >
          <h3 className="card-title ellipsis">{title}</h3>
          <span className="card-status">
            <span className="card-state">
              <StateDot state="working" decorative />
              <span className="sr-only">starting</span>
            </span>
            <span className="card-kind">starting</span>
            <span className="card-time">
              <Since iso={a.at} coarse />
            </span>
          </span>
          <span className="card-line">
            <span className="card-text">{a.reply ? a.reply.split("\n").pop() : line}</span>
          </span>
          <span className="card-meta">
            <HarnessGlyph name={harness} size="sm" />
            <span className="card-where ellipsis">
              {name}
              {a.cwd ? ` · ${tildify(a.cwd, machineHome(machine?.control))}` : ""}
            </span>
          </span>
          <span className="card-foot num" aria-hidden="true">
            <span />
          </span>
        </Link>
        <BesideButton onClick={() => openSplit(a.session!)} />
      </div>
    </article>
  );
}

function TimeGroupSection({
  group,
  folded,
  expanded,
  onToggle,
  onMore,
  children,
}: {
  group: TimeGroup;
  folded: boolean;
  expanded: boolean;
  onToggle?: () => void;
  onMore: () => void;
  children: ReactNode;
}) {
  // Enter and Space belong to the focused button even if a card still has the list cursor.
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  };
  const heading = (
    <>
      <span className="group-org-name">{group.label}</span>
      <span key={group.count} className="group-count num">
        {group.count}
      </span>
      {folded && <GroupLamp loud={group.loud} />}
    </>
  );
  return (
    <section className="group group--time" data-board-time={group.id} aria-label={`${group.label}, ${group.count}`}>
      <h2 className="group-head group-head--org">
        {onToggle ? (
          <button
            type="button"
            className="group-toggle"
            onClick={onToggle}
            aria-expanded={!folded}
            onKeyDown={onKeyDown}
          >
            <ChevronIcon className="group-caret" />
            {heading}
          </button>
        ) : (
          heading
        )}
      </h2>
      {!folded && <div className="grid">{children}</div>}
      {!folded && group.count > TIME_SHELF && (
        <button
          type="button"
          className="board-time-more btn btn--ghost btn--sm"
          onClick={onMore}
          aria-expanded={expanded}
          onKeyDown={onKeyDown}
        >
          {expanded ? "Show fewer" : `Show ${group.count - TIME_SHELF} more`}
        </button>
      )}
    </section>
  );
}

/** One custom folder section in the Board's Organized view: sticky header with disclosure,
 *  folder icon, optional color dot, count, rolled-up status lamp when collapsed, long-press
 *  context menu, and trailing ⋯ action button. */
function OrgFolderGroup({
  folder,
  index,
  total,
  folded,
  onToggle,
  count,
  loud,
  store,
  children,
}: {
  folder: ArrangementFolder;
  index: number;
  total: number;
  folded: boolean;
  onToggle: () => void;
  count: number;
  loud: Loud;
  store: Store;
  children?: ReactNode;
}) {
  const buildMenu = () =>
    folderMenuItems(store, folder, index, total, {
      onRename: () => requestFolderPrompt({ mode: "rename", folderId: folder.id, initialName: folder.name }),
    });
  const menu = useContextMenu(buildMenu, { title: () => folder.name });
  return (
    <section className="group group--folder" data-board-folder={folder.id} aria-label={`${folder.name}, ${count}`}>
      <h2 className="group-head group-head--org" {...menu}>
        <button type="button" className="group-toggle" onClick={onToggle} aria-expanded={!folded}>
          <svg className="group-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path
              d="M6 4l4 4-4 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <FolderIcon open={!folded} className="group-org-glyph" />
          {folder.color && <span className={`label-dot label-dot--${folder.color}`} aria-hidden="true" />}
          <span className="group-org-name ellipsis" dir="auto">
            {folder.name}
          </span>
          <span key={count} className="group-count num">
            {count}
          </span>
          {folded && <GroupLamp loud={loud} />}
        </button>
        <MoreButton
          build={buildMenu}
          label={`Actions for ${folder.name}`}
          title={() => folder.name}
          className="group-org-action"
        />
      </h2>
      {!folded &&
        (count > 0 ? <div className="grid">{children}</div> : <p className="board-org-empty">No active sessions</p>)}
    </section>
  );
}

/** One auto-grouped project section in the Board's Organized view: sticky header with
 *  disclosure, project icon, disambiguated name, count, rolled-up status lamp when collapsed,
 *  long-press menu, and trailing `+` button when a session runs on a paired machine. */
function OrgProjectGroup({
  group,
  folded,
  onToggle,
  count,
  loud,
  pairedLatest,
  children,
}: {
  group: ProjectGroup;
  folded: boolean;
  onToggle: () => void;
  count: number;
  loud: Loud;
  pairedLatest?: SessionSummary;
  children?: ReactNode;
}) {
  const startInProject = () => {
    if (!pairedLatest) return;
    openNewSession({
      projectKey: group.key,
      machine: pairedLatest.machine,
      ...(pairedLatest.harness ? { harness: pairedLatest.harness } : {}),
      ...(pairedLatest.cwd ? { cwd: pairedLatest.cwd } : {}),
    });
  };
  const menu = useContextMenu(
    () => (pairedLatest ? [{ label: `New session in ${group.label}`, run: startInProject }] : []),
    { title: () => group.label, subtitle: () => group.subtitle ?? "" },
  );
  return (
    <section className="group group--project" data-board-project={group.key} aria-label={`${group.label}, ${count}`}>
      <h2
        className="group-head group-head--org"
        title={group.subtitle ? `${group.label} · ${group.subtitle}` : group.label}
        {...menu}
      >
        <button type="button" className="group-toggle" onClick={onToggle} aria-expanded={!folded}>
          <svg className="group-caret" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path
              d="M6 4l4 4-4 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <ProjectIcon className="group-org-glyph" />
          <span className="group-org-name ellipsis" dir="auto">
            {group.label}
          </span>
          <span key={count} className="group-count num">
            {count}
          </span>
          {folded && <GroupLamp loud={loud} />}
        </button>
        {pairedLatest && (
          <button
            type="button"
            className="icon-btn group-org-action"
            aria-label={`New session in ${group.label}`}
            title={`New session in ${group.label}`}
            onClick={startInProject}
          >
            <PlusSmallIcon size={14} />
          </button>
        )}
      </h2>
      {!folded && <div className="grid">{children}</div>}
    </section>
  );
}
