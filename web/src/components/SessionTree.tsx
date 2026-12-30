// SPDX-License-Identifier: Apache-2.0
// Owned by: web. One keyboard and drag order across pins, folders, projects and time buckets.
// Moves affect display only. Time hides the folder and project drop targets.

import {
  ARRANGEMENT_FOLDER_NAME_MAX,
  ARRANGEMENT_TITLE_MAX,
  type Arrangement,
  type ArrangementFolder,
  type ControlActivity,
  isEmptySession,
  type MachineSummary,
  type SessionKey,
  type SessionSummary,
  splitKey,
} from "@shared/api";
import { type ConfirmedOutcome, deriveSessionOutcome, type SessionIconOverride } from "@shared/sessionIcons";
import {
  type CSSProperties,
  createContext,
  Fragment,
  type KeyboardEvent,
  memo,
  type ReactElement,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useBehind } from "../account/current";
import { usePendingStarts } from "../control/hooks";
import { canStartHere, openNewSession } from "../control/newSessionState";
import { useHideKeys, useStore, useUnreadKeys } from "../data/hooks";
import {
  type ArrangeSource,
  arrange,
  createFolder,
  type Move,
  moveTargets,
  onArranged,
  planMove,
  renameFolder,
  renameSession,
  requestFolderPrompt,
  requestMoveFolder,
  requestMoveUnder,
  requestSessionRename,
} from "../lib/arrange";
import { useRegular } from "../lib/device";
import { useTreeFolds } from "../lib/folded";
import { autoSessionTitle, harnessMark, sessionTitle } from "../lib/format";
import { haptic } from "../lib/haptics";
import { isHidden, useHidden } from "../lib/hidden";
import { isUnread } from "../lib/marks";
import { sessionItems, sessionMenuSubtitle, sessionMenuTitle, sessionRowTip } from "../lib/menus";
import { calmNextCommit, reducedMotion, useFlip, useHeldOrder, useListHold } from "../lib/motion";
import { groupByProject, type ProjectGroup, projectOf, projectStart } from "../lib/projects";
import { hrefFor, sessionPath } from "../lib/router";
import { useSessionIcon } from "../lib/sessionIcons";
import { childTitles, SHELF_SIZE, shelfRows, shelves } from "../lib/sessionList";
import { effectiveLens, type Lens, type SidebarGroup, setSettings, useAppSettings } from "../lib/settings";
import { hintFor, useShortcut } from "../lib/shortcuts";
import { howOf, type OpenHow, openSession, openSplit } from "../lib/split";
import { useToday } from "../lib/time";
import { TIME_SHELF, type TimeRank, timeGroups, timeRank, timeSlots } from "../lib/timeBuckets";
import { pushToast } from "../lib/toasts";
import {
  arrangeTree,
  descendants,
  type FrozenRow,
  type Loud,
  louder,
  loudOf,
  type Rolled,
  rollUp,
  runsElsewhere,
  sidebarBlock,
  sidebarOrder,
  type Tree,
  type TreeNode,
} from "../lib/tree";
import {
  DRAG_SLOP_PX,
  dragStarts,
  edgeScroll,
  type FolderZone,
  type Group,
  LONG_PRESS_MS,
  moveFor,
  OPEN_AFTER_MS,
  type ProjectZone,
  type RowBox,
  type Target,
  TOUCH_MOVE_PX,
  targetAt,
  touchScrolls,
} from "../lib/treeDrag";
import { HarnessGlyph, StateDot } from "./bits";
import { closeMenu, type MenuList, openMenu, useContextMenu } from "./ContextMenu";
import { FolderIcon, folderMenuItems, PlusSmallIcon, ProjectIcon } from "./GroupBits";
import { GroupMenu, groupItems } from "./GroupMenu";
import { ChevronIcon, MachineIcon, MoreDotsIcon, NewFolderIcon, PinIcon, PlusCircleIcon, StarIcon } from "./Icons";
import { useLabelKeys } from "./LabelDot";
import { Select } from "./Select";
import { SessionDecisions } from "./SessionDecisions";
import { OutcomeDot, SessionSubjectIcon, SessionTitleIcon } from "./SessionIcon";
import "../styles/sidetree.css";

/** Rows under one parent shown before Show N more. */
export const KIDS_SHOWN = 3;

// Keep unused constant lint clean if referenced only for docs.
void DRAG_SLOP_PX;

// ----- the rows as drawn -----

/** One session row as drawn, top to bottom (the keys and the drag walk these). */
interface Drawn {
  node: TreeNode;
  group: Group;
  hasKids: boolean;
  folded: boolean;
  /** The row it is drawn under, when it is drawn under one. */
  up?: string;
  /** Custom folder id when drawn inside a folder. */
  folderId?: string;
  /** Fold key of the containing project or time bucket. */
  shelf?: string;
}

interface Drag {
  key: SessionKey;
  title: string;
  s: SessionSummary;
  target: Target | null;
  touch: boolean;
  /** Where the pointer was at the lift: the chip's first place. */
  x: number;
  y: number;
}

const chipPos = (x: number, y: number, touch: boolean): string =>
  touch
    ? `translate(${Math.round(x - 24)}px, ${Math.round(y - 64)}px)`
    : `translate(${Math.round(x + 16)}px, ${Math.round(y - 14)}px)`;

/** The lamp at a row's end: the board's glyph where the state asks for one. */
function Lamp({
  s,
  unread,
  rolled,
  size,
  outcome,
}: {
  outcome: ConfirmedOutcome | null;
  s: SessionSummary;
  unread: boolean;
  rolled?: Loud;
  size: number;
}) {
  // From under a folded row: the loudest there, drawn as its own row would draw it.
  if (rolled === "needs_you" || rolled === "working" || rolled === "stale")
    return <StateDot state={rolled} size={size} decorative />;
  if (rolled === "unread")
    return <StateDot state={s.state === "done" ? "done" : "idle"} size={size} decorative unread />;
  if (s.state === "needs_you" || s.state === "working" || s.state === "stale")
    return <StateDot state={s.state} size={size} decorative />;
  // News unread: the Board's own mark for it, the glyph drawn as an ink disc.
  if (unread) return <StateDot state={s.state} size={size} decorative unread />;
  return outcome ? <OutcomeDot outcome={outcome} size={size} /> : null;
}

/** Rolled-up lamp for a collapsed custom folder or project group. */
function GroupLamp({ loud, size }: { loud: Loud; size: number }) {
  if (loud === "needs_you" || loud === "working" || loud === "stale")
    return <StateDot state={loud} size={size} decorative />;
  if (loud === "unread") return <StateDot state="idle" size={size} decorative unread />;
  return null;
}

/** What a screen reader hears after the title. */
const stateWords = (s: SessionSummary, unread: boolean, outcome: ConfirmedOutcome | null): string =>
  s.state === "needs_you"
    ? ", needs you"
    : s.state === "working"
      ? ", working"
      : s.state === "stale"
        ? ", stale"
        : unread
          ? ", unread"
          : outcome
            ? `, ${outcome === "open_pr" ? "open PR" : outcome}`
            : "";

const loudWords = (l: Loud): string =>
  l === "needs_you"
    ? ", needs you"
    : l === "working"
      ? ", working"
      : l === "stale"
        ? ", stale"
        : l === "unread"
          ? ", unread"
          : "";

/** What a folded row holds, in words: how many, and how many of the loudest kind. */
function foldWords(r: Rolled): string {
  if (r.inside === 0) return "";
  const n = r.inside;
  const kind =
    r.loud === "needs_you"
      ? `${r.needs} ${r.needs === 1 ? "needs" : "need"} you`
      : r.loud === "working"
        ? `${r.working} working`
        : r.loud === "stale"
          ? `${r.stale} stale`
          : r.loud === "unread"
            ? `${r.unread} unread`
            : "";
  return `, ${n} inside${kind ? `, ${kind}` : ""}`;
}
const NO_ROWS: readonly SessionSummary[] = [];

/** The Machines page's own mark, small: this session runs on another computer. */
function AwayMark() {
  return (
    <span className="stree-away" aria-hidden="true">
      <MachineIcon size={12} />
    </span>
  );
}

/** A pin, for the place a held row is pinned. */
function PinGlyph() {
  return <PinIcon size={16} className="stree-new-glyph" />;
}

function Chevron() {
  return <ChevronIcon size={12} />;
}

/** A drawer owns the history entry and dismisses even on a tap of the current row. */
export const TreeOpener = createContext<((key: SessionKey, how: OpenHow) => void) | null>(null);

export const SessionTree = memo(function SessionTree({
  open,
  touch,
  between,
  filter,
  grouping,
  foot,
}: {
  open: SessionKey | null;
  filter?: (s: SessionSummary) => boolean;
  /** Compact Organized owns its switcher and always draws a project layout. */
  grouping?: Exclude<SidebarGroup, "time">;
  touch: boolean;
  /** Drawn between New session and the list, outside its scroll (the touch sidebar's pages). */
  between?: ReactNode;
  /** Drawn under the list, outside its scroll (the Usage line). */
  foot?: ReactNode;
}) {
  const store = useStore();
  const openFromDrawer = useContext(TreeOpener);
  const openRow = openFromDrawer ?? openSession;
  const settings = useAppSettings();
  const { sidebarGroup, focusProject, contextualIcons } = settings;
  const lens = effectiveLens(settings);
  const mode = grouping ?? sidebarGroup;
  const focus = mode === "focus";
  const time = mode === "time";
  const today = useToday();
  // Only what the tree draws: a control frame, a viewer or the stats redraw nothing here.
  const sessions = useSyncExternalStore(store.subscribe, () => store.get().sessions);
  const machines = useSyncExternalStore(store.subscribe, () => store.get().machines);
  const arrangement = useSyncExternalStore(store.subscribe, () => store.get().arrangement);
  const marks = useSyncExternalStore(store.subscribe, () => store.get().marks);
  const snapshotAt = useSyncExternalStore(store.subscribe, () => store.get().snapshotAt);
  const behind = useBehind();
  const hidden = useHidden();
  const hid = useCallback(
    (s: SessionSummary) => isHidden(hidden, s.key, s.stateSince, s.state === "needs_you"),
    [hidden],
  );
  const all = useMemo(
    () => [...sessions.values()].filter((s) => !isEmptySession(s) && (!filter || filter(s))),
    [sessions, filter],
  );
  // Loaded as the Board is: the first snapshot is in, and an account's history is not
  // still coming into an empty list. Before that the headings stand with no rows and no
  // "None yet"; a reconnect keeps the rows it has (the store keeps them until the next
  // snapshot replaces them).
  const loaded = !!snapshotAt && !(behind && all.length === 0);
  const tree = useMemo(
    () =>
      arrangeTree({
        all,
        arrangement,
        drawn: (p) => !hid(p),
        needs: (c) => c.state === "needs_you" && !hid(c),
      }),
    [all, arrangement, hid],
  );
  // What is under each row, rolled up: a folded row carries the loudest of it, and the
  // sidebar's three-block order reads the same walk (lib/tree.ts).
  const unreadOf = useCallback((x: SessionSummary) => isUnread(x, marks), [marks]);
  const roll = useMemo(() => rollUp(tree.roots, { unread: unreadOf, drawn: (x) => !hid(x) }), [tree, unreadOf, hid]);
  // The open row keeps its starting block while it stays open, so answering a prompt or
  // sending a message never jumps it out from under you.
  const frozenRef = useRef<(FrozenRow & { time: { key: SessionKey; rank: TimeRank } }) | null>(null);
  if (!open) {
    frozenRef.current = null;
  } else if (frozenRef.current?.key !== open) {
    const node = tree.nodes.get(open);
    if (node) {
      let root = node;
      while (root.parent) root = tree.nodes.get(root.parent)!;
      frozenRef.current = {
        key: open,
        block: sidebarBlock(node, roll),
        time: { key: root.s.key, rank: timeRank(root, (s) => !hid(s)) },
      };
    } else frozenRef.current = null;
  }
  const frozen = frozenRef.current;

  const pinSet = useMemo(() => new Set(arrangement.pinned), [arrangement.pinned]);
  const folders = useMemo(() => (time ? [] : (arrangement.folders ?? [])), [time, arrangement.folders]);
  const inFolder = useMemo(() => arrangement.inFolder ?? {}, [arrangement.inFolder]);
  const folderIdSet = useMemo(() => new Set(folders.map((f) => f.id)), [folders]);

  const pinned = useMemo(
    () =>
      arrangement.pinned.map((k) => tree.nodes.get(k)).filter((n): n is TreeNode => !!n && n.level === 0 && !hid(n.s)),
    [arrangement.pinned, tree, hid],
  );

  // Root sessions grouped into each custom folder (sorted by sidebarOrder).
  const folderRoots = useMemo(() => {
    const map = new Map<string, TreeNode[]>();
    if (!folders.length) return map;
    for (const f of folders) map.set(f.id, []);
    for (const n of tree.roots) {
      if (pinSet.has(n.s.key) || hid(n.s)) continue;
      const fid = inFolder[n.s.key];
      if (fid && map.has(fid)) map.get(fid)!.push(n);
    }
    for (const [fid, list] of map) map.set(fid, sidebarOrder(list, roll, frozen));
    return map;
  }, [folders, inFolder, tree, pinSet, hid, roll, frozen]);

  // Time draws foldered roots alongside their peers and puts the folder name on the row.
  const roots = useMemo(() => {
    const visible = tree.roots.filter((n) => {
      if (pinSet.has(n.s.key) || hid(n.s)) return false;
      const fid = inFolder[n.s.key];
      return !fid || !folderIdSet.has(fid);
    });
    return time ? visible : sidebarOrder(visible, roll, frozen);
  }, [tree, pinSet, hid, inFolder, folderIdSet, roll, frozen, time]);

  // Inline create / rename state for custom folders and session titles on desktop.
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [folderDraft, setFolderDraft] = useState("");
  const [renamingSessionKey, setRenamingSessionKey] = useState<SessionKey | null>(null);
  const [sessionDraft, setSessionDraft] = useState("");
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const settledEdit = useRef(false);
  const returnFocusTo = useRef<HTMLElement | null>(null);
  const editingFolderRef = useRef(false);
  editingFolderRef.current = creatingFolder || renamingFolderId !== null || renamingSessionKey !== null;

  const focusRowNextFrame = useCallback((key: string, force: boolean) => {
    requestAnimationFrame(() => {
      if (!force) {
        const cur = document.activeElement;
        if (cur && cur !== document.body && !box.current?.contains(cur)) return;
      }
      const el = box.current?.querySelector<HTMLElement>(
        `[data-tree-row="${CSS.escape(key)}"], [data-group-row="${CSS.escape(key)}"]`,
      );
      if (!el) return;
      hadFocus.current = true;
      focusedEl.current = el;
      setFocusKey(key);
      el.focus({ preventScroll: true });
    });
  }, []);

  const cancelFolderEdit = useCallback(() => {
    if (settledEdit.current) return;
    settledEdit.current = true;
    const prev = returnFocusTo.current;
    returnFocusTo.current = null;
    setCreatingFolder(false);
    setRenamingFolderId(null);
    setFolderDraft("");
    setRenamingSessionKey(null);
    setSessionDraft("");
    requestAnimationFrame(() => {
      if (prev?.isConnected) prev.focus({ preventScroll: true });
    });
  }, []);
  const cancelFolderEditRef = useRef(cancelFolderEdit);
  cancelFolderEditRef.current = cancelFolderEdit;

  // Registered on mount (before Shell's overlayShown listener) so Esc cancels inline folder
  // or session create/rename without closing a narrow desktop sidebar overlay.
  useEffect(() => {
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !editingFolderRef.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelFolderEditRef.current();
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
  }, []);

  useEffect(() => {
    if (!creatingFolder && !renamingFolderId && !renamingSessionKey) return;
    const inp = inlineInputRef.current;
    if (!inp) return;
    inp.focus({ preventScroll: true });
    if (renamingFolderId || renamingSessionKey) inp.select();
  }, [creatingFolder, renamingFolderId, renamingSessionKey]);

  const startCreateFolder = useCallback(() => {
    if (touch || time) {
      requestFolderPrompt({ mode: "create" });
      return;
    }
    returnFocusTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    settledEdit.current = false;
    setRenamingFolderId(null);
    setRenamingSessionKey(null);
    setSessionDraft("");
    setFolderDraft("");
    setCreatingFolder(true);
  }, [touch, time]);

  const startRenameFolder = useCallback(
    (f: ArrangementFolder) => {
      if (touch) {
        requestFolderPrompt({ mode: "rename", folderId: f.id, initialName: f.name });
        return;
      }
      const fk = `f:${f.id}`;
      returnFocusTo.current =
        box.current?.querySelector<HTMLElement>(`[data-group-row="${CSS.escape(fk)}"]`) ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      settledEdit.current = false;
      setCreatingFolder(false);
      setRenamingSessionKey(null);
      setSessionDraft("");
      setFolderDraft(f.name);
      setRenamingFolderId(f.id);
    },
    [touch],
  );

  const startRenameSession = useCallback(
    (s: SessionSummary) => {
      if (touch) {
        requestSessionRename(s.key, { fromTree: true });
        return;
      }
      returnFocusTo.current =
        box.current?.querySelector<HTMLElement>(`[data-tree-row="${CSS.escape(s.key)}"]`) ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      settledEdit.current = false;
      setCreatingFolder(false);
      setRenamingFolderId(null);
      setFolderDraft("");
      setSessionDraft(sessionTitle(s));
      setRenamingSessionKey(s.key);
    },
    [touch],
  );

  const commitSessionRename = useCallback(
    (key: SessionKey, fromKey = false) => {
      if (settledEdit.current) return;
      settledEdit.current = true;
      returnFocusTo.current = null;
      const text = sessionDraft.trim();
      const hadCustom = !!store.get().arrangement.titles?.[key];
      setRenamingSessionKey(null);
      setSessionDraft("");
      if (text || hadCustom) {
        calmNextCommit();
        renameSession(store, key, text || null);
      }
      focusRowNextFrame(key, fromKey);
    },
    [sessionDraft, store, focusRowNextFrame],
  );

  const commitFolderCreate = useCallback(
    (fromKey = false) => {
      if (settledEdit.current) return;
      settledEdit.current = true;
      const prev = returnFocusTo.current;
      returnFocusTo.current = null;
      const text = folderDraft.trim();
      setCreatingFolder(false);
      setFolderDraft("");
      if (text) {
        calmNextCommit();
        const created = createFolder(store, text);
        if (created) {
          focusRowNextFrame(`f:${created.id}`, fromKey);
          return;
        }
      }
      if (fromKey) {
        requestAnimationFrame(() => {
          if (prev?.isConnected) prev.focus({ preventScroll: true });
        });
      }
    },
    [folderDraft, store, focusRowNextFrame],
  );

  const commitFolderRename = useCallback(
    (folderId: string, fromKey = false) => {
      if (settledEdit.current) return;
      settledEdit.current = true;
      returnFocusTo.current = null;
      const text = folderDraft.trim();
      setRenamingFolderId(null);
      setFolderDraft("");
      if (text) {
        calmNextCommit();
        renameFolder(store, folderId, text);
      }
      focusRowNextFrame(`f:${folderId}`, fromKey);
    },
    [folderDraft, store, focusRowNextFrame],
  );

  // Held still under the hand, as the board is: no row moves while the pointer is over
  // the list, the keyboard is in it or a row's menu is up; the person's own move lands at once.
  const box = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const listHold = useListHold(box, { idle: false });
  const lastOrder = useRef({ rev: arrangement.rev, mode });
  const changedMode = lastOrder.current.mode !== mode;
  const hold = (listHold || !!drag) && !changedMode && lastOrder.current.rev === arrangement.rev;
  useLayoutEffect(() => {
    lastOrder.current = { rev: arrangement.rev, mode };
  }, [arrangement.rev, mode]);
  const slots = useMemo(
    () =>
      time
        ? timeSlots(roots, { today, drawn: (s) => !hid(s), frozen: frozen?.time })
        : roots.map((node) => ({ node, bucket: "" })),
    [time, roots, today, hid, frozen],
  );
  const heldRoots = useHeldOrder(slots, slotKey, hold, slotGroup);
  const parents = useMemo(() => [...tree.nodes.values()].filter((n) => n.kids.length).map((n) => n.s.key), [tree]);
  const [folded, setFolded, setFoldedMany] = useTreeFolds(parents);
  const [moreProjects, setMoreProjects] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [revealed, setRevealed] = useState<string>();
  const groups = useMemo(
    () => groupByProject(roots, roll, { unread: unreadOf, frozen, overrides: arrangement.projectOverrides }),
    [roots, roll, unreadOf, frozen, arrangement.projectOverrides],
  );
  const contexts = useMemo(() => {
    const byKey = new Map<SessionKey, string>();
    if (!time) return byKey;
    const names = new Map(arrangement.folders?.map((f) => [f.id, f.name]));
    for (const group of groups) {
      for (const { s } of group.roots) {
        const folder = inFolder[s.key];
        const label = (folder && names.get(folder)) || (group.key !== "other" && group.label);
        if (label) byKey.set(s.key, label);
      }
    }
    return byKey;
  }, [time, groups, arrangement.folders, inFolder]);
  const suggestion = useRef<string | undefined>(undefined);
  const { priority, others } = useMemo(
    () => shelves(groups, arrangement.starredProjects ?? [], suggestion.current),
    [groups, arrangement.starredProjects],
  );
  if (!time && !arrangement.starredProjects?.length) suggestion.current = priority[0]?.key;

  const [finished, setFinished] = useState<string>();
  const active = groups.find((g) => g.key === focusProject) ?? priority[0];
  const projectOptions = useMemo(() => {
    if (!focus) return [];
    const stars = new Set(arrangement.starredProjects);
    // A new event can reorder shelves. Keep menu options still under the pointer.
    const sorted = [...groups].sort(
      (a, b) => Number(a.key === "other") - Number(b.key === "other") || a.label.localeCompare(b.label),
    );
    const options = stars.size ? [...priority, ...sorted.filter((g) => !stars.has(g.key))] : sorted;
    return options.map((g) => ({
      value: g.key,
      label: g.label,
      hint: String(g.count),
      icon: stars.has(g.key) ? <StarIcon size={13} /> : undefined,
    }));
  }, [focus, priority, groups, arrangement.starredProjects]);
  const chooseProject = (key: string) => {
    setSettings({ focusProject: key });
    setFinished(undefined);
  };
  const visibleGroups = useMemo(
    () => (focus && active ? [active] : moreProjects ? [...priority, ...others] : priority),
    [focus, active, moreProjects, priority, others],
  );
  const shelfSize = useRegular() ? 12 : SHELF_SIZE;
  const projectGroups = useMemo(() => {
    if (time) return [];
    const order = hold ? new Map(heldRoots.map((h, i) => [h.key, i])) : null;
    return visibleGroups.map((g) => {
      const ordered = order
        ? [...g.roots].sort((a, b) => (order.get(a.s.key) ?? 0) - (order.get(b.s.key) ?? 0))
        : g.roots;
      const done = focus ? ordered.filter((n) => tree.sectionOf(n.s) === "done") : [];
      const current = focus ? ordered.filter((n) => tree.sectionOf(n.s) !== "done") : ordered;
      const visible = focus
        ? finished === g.key
          ? [...current, ...done]
          : current
        : shelfRows(current, expanded.has(`p:${g.key}`), revealed, shelfSize);
      return { ...g, foldKey: `p:${g.key}`, shown: visible, done, openCount: current.length };
    });
  }, [time, visibleGroups, heldRoots, hold, expanded, revealed, focus, finished, tree, shelfSize]);
  const { pending, paired } = usePendingStarts();
  const buckets = useMemo(() => {
    if (!time) return [];
    const rows = heldRoots.filter((h) => !h.gone).map(({ item, group }) => ({ node: item.node, group }));
    return timeGroups(rows, roll, unreadOf, pending.length).map((g) => {
      const foldKey = `t:${g.id}`;
      const more = expanded.has(foldKey);
      const limit = more ? g.count : TIME_SHELF;
      const reserve = revealed && g.roots.some((n) => n.s.key === revealed) ? 1 : 0;
      const starting = g.id === "today" ? pending.slice(0, limit - reserve) : [];
      const shown = shelfRows(g.roots, more, revealed, limit - starting.length);
      return { ...g, foldKey, starting, shown };
    });
  }, [time, heldRoots, roll, unreadOf, pending, expanded, revealed]);
  const sessionShelves = time ? buckets : projectGroups;
  const starts = new Map<string, ControlActivity[]>();
  for (const a of time ? [] : pending) {
    const name = paired.find((m) => m.control?.machineId === a.machineId)?.name;
    const pg =
      a.cwd &&
      projectGroups.find(
        (g) =>
          (focus || !folded.has(g.foldKey)) &&
          g.roots.some(
            ({ s }) =>
              s.machine === name &&
              projectOf(s).key === g.key &&
              s.cwd &&
              projectOf({ cwd: s.cwd }).key === projectOf({ cwd: a.cwd }).key,
          ),
      );
    const id = pg ? pg.key : "";
    const list = starts.get(id) ?? [];
    list.push(a);
    starts.set(id, list);
  }
  const toggleStar = (g: ProjectGroup, on: boolean) => {
    calmNextCommit();
    if (on) setFolded("p:" + g.key, false);
    else setMoreProjects(true);
    void store.patchArrangement({ starredProjects: { [g.key]: on } }).catch(() =>
      pushToast({
        id: "star-project",
        kind: "error",
        sticky: false,
        title: "Couldn’t save project priority",
        label: "error",
        at: Date.now(),
      }),
    );
  };
  const latestFolds = useRef(folded);
  latestFolds.current = folded;
  const [allKids, setAllKids] = useState<ReadonlySet<SessionKey>>(new Set());
  const kidsOf = useCallback(
    (n: TreeNode) =>
      sidebarOrder(
        n.kids.filter((k) => !hid(k.s)),
        roll,
        frozen,
      ),
    [hid, roll, frozen],
  );
  const parentKeysIn = useCallback(
    (nodes: readonly TreeNode[]): SessionKey[] => {
      const out: SessionKey[] = [];
      const walk = (n: TreeNode) => {
        const kids = kidsOf(n);
        if (kids.length > 0) out.push(n.s.key);
        for (const k of kids) walk(k);
      };
      for (const n of nodes) walk(n);
      return out;
    },
    [kidsOf],
  );
  /** The sessions a folded row stands for: every one under it this device draws. */
  const underOf = useCallback(
    (key: SessionKey): SessionSummary[] => {
      const out: SessionSummary[] = [];
      const walk = (n: TreeNode | undefined) => {
        for (const k of n ? kidsOf(n) : []) {
          out.push(k.s);
          walk(k);
        }
      };
      walk(tree.nodes.get(key));
      return out;
    },
    [tree, kidsOf],
  );

  // Rolled-up loudness per custom folder.
  const folderLoud = useMemo(() => {
    const out = new Map<string, Loud>();
    for (const f of folders) {
      let l: Loud = "none";
      for (const n of folderRoots.get(f.id) ?? []) {
        l = louder(l, loudOf(n.s, unreadOf));
        l = louder(l, roll.get(n.s.key)?.loud ?? "none");
      }
      out.set(f.id, l);
    }
    return out;
  }, [folders, folderRoots, unreadOf, roll]);

  // The session rows as drawn, for the keys and the drag.
  const drawn = useMemo(() => {
    const out: Drawn[] = [];
    const walk = (n: TreeNode, group: Group, up?: string, folderId?: string, shelf?: string) => {
      const kids = kidsOf(n);
      const isFolded = kids.length > 0 && folded.has(n.s.key);
      out.push({
        node: n,
        group,
        hasKids: kids.length > 0,
        folded: isFolded,
        ...(up ? { up } : {}),
        ...(folderId ? { folderId } : {}),
        ...(shelf ? { shelf } : {}),
      });
      if (isFolded) return;
      const shown = allKids.has(n.s.key) ? kids : kids.slice(0, KIDS_SHOWN);
      for (const k of shown) walk(k, group, n.s.key, folderId, shelf);
    };
    for (const n of pinned) walk(n, "pinned");
    for (const f of folders) {
      const fk = `f:${f.id}`;
      if (folded.has(fk)) continue;
      for (const n of folderRoots.get(f.id) ?? []) walk(n, "folder", fk, f.id);
    }
    for (const { foldKey, shown } of sessionShelves) {
      if (!focus && folded.has(foldKey)) continue;
      for (const n of shown) walk(n, "sessions", foldKey, undefined, foldKey);
    }
    return out;
  }, [pinned, folders, folderRoots, sessionShelves, kidsOf, folded, allKids, focus]);

  // ----- focus: one row in the tab order, the arrows walk the rest -----
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const navKeys = useMemo(() => {
    const out: string[] = [];
    const byFolder = new Map<string, string[]>();
    const byShelf = new Map<string, string[]>();

    for (const d of drawn) {
      const k = d.node.s.key;
      if (d.group === "pinned") {
        out.push(k);
      } else if (d.group === "folder" && d.folderId) {
        let list = byFolder.get(d.folderId);
        if (!list) {
          list = [];
          byFolder.set(d.folderId, list);
        }
        list.push(k);
      } else if (d.shelf) {
        let list = byShelf.get(d.shelf);
        if (!list) {
          list = [];
          byShelf.set(d.shelf, list);
        }
        list.push(k);
      }
    }
    for (const f of folders) {
      out.push(`f:${f.id}`);
      for (const k of byFolder.get(f.id) ?? []) out.push(k);
    }
    for (const { foldKey } of sessionShelves) {
      out.push(foldKey);
      for (const k of byShelf.get(foldKey) ?? []) out.push(k);
    }
    return out;
  }, [drawn, folders, sessionShelves]);
  const navKeySet = useMemo(() => new Set(navKeys), [navKeys]);
  const hasNavKey = (k: string | null | undefined) => !!k && navKeySet.has(k);
  const firstNavKey = navKeys[0];
  const tabKey = hasNavKey(focusKey) ? focusKey : hasNavKey(open) ? open : firstNavKey;
  const rowEl = (key: string) =>
    box.current?.querySelector<HTMLElement>(
      `[data-tree-row="${CSS.escape(key)}"], [data-group-row="${CSS.escape(key)}"]`,
    );
  // A move by the keys or the menu draws the row in another list: the focus goes with it.
  const hadFocus = useRef(false);
  /** The row element that last had the focus: only its leaving the page (a move drew the
   *  row anew) sends the focus after the row; a Tab or a click away leaves it connected. */
  const focusedEl = useRef<HTMLElement | null>(null);
  /** Where the focused row (session, folder, or project header) was in nav order: a row
   *  that leaves the list (hidden, forgotten, deleted folder) hands focus to its neighbor. */
  const lastIndex = useRef(0);
  const focusAt = focusKey ? navKeys.indexOf(focusKey) : -1;
  if (focusAt >= 0) lastIndex.current = focusAt;
  useLayoutEffect(() => {
    if (!focusKey || !hadFocus.current) return;
    if (focusedEl.current?.isConnected) return;
    const a = document.activeElement;
    if (a && a !== document.body) {
      if (!box.current?.contains(a)) hadFocus.current = false;
      return;
    }
    const here = rowEl(focusKey);
    if (here) {
      here.focus({ preventScroll: true });
      return;
    }
    const next = navKeys[Math.min(lastIndex.current, navKeys.length - 1)] ?? firstNavKey;
    if (!next) return;
    setFocusKey(next);
    rowEl(next)?.focus({ preventScroll: true });
  });
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    const here = e.target as HTMLElement;
    if (!here.matches?.("[data-tree-nav]")) return;
    // Modified arrows/keys belong to the shortcut dispatcher (⌥←/⌥→, ⌃⌘←/⌃⌘→, ⇧↵, ⌘↵).
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    cancelAnimationFrame(landFrame.current);
    // The rows as drawn, in all lists, including folder/project headers and Show more rows.
    const items = [...(box.current?.querySelectorAll<HTMLElement>("[data-tree-nav]") ?? [])];
    const i = items.indexOf(here);
    const key = here.dataset.treeRow;
    const groupKey = here.dataset.groupRow;
    if (focus && groupKey?.startsWith("p:") && ["Enter", " ", "ArrowLeft"].includes(e.key)) return;
    const kids = here.hasAttribute("data-has-kids");
    const isFolded = here.getAttribute("aria-expanded") === "false";
    let to: HTMLElement | undefined;
    switch (e.key) {
      case "ArrowDown":
        to = items[i + 1];
        break;
      case "ArrowUp":
        to = items[i - 1];
        break;
      case "Home":
        to = items[0];
        break;
      case "End":
        to = items[items.length - 1];
        break;
      case "ArrowRight":
        if (groupKey) {
          if (isFolded) {
            calmNextCommit();
            setFolded(groupKey, false);
          } else if (items[i + 1]?.dataset.up === groupKey) to = items[i + 1];
          else return;
        } else if (key && kids && isFolded) {
          calmNextCommit();
          setFolded(key, false);
        } else if (kids) to = items[i + 1];
        else return;
        break;
      case "ArrowLeft":
        if (groupKey) {
          if (!isFolded) {
            calmNextCommit();
            setFolded(groupKey, true);
          } else return;
        } else if (key && kids && !isFolded) {
          calmNextCommit();
          setFolded(key, true);
        } else if (here.dataset.up) to = rowEl(here.dataset.up) ?? undefined;
        else return;
        break;
      case "Enter":
        if (groupKey) {
          calmNextCommit();
          setFolded(groupKey, !isFolded);
          break;
        }
        // A row's ↵, ⇧↵ and ⌘↵ are the Lists keys (below); Show N more presses itself.
        if (key) return;
        here.click();
        break;
      case " ":
        if (groupKey) {
          calmNextCommit();
          setFolded(groupKey, !isFolded);
        } else if (key) openSplit(key, { preview: true });
        else here.click();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (to) {
      const nextKey = to.dataset.treeRow ?? to.dataset.groupRow;
      if (nextKey) setFocusKey(nextKey);
      to.focus();
      if (time) to.scrollIntoView({ block: "nearest" });
    }
  };

  // ----- the Lists keys, on the row the focus is on (the tree owns them: data-keys-own) -----
  /** The session of the row with the focus, when the focus is on one of the tree's rows. */
  const focusedRow = (): SessionSummary | undefined => {
    const a = document.activeElement as HTMLElement | null;
    const k = a && box.current?.contains(a) ? a.getAttribute("data-tree-row") : null;
    return k ? store.get().sessions.get(k) : undefined;
  };
  const step = (d: 1 | -1) => {
    const a = document.activeElement as HTMLElement | null;
    if (!a || !box.current?.contains(a)) return false;
    cancelAnimationFrame(landFrame.current);
    const items = [...box.current.querySelectorAll<HTMLElement>("[data-tree-nav]")];
    const to = items[items.indexOf(a) + d];
    if (!to) return;
    const nextKey = to.dataset.treeRow ?? to.dataset.groupRow;
    if (nextKey) setFocusKey(nextKey);
    to.focus();
  };
  const own = { within: box };
  useShortcut("list.down", () => step(1), own);
  useShortcut("list.up", () => step(-1), own);
  const openFocused = (how: "primary" | "other" | "background") => {
    const s = focusedRow();
    if (!s) return false;
    openRow(s.key, how);
  };
  useShortcut("list.open", () => openFocused("primary"), own);
  useShortcut("list.beside", () => openFocused("other"), own);
  useShortcut("list.background", () => openFocused("background"), own);
  useShortcut(
    "list.menu",
    () => {
      const a = document.activeElement as HTMLElement | null;
      const el =
        a && box.current?.contains(a) && (a.hasAttribute("data-tree-row") || a.hasAttribute("data-group-row"))
          ? a
          : null;
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const ce = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: r.left + 24,
        clientY: r.bottom,
      });
      el.dispatchEvent(Object.assign(ce, { __kbd: true }));
    },
    own,
  );
  useUnreadKeys(() => {
    const s = focusedRow();
    if (!s) return [];
    // A folded row: what its glyph stands for is read or unread with it.
    if (!latestFolds.current.has(s.key)) return [s];
    const marks = store.get().marks;
    // Every one with news, read at once; with no news there, the row's own toggle.
    const news = [s, ...underOf(s.key)].filter((x) => isUnread(x, marks));
    return news.length ? news : [s];
  }, own);
  // The row leaves the list: the focus goes to the one that took its place (below).
  useHideKeys(focusedRow, () => {}, own);
  useLabelKeys(() => {
    const s = focusedRow();
    return s ? [s.key] : [];
  }, own);

  // ----- Session tree outliner chords (lib/shortcuts.ts 'Session tree' group) -----
  const foldSubtree = useCallback(
    (key: SessionKey, fold: boolean, calm: boolean): boolean => {
      const node = live.current.tree.nodes.get(key);
      if (!node) return false;
      const keys = parentKeysIn([node]);
      if (keys.length === 0) return false;
      if (calm) calmNextCommit();
      setFoldedMany(keys, fold);
      return true;
    },
    [parentKeysIn, setFoldedMany],
  );
  useShortcut(
    "tree.moveIn",
    () => {
      const s = focusedRow();
      if (!s) return false;
      const { drawn: rows } = live.current;
      const idx = rows.findIndex((d) => d.node.s.key === s.key);
      if (idx <= 0) return false;
      const cur = rows[idx]!;
      let above: SessionKey | null = null;
      for (let j = idx - 1; j >= 0; j--) {
        const d = rows[j]!;
        if (
          d.group !== cur.group ||
          d.folderId !== cur.folderId ||
          d.shelf !== cur.shelf ||
          d.node.level < cur.node.level
        )
          break;
        if (d.node.level === cur.node.level) {
          above = d.node.s.key;
          break;
        }
      }
      if (!above) return false;
      calmNextCommit();
      return arrange(store, s.key, { kind: "under", parent: above }, { source: "key" }) ? undefined : false;
    },
    own,
  );
  useShortcut(
    "tree.moveOut",
    () => {
      const s = focusedRow();
      if (!s) return false;
      const node = live.current.tree.nodes.get(s.key);
      if (!node?.parent) return false;
      const grand = live.current.tree.nodes.get(node.parent)?.parent;
      const move = grand ? ({ kind: "under", parent: grand } as const) : ({ kind: "top" } as const);
      calmNextCommit();
      return arrange(store, s.key, move, { source: "key" }) ? undefined : false;
    },
    own,
  );
  useShortcut(
    "tree.pin",
    () => {
      const s = focusedRow();
      if (!s) return false;
      const isPinned = store.get().arrangement.pinned.includes(s.key);
      calmNextCommit();
      return arrange(store, s.key, { kind: isPinned ? "unpin" : "pin" }, { source: "key" }) ? undefined : false;
    },
    own,
  );
  useShortcut(
    "tree.rename",
    () => {
      const s = focusedRow();
      if (s) {
        startRenameSession(s);
        return;
      }
      const fid = focusedEl.current?.dataset.folderId;
      const folder = fid ? store.get().arrangement.folders?.find((f) => f.id === fid) : undefined;
      if (folder) {
        startRenameFolder(folder);
        return;
      }
      return false;
    },
    own,
  );
  useShortcut(
    "tree.moveUnder",
    () => {
      const s = focusedRow();
      if (!s) return false;
      if (moveTargets(live.current.tree, s.key).length === 0) return false;
      requestMoveUnder(s.key, { fromTree: true });
    },
    own,
  );
  useShortcut(
    "tree.moveFolder",
    () => {
      const s = focusedRow();
      if (!s) return false;
      requestMoveFolder(s.key, { fromTree: true });
    },
    own,
  );
  useShortcut(
    "tree.newFolder",
    () => {
      startCreateFolder();
    },
    own,
  );
  useShortcut(
    "tree.unfoldAll",
    () => {
      const s = focusedRow();
      return s && foldSubtree(s.key, false, true) ? undefined : false;
    },
    own,
  );
  useShortcut(
    "tree.foldAll",
    () => {
      const s = focusedRow();
      return s && foldSubtree(s.key, true, true) ? undefined : false;
    },
    own,
  );

  // Heading menus unfold or fold families in their section.
  const onSectionTouchDown = useTouchMenu(touch);
  const sectionMenu = (nodes: readonly TreeNode[], extraGroupKeys?: readonly string[]): MenuList | null => {
    const keys = [...(extraGroupKeys ?? []), ...parentKeysIn(nodes)];
    if (keys.length === 0) return null;
    const anyFolded = keys.some((k) => latestFolds.current.has(k));
    const anyOpen = keys.some((k) => !latestFolds.current.has(k));
    return [
      { label: "Unfold all", disabled: !anyFolded, run: () => setFoldedMany(keys, false) },
      { label: "Fold all", disabled: !anyOpen, run: () => setFoldedMany(keys, true) },
    ];
  };
  const pinnedHeadingMenu = useContextMenu(() => sectionMenu(pinned), { title: () => "Pinned" });
  const sessionsHeading = useRef<HTMLHeadingElement>(null);
  const switchGrouping = (sidebarGroup: SidebarGroup) => {
    calmNextCommit();
    setSettings({ sidebarGroup });
  };
  useLayoutEffect(() => {
    if (!changedMode) return;
    calmNextCommit();
    sessionsHeading.current?.scrollIntoView({ block: "nearest" });
  }, [changedMode, mode]);
  const sessionsHeadingMenu = useContextMenu(
    () => {
      const keys = time ? buckets.map((g) => g.foldKey) : groups.map((g) => `p:${g.key}`);
      const folds = sectionMenu(roots, keys);
      if (grouping) return folds;
      return [
        { label: "Group by", items: groupItems({ kind: "sidebar", value: mode, onChange: switchGrouping }) },
        ...(folds ?? []),
      ];
    },
    { title: () => "Sessions" },
  );
  const foldersHeadingMenu = useContextMenu(
    () => [
      { label: "New folder…", action: "tree.newFolder", run: startCreateFolder },
      ...(folders.length > 0
        ? [
            { sep: true as const },
            {
              label: "Unfold all",
              disabled: !folders.some((f) => latestFolds.current.has(`f:${f.id}`)),
              run: () =>
                setFoldedMany(
                  folders.map((f) => `f:${f.id}`),
                  false,
                ),
            },
            {
              label: "Fold all",
              disabled: !folders.some((f) => !latestFolds.current.has(`f:${f.id}`)),
              run: () =>
                setFoldedMany(
                  folders.map((f) => `f:${f.id}`),
                  true,
                ),
            },
          ]
        : []),
    ],
    { title: () => "Folders" },
  );

  // ----- what a move did, said, and where focus and scroll land -----
  const [said, setSaid] = useState("");
  const pendingLand = useRef<{ key: SessionKey; source: ArrangeSource } | null>(null);
  const landFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(landFrame.current), []);
  const focusAfterExpand = useRef<SessionKey | null>(null);
  useLayoutEffect(() => {
    const next = focusAfterExpand.current;
    if (!next) return;
    const el = rowEl(next);
    if (!el) return;
    focusAfterExpand.current = null;
    hadFocus.current = true;
    focusedEl.current = el;
    setFocusKey(next);
    el.focus({ preventScroll: true });
  });
  useEffect(
    () =>
      onArranged((words, what) => {
        // The same words twice are said twice.
        setSaid("");
        requestAnimationFrame(() => setSaid(words));
        // Moved under a parent: the parent opens, and its ancestors, so the row is in sight.
        if (what?.move.kind === "under") revealRef.current(what.move.parent, what.key);
        // Moved into a custom folder: expand that folder so the row is in sight.
        if (!time && what?.move.kind === "folder") setFolded(`f:${what.move.folderId}`, false);
        if (what?.source) pendingLand.current = { key: what.key, source: what.source };
      }),
    [setFolded, time],
  );
  // After a pointer drop: focus without scrolling, then once FLIP settles scroll once only
  // if the landed row is out of view. After a key, menu or picker move: focus and scroll
  // in the next frame (after the picker's focus trap or menu releases).
  useLayoutEffect(() => {
    const land = pendingLand.current;
    if (!land) return;
    if (!rowEl(land.key)) revealRef.current(land.key);
    const el = rowEl(land.key);
    if (!el) return;
    pendingLand.current = null;
    if (land.source === "pointer") {
      hadFocus.current = true;
      focusedEl.current = el;
      setFocusKey(land.key);
      el.focus({ preventScroll: true });
      const settle = () => {
        const sc = scroller.current;
        const rowNow = rowEl(land.key);
        if (!sc || !rowNow) return;
        const sr = sc.getBoundingClientRect();
        const rr = rowNow.getBoundingClientRect();
        const inset = time ? Number.parseFloat(getComputedStyle(rowNow).scrollMarginTop) : 0;
        if (rr.top < sr.top + inset - 0.5 || rr.bottom > sr.bottom + 0.5) {
          rowNow.scrollIntoView({ block: "nearest" });
        }
      };
      const item = el.closest(".stree-item");
      const anims =
        reducedMotion() || !item || typeof item.getAnimations !== "function"
          ? []
          : item.getAnimations().filter((a) => a.playState === "running");
      if (anims.length === 0) settle();
      else void Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(settle);
      return;
    }
    const beforeEl = document.activeElement;
    cancelAnimationFrame(landFrame.current);
    landFrame.current = requestAnimationFrame(() => {
      landFrame.current = 0;
      const cur = document.activeElement;
      if (cur && cur !== beforeEl && box.current?.contains(cur)) return;
      const rowNow = rowEl(land.key);
      if (!rowNow) return;
      hadFocus.current = true;
      focusedEl.current = rowNow;
      setFocusKey(land.key);
      rowNow.focus({ preventScroll: true });
      rowNow.scrollIntoView({ block: "nearest" });
    });
  });

  // ----- a row is never lost: opening or moving one shows it -----
  /** Opening or moving a row reaches past both the child and shelf limits. */
  const reveal = (key: SessionKey, also?: SessionKey) => {
    const chain: SessionKey[] = [];
    for (let k: SessionKey | undefined = key; k; k = tree.nodes.get(k)?.parent) chain.push(k);
    for (const k of chain.slice(also ? 0 : 1)) setFolded(k, false);
    const path = also ? [also, ...chain] : chain;
    for (const [i, parent] of path.slice(1).entries()) {
      const node = tree.nodes.get(parent);
      if (node && kidsOf(node).findIndex((x) => x.s.key === path[i]) >= KIDS_SHOWN) {
        setAllKids((was) => (was.has(parent) ? was : new Set(was).add(parent)));
      }
    }
    const top = chain[chain.length - 1] ?? key;
    if (time) {
      const bucket = buckets.find((g) => g.roots.some((n) => n.s.key === top));
      if (bucket) {
        setRevealed(top);
        setFolded(bucket.foldKey, false);
      }
      return;
    }
    const fid = inFolder[top];
    if (fid && folderIdSet.has(fid)) {
      setFolded(`f:${fid}`, false);
    } else {
      const group = groups.find((g) => g.roots.some((n) => n.s.key === top));
      if (group) {
        setRevealed(top);
        if (focus) {
          if (focusProject !== group.key) setSettings({ focusProject: group.key });
          const root = tree.nodes.get(top);
          if (root && tree.sectionOf(root.s) === "done") setFinished(group.key);
        }
        if (!focus) setFolded("p:" + group.key, false);
        if (others.includes(group)) setMoreProjects(true);
      }
    }
  };
  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  // The session opened (from here, the Board, a notification): its row is drawn, filled and
  // in sight. Only on opening: state or arrangement changes never fold, unfold or scroll.
  const openKnown = !!open && tree.nodes.has(open);
  const toShow = useRef<SessionKey | null>(null);
  useEffect(() => {
    if (!open || !openKnown) return;
    revealRef.current(open);
    toShow.current = changedMode ? null : open;
  }, [open, openKnown, mode]);
  useEffect(() => {
    if (!toShow.current || hold) return;
    const el = rowEl(toShow.current);
    if (!el) return;
    toShow.current = null;
    el.scrollIntoView({ block: "nearest" });
  });

  // ----- the drag -----
  const scroller = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const live = useRef<Live>({ tree, all, arrangement, drawn, folded, time });
  live.current = { tree, all, arrangement, drawn, folded, time };
  /** A click right after a drag is not a click on the row. */
  const justDragged = useRef(false);
  const onRowDown = useDragStart({
    openRow,
    store,
    box,
    scroller,
    chip,
    line,
    live,
    setDrag,
    justDragged,
    unfold: (key) => setFolded(key, false),
  });

  // One set of handlers for every row, stable, so a row redraws only when what it shows does.
  const latest = useRef({
    setFocusKey,
    setFolded,
    foldSubtree,
    onRowDown,
    openRow,
    startRenameSession,
    setSessionDraft,
    commitSessionRename,
    cancelFolderEdit,
  });
  latest.current = {
    setFocusKey,
    setFolded,
    foldSubtree,
    onRowDown,
    openRow,
    startRenameSession,
    setSessionDraft,
    commitSessionRename,
    cancelFolderEdit,
  };
  const actions = useMemo<RowActions>(
    () => ({
      down: (e, s) => latest.current.onRowDown(e, s),
      focus: (key) => {
        hadFocus.current = true;
        focusedEl.current = document.activeElement as HTMLElement | null;
        latest.current.setFocusKey(key);
      },
      fold: (key, fold, deep) => {
        if (deep) latest.current.foldSubtree(key, fold, false);
        else latest.current.setFolded(key, fold);
      },
      click: (e, key) => {
        if (justDragged.current) {
          e.preventDefault();
          justDragged.current = false;
          return;
        }
        if (e.button !== 0) return;
        e.preventDefault();
        latest.current.openRow(key, howOf(e));
      },
      startRename: (s) => latest.current.startRenameSession(s),
      changeRenameDraft: (v) => latest.current.setSessionDraft(v),
      commitRename: (key, fromKey) => latest.current.commitSessionRename(key, fromKey),
      cancelRename: () => latest.current.cancelFolderEdit(),
    }),
    [],
  );

  const groupId = useId();
  const row = (
    n: TreeNode,
    group: Group,
    pos: number,
    size: number,
    parent?: TreeNode,
    folderId?: string,
    groupUp?: string,
    shortTitle?: string,
  ): ReactElement => {
    const s = n.s;
    const key = s.key;
    const kids = kidsOf(n);
    const isFolded = kids.length > 0 && folded.has(key);
    const shown = isFolded ? [] : allKids.has(key) ? kids : kids.slice(0, KIDS_SHOWN);
    const titles = shown.length
      ? childTitles(kids.map((k) => (arrangement.titles?.[k.s.key] ? "" : sessionTitle(k.s))))
      : [];
    const hiddenKids = kids.length - (isFolded ? kids.length : shown.length);
    // A family keeps a single activity mark even when expanded. For quieter
    // states, only roll up the children that are out of sight.
    const r = roll.get(key);
    let below: Loud = "none";
    if (isFolded || r?.loud === "needs_you" || r?.loud === "working") below = r?.loud ?? "none";
    else
      for (const k of kids.slice(shown.length))
        below = louder(louder(below, loudOf(k.s, unreadOf)), roll.get(k.s.key)?.loud ?? "none");
    const own = loudOf(s, unreadOf);
    const rolled = louder(own, below) !== own ? below : undefined;
    const inside = isFolded && r ? foldWords(r) : "";
    // Only a row under a session on another computer is marked (lib/tree.ts runsElsewhere).
    const away = runsElsewhere(tree, key);
    const id = `${groupId}-${group}-${folderId ?? ""}-${key}`;
    const ariaLevel = n.level + (groupUp ? 2 : 1);
    return (
      <TreeRow
        key={key}
        n={n}
        contextualIcons={contextualIcons}
        lens={lens}
        iconOverride={arrangement.icons?.[key]}
        group={group}
        folderId={folderId}
        ariaLevel={ariaLevel}
        pos={pos}
        size={size}
        open={key === open}
        tab={key === tabKey}
        unread={isUnread(s, marks)}
        rolled={rolled}
        shortTitle={shortTitle}
        context={contexts.get(key)}
        summary={
          isFolded && r
            ? r.inside +
              " " +
              (kids.some((x) => x.placed) ? "nested" : r.inside === 1 ? "subagent" : "subagents") +
              (r.needs ? " · " + r.needs + " waiting" : "")
            : undefined
        }
        inside={inside}
        under={isFolded ? underOf : undefined}
        away={away}
        hasKids={kids.length > 0}
        folded={isFolded}
        groupId={id}
        target={drag?.target?.kind === "on" && drag.target.key === key}
        lifted={drag?.key === key}
        touch={touch}
        up={parent?.s.key ?? groupUp}
        renaming={renamingSessionKey === key}
        renameDraft={renamingSessionKey === key ? sessionDraft : ""}
        renameInputRef={renamingSessionKey === key ? inlineInputRef : undefined}
        actions={actions}
      >
        {shown.length > 0 && (
          <KidGroup
            id={id}
            level={n.level}
            label={sessionTitle(s)}
            sig={`${shown.map((k) => k.s.key).join(",")}:${hiddenKids}`}
          >
            {shown.map((k, i) => row(k, group, i + 1, kids.length, n, folderId, groupUp, titles[i] || undefined))}
            {hiddenKids > 0 && !isFolded && (
              // biome-ignore lint/a11y/useKeyWithClickEvents: the tree has the keys (Enter and Space press it)
              <div
                role="treeitem"
                aria-level={ariaLevel + 1}
                tabIndex={-1}
                className="stree-more"
                data-tree-nav=""
                data-up={key}
                style={{ "--lvl": n.level + 1 } as CSSProperties}
                onClick={() => {
                  focusAfterExpand.current = kids[KIDS_SHOWN]?.s.key ?? null;
                  setAllKids((was) => new Set(was).add(key));
                }}
              >
                Show {hiddenKids} more
              </div>
            )}
          </KidGroup>
        )}
      </TreeRow>
    );
  };

  const listRef = useRef<HTMLDivElement>(null);
  const pinRef = useRef<HTMLDivElement>(null);
  // FLIP only needs to measure when the drawn row structure or fold state changes, not on
  // every text-delta SSE tick that leaves every row in place.
  const pinSig = useMemo(
    () =>
      drawn
        .filter((d) => d.group === "pinned")
        .map((d) => `${d.node.s.key}:${d.folded ? 1 : 0}`)
        .join("|"),
    [drawn],
  );
  const listSig = useMemo(
    () =>
      `${sessionShelves.map(({ foldKey }) => `${foldKey}:${folded.has(foldKey) ? 1 : 0}`).join(",")};${drawn
        .filter((d) => d.group === "sessions")
        .map((d) => `${d.shelf}:${d.node.s.key}:${d.folded ? 1 : 0}`)
        .join("|")}`,
    [sessionShelves, folded, drawn],
  );
  useFlip(listRef, 80, { move: 150, sig: listSig });
  useFlip(pinRef, 80, { move: 150, sig: pinSig });
  const anyFolderSessions = folders.some((f) => (folderRoots.get(f.id)?.length ?? 0) > 0);
  const empty = drawn.length === 0 && (time ? !buckets.length : !heldRoots.length) && !anyFolderSessions;
  const showMore = (foldKey: string, count: number, limit: number) =>
    count > limit && (
      <button
        type="button"
        className="stree-more-btn shelf-more"
        data-tree-nav=""
        data-up={foldKey}
        aria-expanded={expanded.has(foldKey)}
        onClick={() => {
          setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(foldKey)) next.delete(foldKey);
            else next.add(foldKey);
            return next;
          });
        }}
      >
        {expanded.has(foldKey) ? "Show fewer" : `Show ${count - limit} more`}
      </button>
    );
  // While a row is held up, New session's row (fixed, always in view) is where it is pinned:
  // the same height, so nothing in the list moves when a drag starts.
  const otherButton = !time && !focus && others.length > 0 && (
    <button
      type="button"
      className="stree-others"
      data-tree-nav=""
      aria-expanded={moreProjects}
      onClick={() => setMoreProjects((v) => !v)}
    >
      <span className="stree-group-chev" data-folded={moreProjects ? undefined : ""}>
        <Chevron />
      </span>
      Other projects <span className="num">{others.length}</span>
    </button>
  );
  const pinZone = !!drag;
  const fades = useScrollFades(scroller, time);
  return (
    <div
      className={`stree${touch ? " stree--touch" : ""}${time ? " stree--time" : ""}`}
      ref={box}
      data-dragging={drag ? "" : undefined}
      data-held={hold ? "" : undefined}
      data-keys-own=""
    >
      <div className="stree-head">
        {pinZone ? (
          <div
            className="stree-new stree-pin-zone"
            data-zone="pin"
            data-target={drag?.target?.kind === "pinned" ? "" : undefined}
          >
            <PinGlyph />
            <span>Drop to pin</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              className="stree-new"
              onClick={() => openNewSession()}
              data-tip={touch ? undefined : "New session"}
              data-tip-keys={touch ? undefined : hintFor("newSession.open") || undefined}
              data-tip-side="right"
            >
              <PlusCircleIcon size={touch ? 20 : 16} className="stree-new-glyph" />
              <span>New session</span>
            </button>
            {(!time || openFromDrawer) && (
              <button
                type="button"
                className="icon-btn stree-head-btn"
                aria-label="New folder"
                data-tree-new-folder=""
                data-tip={touch ? undefined : "New folder"}
                data-tip-keys={touch ? undefined : hintFor("tree.newFolder") || undefined}
                data-tip-side="bottom"
                onClick={startCreateFolder}
              >
                <NewFolderIcon size={touch ? 18 : 16} />
              </button>
            )}
          </>
        )}
      </div>
      {between}
      <SessionDecisions tree={tree} groups={groups} openRow={openRow} />
      <div className="stree-body">
        <div
          className="stree-scroll"
          ref={scroller}
          data-more-above={!time && fades.above ? "" : undefined}
          data-more-below={fades.below ? "" : undefined}
        >
          {pinned.length > 0 && (
            <section className="stree-section" aria-labelledby={`${groupId}-pinned`}>
              <h2
                className="stree-label"
                id={`${groupId}-pinned`}
                data-zone="pinned"
                data-target={drag?.target?.kind === "pinned" ? "" : undefined}
                onPointerDown={onSectionTouchDown}
                {...pinnedHeadingMenu}
              >
                Pinned
              </h2>
              <div
                className="stree-list"
                role="tree"
                aria-labelledby={`${groupId}-pinned`}
                onKeyDown={onKey}
                ref={pinRef}
              >
                {pinned.map((n, i) => row(n, "pinned", i + 1, pinned.length))}
              </div>
            </section>
          )}
          {!time && (folders.length > 0 || creatingFolder) && (
            <section className="stree-section" aria-labelledby={`${groupId}-folders`}>
              <h2
                className="stree-label"
                id={`${groupId}-folders`}
                onPointerDown={onSectionTouchDown}
                {...foldersHeadingMenu}
              >
                Folders
              </h2>
              <div className="stree-list" role="tree" aria-labelledby={`${groupId}-folders`} onKeyDown={onKey}>
                {folders.map((f, fi) => {
                  const fk = `f:${f.id}`;
                  const isFolded = folded.has(fk);
                  const fRoots = folderRoots.get(f.id) ?? [];
                  const fLoud = folderLoud.get(f.id) ?? "none";
                  const fGroupId = `${groupId}-folder-${f.id}`;
                  const isRenaming = renamingFolderId === f.id;
                  return (
                    <FolderGroupRow
                      key={f.id}
                      folder={f}
                      index={fi}
                      total={folders.length}
                      foldKey={fk}
                      groupId={fGroupId}
                      folded={isFolded}
                      count={fRoots.length}
                      loud={fLoud}
                      tab={tabKey === fk}
                      target={drag?.target?.kind === "folder" && drag.target.folderId === f.id}
                      touch={touch}
                      renaming={isRenaming}
                      draft={folderDraft}
                      inputRef={isRenaming ? inlineInputRef : undefined}
                      onDraftChange={setFolderDraft}
                      onCommitRename={(fromKey) => commitFolderRename(f.id, fromKey)}
                      onCancelEdit={cancelFolderEdit}
                      onStartRename={() => startRenameFolder(f)}
                      onToggleFold={() => {
                        calmNextCommit();
                        setFolded(fk, !isFolded);
                      }}
                      onFocus={() => actions.focus(fk)}
                      kidsInFolder={() => parentKeysIn(fRoots)}
                      latestFolds={latestFolds}
                      setFoldedMany={setFoldedMany}
                    >
                      {!isFolded && (
                        // biome-ignore lint/a11y/useSemanticElements: a tree's group of treeitems (WAI-ARIA tree pattern), not a form's fieldset
                        <div className="stree-group-body" role="group" id={fGroupId} aria-label={f.name}>
                          {fRoots.length > 0 ? (
                            fRoots.map((n, i) => row(n, "folder", i + 1, fRoots.length, undefined, f.id, fk))
                          ) : (
                            <p
                              className="stree-group-empty"
                              data-zone="folder"
                              data-folder-id={f.id}
                              data-target={
                                drag?.target?.kind === "folder" && drag.target.folderId === f.id ? "" : undefined
                              }
                            >
                              {touch ? "No active sessions" : "Drop sessions here"}
                            </p>
                          )}
                        </div>
                      )}
                    </FolderGroupRow>
                  );
                })}
                {creatingFolder && (
                  <div role="none" className="stree-item">
                    <div className="stree-row stree-group-row stree-folder-row stree-folder-row--editing">
                      <span className="stree-group-chev" aria-hidden="true">
                        <Chevron />
                      </span>
                      <span className="stree-lead">
                        <FolderIcon />
                      </span>
                      <input
                        ref={inlineInputRef}
                        type="text"
                        className="stree-inline-input"
                        value={folderDraft}
                        maxLength={ARRANGEMENT_FOLDER_NAME_MAX}
                        placeholder="Folder name"
                        aria-label="New folder name"
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => setFolderDraft(e.target.value)}
                        onBlur={() => commitFolderCreate(false)}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitFolderCreate(true);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            cancelFolderEdit();
                          }
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}
          <section className="stree-section" aria-labelledby={`${groupId}-sessions`}>
            <h2
              className="stree-label"
              ref={sessionsHeading}
              data-zone="sessions"
              data-target={drag?.target?.kind === "top" ? "" : undefined}
              onPointerDown={onSectionTouchDown}
              {...sessionsHeadingMenu}
            >
              <span id={`${groupId}-sessions`}>
                {focus
                  ? "Project"
                  : !time && priority.length && arrangement.starredProjects?.length
                    ? "Priority projects"
                    : "Sessions"}
              </span>
              {!grouping && <GroupMenu kind="sidebar" value={mode} onChange={switchGrouping} />}
            </h2>
            {focus && active && (
              <div className="stree-focus">
                {arrangement.starredProjects?.length && priority.length > 1 ? (
                  <div className="stree-favorites">
                    {priority.map((g) => (
                      <button
                        key={g.key}
                        data-project-key={g.key}
                        data-zone="project"
                        type="button"
                        aria-pressed={active.key === g.key}
                        data-target={
                          drag?.target?.kind === "project" && drag.target.projectKey === g.key ? "" : undefined
                        }
                        onClick={() => chooseProject(g.key)}
                      >
                        {g.label}
                      </button>
                    ))}
                  </div>
                ) : null}
                <Select
                  aria-label="Focused project"
                  value={active.key}
                  onChange={chooseProject}
                  options={projectOptions}
                  renderValue={() => "All projects…"}
                />
              </div>
            )}
            {empty ? (
              <StartingRows
                pending={pending}
                touch={touch}
                none={loaded ? (all.length > 0 ? "All hidden on this device" : "None yet") : null}
                label={`${groupId}-sessions`}
              />
            ) : (
              // biome-ignore lint/a11y/useSemanticElements: groups project trees for keyboard navigation, not form controls.
              <div
                className="stree-list"
                role="group"
                aria-labelledby={`${groupId}-sessions`}
                onKeyDown={onKey}
                ref={listRef}
              >
                {!time && (
                  <StartingRows
                    pending={starts.get("") ?? []}
                    none={null}
                    label={`${groupId}-sessions`}
                    touch={touch}
                  />
                )}
                {buckets.map(({ id, label, count, loud, foldKey, roots, shown, starting }, index) => {
                  const closed = folded.has(foldKey);
                  const rolled = closed && loud !== "none" ? loud : undefined;
                  const body = `${groupId}-time-${id}`;
                  return (
                    <div key={foldKey} className="stree-time">
                      <TimeHeader
                        label={label}
                        labelId={`${body}-label`}
                        touch={touch}
                        buildMenu={() => sectionMenu(roots, [foldKey])}
                      >
                        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree handles Enter, Space, and arrows */}
                        <div
                          role="treeitem"
                          aria-level={1}
                          aria-posinset={index + 1}
                          aria-setsize={buckets.length}
                          aria-expanded={!closed}
                          aria-owns={closed ? undefined : body}
                          tabIndex={tabKey === foldKey ? 0 : -1}
                          className="stree-row stree-group-row stree-time-row"
                          data-tree-nav=""
                          data-group-row={foldKey}
                          data-rolled={rolled}
                          onClick={() => {
                            calmNextCommit();
                            setFolded(foldKey, !closed);
                          }}
                          onFocus={() => actions.focus(foldKey)}
                        >
                          <span className="stree-group-chev" data-folded={closed ? "" : undefined} aria-hidden="true">
                            <Chevron />
                          </span>
                          <span className="stree-title" id={`${body}-label`}>
                            {label}
                          </span>
                          <span className="stree-group-count num" aria-hidden="true">
                            {count}
                          </span>
                          <span className="stree-lamp">
                            {rolled && <GroupLamp loud={rolled} size={touch ? 12 : 10} />}
                          </span>
                          <span className="sr-only">
                            , {count} {count === 1 ? "session" : "sessions"}
                            {rolled ? loudWords(rolled) : ""}
                          </span>
                        </div>
                      </TimeHeader>
                      {!closed && (
                        // biome-ignore lint/a11y/useSemanticElements: group owned by the bucket's treeitem
                        <div className="stree-time-body" role="group" id={body} aria-label={label}>
                          {starting.map((a) => (
                            <StartingRow key={a.session} a={a} touch={touch} up={foldKey} />
                          ))}
                          {shown.map((n, i) =>
                            row(n, "sessions", starting.length + i + 1, count, undefined, undefined, foldKey),
                          )}
                          {showMore(foldKey, count, TIME_SHELF)}
                        </div>
                      )}
                    </div>
                  );
                })}
                {projectGroups.map((pg, pi) => {
                  const pk = pg.foldKey;
                  const isFolded = !focus && folded.has(pk);
                  const pGroupId = `${groupId}-proj-${pi}`;
                  return (
                    <Fragment key={pg.key}>
                      {pi === priority.length && otherButton}
                      <ProjectGroupRow
                        focus={focus}
                        targeted={drag?.target?.kind === "project" && drag.target.projectKey === pg.key}
                        starred={arrangement.starredProjects?.includes(pg.key) ?? false}
                        onStar={(on) => toggleStar(pg, on)}
                        group={pg}
                        machines={machines}
                        index={pi}
                        total={projectGroups.length}
                        foldKey={pk}
                        groupId={pGroupId}
                        folded={isFolded}
                        tab={tabKey === pk}
                        touch={touch}
                        onToggleFold={() => {
                          calmNextCommit();
                          setFolded(pk, !isFolded);
                        }}
                        onFocus={() => actions.focus(pk)}
                        kidsInProject={() => parentKeysIn(pg.roots)}
                        latestFolds={latestFolds}
                        setFoldedMany={setFoldedMany}
                      >
                        {!isFolded && (
                          // biome-ignore lint/a11y/useSemanticElements: a tree's group of treeitems (WAI-ARIA tree pattern), not a form's fieldset
                          <div className="stree-group-body" role="group" id={pGroupId} aria-label={pg.label}>
                            <StartingRows pending={starts.get(pg.key) ?? []} touch={touch} />
                            {focus && <div className="stree-focus-count">Open · {pg.openCount}</div>}
                            {pg.shown
                              .slice(0, pg.openCount)
                              .map((n, i) => row(n, "sessions", i + 1, pg.shown.length, undefined, undefined, pk))}
                            {focus && pg.done.length > 0 && (
                              <button
                                type="button"
                                className="stree-more-btn shelf-more"
                                data-tree-nav=""
                                data-up={pk}
                                aria-expanded={finished === pg.key}
                                onClick={() => setFinished(finished === pg.key ? undefined : pg.key)}
                              >
                                <span
                                  className="stree-group-chev"
                                  data-folded={finished === pg.key ? undefined : ""}
                                  aria-hidden="true"
                                >
                                  <Chevron />
                                </span>
                                Finished · {pg.done.length}
                              </button>
                            )}
                            {pg.shown
                              .slice(pg.openCount)
                              .map((n, i) =>
                                row(n, "sessions", pg.openCount + i + 1, pg.shown.length, undefined, undefined, pk),
                              )}
                            {!focus && showMore(pk, pg.count, shelfSize)}
                          </div>
                        )}
                      </ProjectGroupRow>
                    </Fragment>
                  );
                })}
                {!moreProjects && otherButton}
              </div>
            )}
          </section>
          <div className="stree-line" ref={line} aria-hidden="true" hidden />
        </div>
      </div>
      {foot}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-tree-said="">
        {said}
      </div>
      {drag &&
        createPortal(
          <div
            className="stree-chip"
            ref={chip}
            aria-hidden="true"
            data-touch={drag.touch ? "" : undefined}
            style={{ transform: chipPos(drag.x, drag.y, drag.touch) }}
          >
            <SessionTitleIcon s={drag.s} chip />
            <span className="stree-chip-title">{drag.title}</span>
          </div>,
          document.body,
        )}
    </div>
  );
});

function TimeHeader({
  label,
  labelId,
  touch,
  buildMenu,
  children,
}: {
  label: string;
  labelId: string;
  touch: boolean;
  buildMenu: () => MenuList | null;
  children: ReactNode;
}) {
  const menu = useContextMenu(buildMenu, { title: () => label });
  const onTouchDown = useTouchMenu(touch);
  return (
    <div className="stree-time-head" role="tree" aria-labelledby={labelId} onPointerDown={onTouchDown} {...menu}>
      {children}
    </div>
  );
}

const slotKey = ({ node }: { node: TreeNode }) => node.s.key;
const slotGroup = ({ bucket }: { bucket: string }) => bucket;

/** Touch long-press menu trigger for folder / project group rows and section headings inside
 *  `.stree` (ContextMenu.tsx skips `.stree` so session rows own their own press/drag gesture). */
function useTouchMenu(touch: boolean) {
  const activeCleanup = useRef<(() => void) | null>(null);
  const activePointerId = useRef<number | null>(null);
  useEffect(() => () => activeCleanup.current?.(), []);
  return useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!touch || e.pointerType === "mouse" || e.button !== 0) return;
      if (activePointerId.current !== null) return;
      activeCleanup.current?.();
      const el = e.currentTarget;
      const pointerId = e.pointerId;
      const start = { x: e.clientX, y: e.clientY };
      let timer = 0;
      let swallowTimer = 0;
      let opened = false;
      activePointerId.current = pointerId;
      el.setAttribute("data-pressed", "");

      const clearSwallow = () => {
        window.clearTimeout(swallowTimer);
        swallowTimer = 0;
        window.removeEventListener("click", swallow, true);
        if (activeCleanup.current === cleanup) activeCleanup.current = null;
      };
      const swallow = (c: Event) => {
        if ((c.target as HTMLElement | null)?.closest?.(".menu-sheet")) return;
        c.preventDefault();
        c.stopPropagation();
        clearSwallow();
      };
      const detachHold = () => {
        window.clearTimeout(timer);
        timer = 0;
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("contextmenu", noMenu, true);
        if (activePointerId.current === pointerId) activePointerId.current = null;
      };
      const cleanup = () => {
        detachHold();
        clearSwallow();
        el.removeAttribute("data-pressed");
        if (activeCleanup.current === cleanup) activeCleanup.current = null;
      };
      const installSwallow = () => {
        window.addEventListener("click", swallow, true);
        swallowTimer = window.setTimeout(clearSwallow, 400);
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (touchScrolls(ev.clientX - start.x, ev.clientY - start.y)) cleanup();
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        detachHold();
        if (opened) {
          if (!el.hasAttribute("data-menu-open")) el.removeAttribute("data-pressed");
          installSwallow();
        } else {
          el.removeAttribute("data-pressed");
          if (activeCleanup.current === cleanup) activeCleanup.current = null;
        }
      };
      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        detachHold();
        el.removeAttribute("data-pressed");
        if (opened) {
          installSwallow();
        } else if (activeCleanup.current === cleanup) {
          activeCleanup.current = null;
        }
      };
      const noMenu = (ev: Event) => {
        if ((ev as { __touch?: boolean }).__touch) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
      };

      timer = window.setTimeout(() => {
        timer = 0;
        opened = true;
        window.removeEventListener("pointermove", onMove, true);
        haptic("selection");
        const ce = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: start.x,
          clientY: start.y,
        });
        el.dispatchEvent(Object.assign(ce, { __touch: true }));
        if (!el.hasAttribute("data-menu-open")) el.removeAttribute("data-pressed");
      }, LONG_PRESS_MS);
      activeCleanup.current = cleanup;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("contextmenu", noMenu, true);
    },
    [touch],
  );
}

/** One custom folder header + its expanded session tree. */
function FolderGroupRow({
  folder,
  index,
  total,
  foldKey,
  groupId,
  folded,
  count,
  loud,
  tab,
  target,
  touch,
  renaming,
  draft,
  inputRef,
  onDraftChange,
  onCommitRename,
  onCancelEdit,
  onStartRename,
  onToggleFold,
  onFocus,
  kidsInFolder,
  latestFolds,
  setFoldedMany,
  children,
}: {
  folder: ArrangementFolder;
  index: number;
  total: number;
  foldKey: string;
  groupId: string;
  folded: boolean;
  count: number;
  loud: Loud;
  tab: boolean;
  target: boolean;
  touch: boolean;
  renaming: boolean;
  draft: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  onDraftChange: (v: string) => void;
  onCommitRename: (fromKey?: boolean) => void;
  onCancelEdit: () => void;
  onStartRename: () => void;
  onToggleFold: () => void;
  onFocus: () => void;
  kidsInFolder: () => SessionKey[];
  latestFolds: RefObject<ReadonlySet<string>>;
  setFoldedMany: (keys: readonly string[], fold: boolean) => void;
  children?: ReactNode;
}) {
  const store = useStore();
  const folderRowRef = useRef<HTMLDivElement>(null);
  const onTouchDown = useTouchMenu(touch);
  const buildMenu = () =>
    folderMenuItems(store, folder, index, total, {
      onRename: onStartRename,
      kidKeys: kidsInFolder(),
      folded: latestFolds.current,
      setFoldedMany,
    });
  const menu = useContextMenu(buildMenu, { title: () => folder.name });
  const rolled = folded && loud !== "none" ? loud : undefined;
  return (
    <div role="none" className="stree-item stree-group-item">
      <div role="none" className="stree-folder-head">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree's onKey handler owns Enter, Space, and arrows */}
        <div
          ref={folderRowRef}
          role="treeitem"
          aria-level={1}
          aria-posinset={index + 1}
          aria-setsize={total}
          aria-expanded={!folded}
          aria-owns={!folded ? groupId : undefined}
          tabIndex={tab ? 0 : -1}
          className={`stree-row stree-group-row stree-folder-row${renaming ? " stree-folder-row--editing" : ""}`}
          data-flip={`fhead:${folder.id}`}
          data-tree-nav=""
          data-group-row={foldKey}
          data-zone="folder"
          data-folder-id={folder.id}
          data-rolled={rolled}
          data-target={target ? "" : undefined}
          onClick={() => {
            if (!renaming) onToggleFold();
          }}
          onDoubleClick={(e) => {
            if (touch || renaming) return;
            e.stopPropagation();
            onStartRename();
          }}
          onPointerDown={renaming ? undefined : onTouchDown}
          onFocus={onFocus}
          {...menu}
        >
          <span className="stree-group-chev" data-folded={folded ? "" : undefined} aria-hidden="true">
            <Chevron />
          </span>
          <span className="stree-lead">
            <FolderIcon open={!folded} />
          </span>
          {folder.color && (
            <span className={`stree-folder-dot label-dot label-dot--${folder.color}`} aria-hidden="true" />
          )}
          {renaming ? (
            <input
              ref={inputRef}
              type="text"
              className="stree-inline-input"
              value={draft}
              maxLength={ARRANGEMENT_FOLDER_NAME_MAX}
              aria-label="Folder name"
              autoComplete="off"
              spellCheck={false}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onChange={(e) => onDraftChange(e.target.value)}
              onBlur={() => onCommitRename(false)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCommitRename(true);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onCancelEdit();
                }
              }}
            />
          ) : (
            <span className="stree-title" dir="auto">
              {folder.name}
            </span>
          )}
          <span className="stree-group-count num" aria-hidden="true">
            {count}
          </span>
          <span className="stree-lamp">{rolled && <GroupLamp loud={rolled} size={touch ? 12 : 10} />}</span>
          <span className="sr-only">
            , folder, {count} {count === 1 ? "session" : "sessions"}
            {rolled ? loudWords(rolled) : ""}
          </span>
        </div>
        {touch && !renaming && (
          <button
            type="button"
            className="icon-btn stree-folder-more"
            aria-label={`Folder actions for ${folder.name}`}
            aria-haspopup="menu"
            tabIndex={-1}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              openMenu(buildMenu(), e.currentTarget, {
                source: "touch",
                invoker: e.currentTarget,
                owner: folderRowRef.current ?? e.currentTarget,
                title: folder.name,
              });
            }}
          >
            <MoreDotsIcon size={16} />
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

/** One auto-grouped project header + hover `+` new-session button + its expanded sessions. */
function ProjectGroupRow({
  focus,
  targeted,
  starred,
  onStar,
  group,
  machines,
  index,
  total,
  foldKey,
  groupId,
  folded,
  tab,
  touch,
  onToggleFold,
  onFocus,
  kidsInProject,
  latestFolds,
  setFoldedMany,
  children,
}: {
  group: ProjectGroup;
  focus: boolean;
  targeted: boolean;
  starred: boolean;
  onStar: (on: boolean) => void;
  machines: ReadonlyMap<string, MachineSummary>;
  index: number;
  total: number;
  foldKey: string;
  groupId: string;
  folded: boolean;
  tab: boolean;
  touch: boolean;
  onToggleFold: () => void;
  onFocus: () => void;
  kidsInProject: () => SessionKey[];
  latestFolds: RefObject<ReadonlySet<string>>;
  setFoldedMany: (keys: readonly string[], fold: boolean) => void;
  children?: ReactNode;
}) {
  const onTouchDown = useTouchMenu(touch);
  // Only offer "New session in …" when at least one session in the project runs on a paired machine.
  const pairedLatest = projectStart(group, (s) => canStartHere(s, machines.get(s.machine ?? "")));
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
    () => {
      const kidKeys = kidsInProject();
      if (!pairedLatest && kidKeys.length === 0) return null;
      const anyKidFolded = kidKeys.some((k) => latestFolds.current.has(k));
      const anyKidOpen = kidKeys.some((k) => !latestFolds.current.has(k));
      return [
        pairedLatest && { label: `New session in ${group.label}`, run: startInProject },
        pairedLatest && kidKeys.length > 0 && { sep: true },
        kidKeys.length > 0 && {
          label: "Unfold all",
          disabled: !anyKidFolded,
          run: () => setFoldedMany(kidKeys, false),
        },
        kidKeys.length > 0 && {
          label: "Fold all",
          disabled: !anyKidOpen,
          run: () => setFoldedMany(kidKeys, true),
        },
      ];
    },
    { title: () => group.label, subtitle: () => group.subtitle ?? "" },
  );
  const rolled = folded && group.loud !== "none" ? group.loud : undefined;
  const tip = [
    group.label,
    group.subtitle,
    pairedLatest || group.key === "other" ? null : "Pair a computer with a permitted project folder to start here.",
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <div role="none" className="stree-item stree-group-item stree-shelf">
      <div
        role="none"
        className={`stree-project-head${pairedLatest ? " stree-project-head--add" : ""}`}
        data-flip={`phead:${group.key}`}
      >
        <div className="stree-project-tree" role="tree" aria-labelledby={groupId + "-label"}>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree's onKey handler owns Enter, Space, and arrows */}
          <div
            role="treeitem"
            aria-level={1}
            aria-posinset={index + 1}
            aria-setsize={total}
            aria-expanded={focus ? undefined : !folded}
            aria-owns={!folded ? groupId : undefined}
            tabIndex={tab ? 0 : -1}
            className="stree-row stree-group-row stree-project-row"
            data-tree-nav=""
            data-group-row={foldKey}
            data-target={targeted ? "" : undefined}
            data-zone="project"
            data-project-key={group.key}
            data-rolled={rolled}
            data-tip={touch ? undefined : tip}
            data-tip-wrap={touch ? undefined : ""}
            data-tip-side={touch ? undefined : "right"}
            onClick={focus ? undefined : onToggleFold}
            onPointerDown={onTouchDown}
            onFocus={onFocus}
            {...menu}
          >
            {!focus && (
              <span className="stree-group-chev" data-folded={folded ? "" : undefined} aria-hidden="true">
                <Chevron />
              </span>
            )}
            <span className="stree-lead">
              <ProjectIcon />
            </span>
            <span id={groupId + "-label"} className="stree-title" dir="auto">
              {group.label}
            </span>
            <span className="stree-group-count num" aria-hidden="true">
              {group.count}
            </span>
            <span className="stree-lamp">{rolled && <GroupLamp loud={rolled} size={touch ? 12 : 10} />}</span>
            <span className="sr-only">
              , project, {group.count} {group.count === 1 ? "session" : "sessions"}
              {rolled ? loudWords(rolled) : ""}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="stree-star"
          aria-label={`${starred ? "Unstar" : "Star"} ${group.label}`}
          aria-pressed={starred}
          onClick={() => onStar(!starred)}
        >
          <StarIcon filled={starred} />
        </button>
        {pairedLatest && (
          <button
            type="button"
            className="stree-project-add"
            aria-label={`New session in ${group.label}`}
            data-tip={touch ? undefined : `New session in ${group.label}`}
            data-tip-side="right"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              startInProject();
            }}
          >
            <PlusSmallIcon size={touch ? 16 : 13} />
          </button>
        )}
      </div>
      {focus && pairedLatest?.cwd && (
        <div className="stree-path" dir="auto">
          {pairedLatest.cwd}
        </div>
      )}
      {children}
    </div>
  );
}

/** The starts from here whose session is not listed yet (the Board's starting cards): a
 *  row each, its agent's mark, the start's words or "New session" and the turning ring,
 *  opening its session, never dragged. Keyed by the session's key, as its real row will
 *  be (data-flip), so that row takes the same place with nothing sliding. With no rows to
 *  stand among (`none` set or null), it is the list itself, or the words for an empty one.
 *  A start without a visible destination stays at the top until it arrives. */
function StartingRows({
  touch,
  none,
  label,
  pending,
}: {
  touch: boolean;
  none?: string | null;
  label?: string;
  pending: ControlActivity[];
}) {
  const rows = pending.map((a) => <StartingRow key={a.session} a={a} touch={touch} />);
  if (none === undefined) return rows;
  if (pending.length === 0) return none ? <p className="stree-none">{none}</p> : null;
  return (
    <div className="stree-list" role="tree" aria-labelledby={label}>
      {rows}
    </div>
  );
}

function StartingRow({ a, touch, up }: { a: ControlActivity; touch: boolean; up?: string }) {
  const key = a.session!;
  const openRow = useContext(TreeOpener) ?? openSession;
  const { harness, id } = splitKey(key);
  const title = (a.text ?? "").split("\n")[0]!.trim().slice(0, 120) || "New session";
  const menu = useContextMenu(() => [{ label: "Open", run: () => openRow(key, "primary") }], {
    title: () => title,
  });
  return (
    <div role="none" className="stree-item" data-flip={key}>
      <a
        href={hrefFor(sessionPath(harness, id))}
        role="treeitem"
        aria-level={up ? 2 : 1}
        data-up={up}
        data-tree-nav={up ? "" : undefined}
        aria-busy="true"
        tabIndex={-1}
        className="stree-row"
        data-starting={key}
        data-state="working"
        style={{ "--lvl": 0 } as CSSProperties}
        data-tip={touch ? undefined : `${title}\nStarting`}
        data-tip-wrap={touch ? undefined : ""}
        data-tip-side={touch ? undefined : "right"}
        onClick={(e) => {
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          openRow(key, "primary");
        }}
        onDragStart={(e) => e.preventDefault()}
        draggable={false}
        {...menu}
      >
        <span className="stree-lead">
          <HarnessGlyph name={harness} size={touch ? "md" : "sm"} decorative />
        </span>
        <span className="stree-title" dir="auto">
          {title}
        </span>
        <span className="stree-lamp">
          <StateDot state="working" decorative size={touch ? 12 : 10} />
        </span>
        <span className="sr-only">, starting</span>
      </a>
    </div>
  );
}

/** Track the fades and the time header covering the top of the list. */
function useScrollFades(ref: RefObject<HTMLElement | null>, time: boolean): { above: boolean; below: boolean } {
  const [fades, setFades] = useState({ above: false, below: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const read = () => {
      const above = el.scrollTop > 1;
      const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if (time) {
        // Only a header displaced from its bucket needs to cover rows passing underneath.
        const top = el.getBoundingClientRect().top;
        const heads = Array.from(el.querySelectorAll(".stree-time-head"));
        const stuck = heads.find((head) => {
          const rect = head.getBoundingClientRect();
          return rect.bottom > top && rect.top > head.parentElement!.getBoundingClientRect().top;
        });
        for (const head of heads) head.toggleAttribute("data-stuck", head === stuck);
      }
      setFades((f) => (f.above === above && f.below === below ? f : { above, below }));
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        read();
      });
    };
    // Deferring a scroll can leave the first row visible through the sticky header for a frame.
    const onScroll = time ? read : schedule;
    read();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    ro?.observe(el);
    for (const c of el.children) ro?.observe(c);
    const mo = new MutationObserver(schedule);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      mo.disconnect();
    };
  }, [ref, time]);
  return fades;
}

/** The rows under a parent, on one rail; its own list for the FLIP. */
function KidGroup({
  id,
  level,
  label,
  sig,
  children,
}: {
  id: string;
  level: number;
  label: string;
  sig: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useFlip(ref, 80, { move: 150, sig });
  return (
    // biome-ignore lint/a11y/useSemanticElements: a tree's group of treeitems (WAI-ARIA tree pattern), not a form's fieldset
    <div
      className="stree-kids"
      role="group"
      id={id}
      aria-label={`Under ${label}`}
      ref={ref}
      style={{ "--lvl": level } as CSSProperties}
    >
      {children}
    </div>
  );
}

interface RowActions {
  down: (e: ReactPointerEvent<HTMLElement>, s: SessionSummary) => void;
  focus: (key: string) => void;
  fold: (key: SessionKey, fold: boolean, deep?: boolean) => void;
  click: (e: ReactMouseEvent<HTMLAnchorElement>, key: SessionKey) => void;
  startRename: (s: SessionSummary) => void;
  changeRenameDraft: (v: string) => void;
  commitRename: (key: SessionKey, fromKey?: boolean) => void;
  cancelRename: () => void;
}

interface RowProps {
  contextualIcons: boolean;
  lens: Lens;
  iconOverride?: SessionIconOverride;
  n: TreeNode;
  group: Group;
  folderId?: string;
  ariaLevel: number;
  pos: number;
  size: number;
  open: boolean;
  tab: boolean;
  /** News since the person looked (lib/marks.ts), as the Board reads it. */
  unread: boolean;
  /** The glyph comes from under the row (folded, or past Show N more): the loudest there. */
  rolled?: Loud;
  /** What a folded row holds, in words (", 3 inside, 1 needs you"). */
  inside: string;
  shortTitle?: string;
  context?: string;
  summary?: string;
  /** The sessions a folded row stands for (Mark as read reads them too). */
  under?: (key: SessionKey) => readonly SessionSummary[];
  away: boolean;
  hasKids: boolean;
  folded: boolean;
  groupId: string;
  /** A held row would go under this one. */
  target: boolean;
  /** This row is the one held up. */
  lifted: boolean;
  touch: boolean;
  /** The row it is drawn under (← goes there). */
  up?: string;
  renaming: boolean;
  renameDraft: string;
  renameInputRef?: RefObject<HTMLInputElement | null>;
  actions: RowActions;
}

function TreeRow({ children, ...p }: RowProps & { children?: ReactNode }) {
  return (
    <div role="none" className="stree-item" data-flip={p.n.s.key} data-lifted={p.lifted ? "" : undefined}>
      <RowLine
        s={p.n.s}
        contextualIcons={p.contextualIcons}
        lens={p.lens}
        iconOverride={p.iconOverride}
        level={p.n.level}
        ariaLevel={p.ariaLevel}
        placed={p.n.placed}
        group={p.group}
        folderId={p.folderId}
        pos={p.pos}
        size={p.size}
        open={p.open}
        tab={p.tab}
        unread={p.unread}
        rolled={p.rolled}
        inside={p.inside}
        summary={p.summary}
        shortTitle={p.shortTitle}
        context={p.context}
        under={p.under}
        away={p.away}
        hasKids={p.hasKids}
        folded={p.folded}
        groupId={p.groupId}
        target={p.target}
        touch={p.touch}
        up={p.up}
        renaming={p.renaming}
        renameDraft={p.renameDraft}
        renameInputRef={p.renameInputRef}
        actions={p.actions}
      />
      {children}
    </div>
  );
}

/** The row itself: drawn again only when one of these changes (memo). */
const RowLine = memo(function RowLine({
  contextualIcons,
  lens,
  iconOverride,
  s,
  level,
  ariaLevel,
  placed,
  group,
  folderId,
  pos,
  size,
  open,
  tab,
  unread,
  rolled,
  inside,
  summary,
  shortTitle,
  context,
  under,
  away,
  hasKids,
  folded,
  groupId,
  target,
  touch,
  up,
  renaming,
  renameDraft,
  renameInputRef,
  actions,
}: Omit<RowProps, "n" | "lifted"> & { s: SessionSummary; level: number; placed: boolean }) {
  const store = useStore();
  const rowRef = useRef<HTMLAnchorElement>(null);
  const openFromDrawer = useContext(TreeOpener);
  const titleRef = useRef<HTMLSpanElement>(null);
  const title = sessionTitle(s);
  const menu = useContextMenu(
    () =>
      sessionItems(s, {
        store,
        surface: "list",
        under: under?.(s.key) ?? NO_ROWS,
        inTree: true,
        onOpenPage: openFromDrawer ? () => openFromDrawer(s.key, "primary") : undefined,
        onRename: touch ? undefined : () => actions.startRename(s),
      }),
    {
      title: () => sessionMenuTitle(s),
      subtitle: () => sessionMenuSubtitle(s),
    },
  );
  // Refresh the app tooltip right before TipHost reads it, so cut-title detection and
  // elapsed time are always live without measuring on render.
  useEffect(() => {
    if (touch || renaming) return;
    const el = rowRef.current;
    if (!el) return;
    const prepare = () => {
      const t = titleRef.current;
      const cut = !!t && t.scrollWidth > t.clientWidth + 0.5;
      el.setAttribute("data-tip", sessionRowTip(s, placed, cut || !!shortTitle));
    };
    el.addEventListener("tip:prepare", prepare);
    return () => el.removeEventListener("tip:prepare", prepare);
  }, [touch, renaming, s, placed, shortTitle]);
  const disclose = hasKids && (
    <span
      className="stree-disc"
      aria-hidden="true"
      data-folded={folded ? "" : undefined}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        actions.fold(s.key, !folded, e.altKey);
      }}
    >
      <Chevron />
    </span>
  );
  const desc = !away && s.machine ? `Runs on ${s.machine}` : "";
  const icon = useSessionIcon(s, { enabled: contextualIcons, lens, override: iconOverride });
  const outcome = contextualIcons && !rolled && !unread ? deriveSessionOutcome(s, lens) : null;
  const agent = harnessMark(s.harness).label;
  const rowName =
    `${title}${summary ? ` ${summary}` : ""}${context ? ` ${context}` : ""}` +
    `${stateWords(s, unread, outcome)}${inside}` +
    `${agent ? `, ${agent}` : ""}` +
    `${placed ? ", placed by you" : ""}` +
    `${away && s.machine ? `, on ${s.machine}` : ""}`;
  if (renaming) {
    return (
      <div
        role="treeitem"
        aria-label={rowName}
        aria-level={ariaLevel}
        aria-posinset={pos}
        aria-setsize={size}
        aria-expanded={hasKids ? !folded : undefined}
        aria-owns={hasKids && !folded ? groupId : undefined}
        aria-selected={open}
        tabIndex={-1}
        className="stree-row stree-row--editing"
        data-tree-row={s.key}
        data-tree-nav=""
        data-up={up}
        data-level={level}
        data-group={group}
        data-folder-id={folderId}
        data-state={s.state}
        data-open={open ? "" : undefined}
        style={{ "--lvl": level } as CSSProperties}
      >
        <span className="stree-lead">
          <SessionSubjectIcon icon={icon} harness={s.harness} small={!touch} />
        </span>
        <input
          ref={renameInputRef}
          type="text"
          className="stree-inline-input"
          value={renameDraft}
          maxLength={ARRANGEMENT_TITLE_MAX}
          placeholder={autoSessionTitle(s)}
          aria-label="Session name"
          autoComplete="off"
          spellCheck={false}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => actions.changeRenameDraft(e.target.value)}
          onBlur={() => actions.commitRename(s.key, false)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              actions.commitRename(s.key, true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              actions.cancelRename();
            }
          }}
        />
        <span className="stree-lamp">
          <Lamp s={s} outcome={outcome} unread={unread} rolled={rolled} size={touch ? 12 : 10} />
        </span>
      </div>
    );
  }
  return (
    <a
      ref={rowRef}
      href={hrefFor(sessionPath(s.harness, s.id))}
      role="treeitem"
      aria-label={rowName}
      aria-description={desc || undefined}
      aria-level={ariaLevel}
      aria-posinset={pos}
      aria-setsize={size}
      aria-expanded={hasKids ? !folded : undefined}
      aria-owns={hasKids && !folded ? groupId : undefined}
      aria-current={open ? "page" : undefined}
      aria-selected={open}
      tabIndex={tab ? 0 : -1}
      className="stree-row"
      data-tree-row={s.key}
      data-tree-nav=""
      data-up={up}
      data-level={level}
      data-group={group}
      data-folder-id={folderId}
      data-state={s.state}
      data-unread={unread ? "" : undefined}
      data-rolled={rolled}
      data-open={open ? "" : undefined}
      data-placed={placed ? "" : undefined}
      data-target={target ? "" : undefined}
      data-has-kids={hasKids ? "" : undefined}
      data-tip={touch ? undefined : sessionRowTip(s, placed, false)}
      data-tip-wrap={touch ? undefined : ""}
      data-tip-side={touch ? undefined : "right"}
      style={{ "--lvl": level } as CSSProperties}
      onClick={(e) => actions.click(e, s.key)}
      onDoubleClick={(e) => {
        if (touch) return;
        e.preventDefault();
        e.stopPropagation();
        actions.startRename(s);
      }}
      onFocus={() => actions.focus(s.key)}
      onPointerDown={(e) => actions.down(e, s)}
      onDragStart={(e) => e.preventDefault()}
      draggable={false}
      {...menu}
    >
      <span className="stree-lead">
        <SessionSubjectIcon icon={icon} harness={s.harness} small={!touch} />
        {!touch && disclose}
      </span>
      <span ref={titleRef} className="stree-title" dir="auto" aria-hidden="true">
        {shortTitle ?? title}
        {summary && <span className="stree-summary"> {summary}</span>}
      </span>
      {context && (
        <span className="stree-context" dir="auto">
          {" "}
          {context}
        </span>
      )}
      {!touch && away && s.machine && <AwayMark />}
      {touch && disclose}
      <span className="stree-lamp">
        <Lamp s={s} outcome={outcome} unread={unread} rolled={rolled} size={touch ? 12 : 10} />
      </span>
    </a>
  );
});

// ----- the drag's hook -----

interface Live {
  time: boolean;
  tree: Tree;
  all: SessionSummary[];
  arrangement: Arrangement;
  drawn: Drawn[];
  folded: ReadonlySet<string>;
}

function useDragStart(o: {
  openRow: (key: SessionKey, how: OpenHow) => void;
  store: ReturnType<typeof useStore>;
  box: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  chip: RefObject<HTMLDivElement | null>;
  line: RefObject<HTMLDivElement | null>;
  live: RefObject<Live>;
  setDrag: (d: Drag | null | ((was: Drag | null) => Drag | null)) => void;
  justDragged: RefObject<boolean>;
  unfold: (key: string) => void;
}) {
  const ref = useRef(o);
  ref.current = o;
  const active = useRef<(() => void) | null>(null);
  useEffect(() => () => active.current?.(), []);
  return useCallback((e: ReactPointerEvent<HTMLElement>, session: SessionSummary) => {
    const { store } = ref.current;
    if (e.button !== 0 || active.current || e.ctrlKey) return;
    const touch = e.pointerType === "touch";
    const el = e.currentTarget;
    const start = { x: e.clientX, y: e.clientY };
    const downAt = performance.now();
    const id = e.pointerId;
    let at = { ...start };
    let lifted = false;
    let pressed = false;
    let held = false;
    let hadTarget = false;
    let target: Target | null = null;
    let pressedAt = { ...start };
    let lastEvent: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean } = {
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
    };
    let openTimer = 0;
    let liftTimer = 0;
    let frame = 0;
    const key = session.key;

    /** Where the rows are now, and the headings, folders, and projects. */
    const measure = () => {
      const root = ref.current.box.current;
      const rows: RowBox[] = [];
      if (!root) return { rows, zones: {} };
      for (const r of root.querySelectorAll<HTMLElement>("[data-tree-row]")) {
        const b = r.getBoundingClientRect();
        rows.push({
          key: r.dataset.treeRow!,
          top: b.top,
          bottom: b.bottom,
          level: Number(r.dataset.level),
          group: r.dataset.group as Group,
          ...(r.dataset.folderId ? { folderId: r.dataset.folderId } : {}),
        });
      }
      const zone = (sel: string) => {
        const z = root.querySelector<HTMLElement>(sel)?.getBoundingClientRect();
        return z ? { top: z.top, bottom: z.bottom } : undefined;
      };
      const folders: FolderZone[] = [];
      for (const f of root.querySelectorAll<HTMLElement>('[data-zone="folder"]')) {
        const fid = f.dataset.folderId;
        if (!fid) continue;
        const b = f.getBoundingClientRect();
        folders.push({ folderId: fid, top: b.top, bottom: b.bottom });
      }
      const projects: ProjectZone[] = [];
      for (const p of root.querySelectorAll<HTMLElement>('[data-zone="project"]')) {
        const b = p.getBoundingClientRect();
        projects.push({
          projectKey: p.dataset.projectKey!,
          left: b.left,
          right: b.right,
          top: b.top,
          bottom: b.bottom,
        });
      }
      // New session's row (Drop to pin) AND Pinned's own heading both accept drops to pin.
      const pinnedZones = [zone('[data-zone="pin"]'), zone('[data-zone="pinned"]')].filter(
        (z): z is { top: number; bottom: number } => !!z,
      );
      return {
        rows,
        zones: {
          pinned: pinnedZones.length ? pinnedZones : undefined,
          sessions: zone('[data-zone="sessions"]'),
          folders,
          projects,
          bottom: ref.current.scroller.current?.getBoundingClientRect().bottom,
        },
      };
    };

    const title = (k: SessionKey) => {
      const s = store.get().sessions.get(k);
      return s ? sessionTitle(s) : "a session";
    };

    const dropMove = (target: Target): Move | null => {
      const { tree, arrangement, time } = ref.current.live.current!;
      if (time && target.kind === "top") {
        if (arrangement.pinned.includes(key)) return { kind: "unpin" };
        // A top-level drop would silently remove the row's hidden folder or project override.
        if (!tree.nodes.get(key)?.parent) return null;
      }
      return moveFor(target);
    };
    const aim = () => {
      const { tree, all, arrangement, time } = ref.current.live.current!;
      const root = ref.current.box.current;
      const rect = root?.getBoundingClientRect();
      const inside = !!rect && at.x >= rect.left && at.x <= rect.right && at.y >= rect.top && at.y <= rect.bottom;
      const { rows, zones } = measure();
      let t = inside ? targetAt(rows, at, key, descendants(tree, key), zones) : null;
      if (time && document.elementFromPoint(at.x, at.y)?.closest(".stree-time-head")) t = null;
      const move = t && dropMove(t);
      if (!move || !planMove(arrangement, tree, all, key, move, title)) t = null;
      if (t) hadTarget = true;
      const same = JSON.stringify(t) === JSON.stringify(target);
      target = t;
      // The insertion line, drawn straight onto the list.
      const ln = ref.current.line.current;
      const sc = ref.current.scroller.current;
      if (ln && sc) {
        if (t?.kind === "line") {
          const top = t.y - sc.getBoundingClientRect().top + sc.scrollTop;
          ln.hidden = false;
          ln.style.transform = `translateY(${Math.round(top - 1)}px)`;
        } else ln.hidden = true;
      }
      if (same) return;
      ref.current.setDrag((d) => (d ? { ...d, target: t } : d));
      if (t && touch) haptic("selection");
      window.clearTimeout(openTimer);
      if (t?.kind === "on") {
        const row = ref.current.live.current!.drawn.find((d) => d.node.s.key === t.key);
        if (row?.folded) openTimer = window.setTimeout(() => ref.current.unfold(t.key), OPEN_AFTER_MS);
      } else if (t?.kind === "folder" || t?.kind === "project") {
        const fk = t.kind === "project" ? "p:" + t.projectKey : `f:${t.folderId}`;
        if (ref.current.live.current!.folded.has(fk))
          openTimer = window.setTimeout(() => ref.current.unfold(fk), OPEN_AFTER_MS);
      }
    };

    const place = () => {
      const c = ref.current.chip.current;
      if (c) c.style.transform = chipPos(at.x, at.y, touch);
    };

    const scrollLoop = () => {
      const sc = ref.current.scroller.current;
      if (!sc || !lifted) return;
      const r = sc.getBoundingClientRect();
      const dy = edgeScroll(at.y, r.top, r.bottom);
      if (dy) {
        const was = sc.scrollTop;
        sc.scrollTop += dy;
        if (sc.scrollTop !== was) aim();
      }
      frame = requestAnimationFrame(scrollLoop);
    };

    const lift = () => {
      lifted = true;
      if (!touch) {
        try {
          el.setPointerCapture(id);
        } catch {
          // the pointer is already gone
        }
      }
      closeMenu(false, { immediate: true });
      const s = session;
      ref.current.setDrag({ key, title: sessionTitle(s), s, target: null, touch, x: at.x, y: at.y });
      if (touch) haptic("selection");
      requestAnimationFrame(() => {
        place();
        aim();
      });
      frame = requestAnimationFrame(scrollLoop);
    };

    const end = (drop: boolean, keepMenu = false) => {
      window.clearTimeout(liftTimer);
      window.clearTimeout(openTimer);
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("contextmenu", noMenu, true);
      document.removeEventListener("touchmove", noScroll);
      active.current = null;
      const ln = ref.current.line.current;
      if (ln) ln.hidden = true;
      if (!keepMenu) el.removeAttribute("data-pressed");
      if (!lifted) return;
      // A sloppy click: never found a target, stayed inside its own row, under 500 ms.
      if (!touch && drop && !hadTarget && performance.now() - downAt < 500) {
        const r = el.getBoundingClientRect();
        if (at.x >= r.left && at.x <= r.right && at.y >= r.top && at.y <= r.bottom) {
          // Swallow a synthetic click from the same release so openSession runs once.
          ref.current.justDragged.current = true;
          window.setTimeout(() => {
            ref.current.justDragged.current = false;
          }, 0);
          ref.current.setDrag(null);
          ref.current.openRow(key, howOf(lastEvent));
          return;
        }
      }
      ref.current.justDragged.current = true;
      // A click that never comes (a drop elsewhere) leaves no mark on the next one.
      window.setTimeout(() => {
        ref.current.justDragged.current = false;
      }, 400);
      ref.current.setDrag(null);
      const planned = drop && target && dropMove(target);
      if (planned) arrange(store, key, planned, { source: "pointer" });
    };

    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      at = { x: ev.clientX, y: ev.clientY };
      if (!lifted) {
        if (touch) {
          if (!pressed) {
            if (touchScrolls(at.x - start.x, at.y - start.y)) end(false);
            return;
          }
          if (Math.hypot(at.x - pressedAt.x, at.y - pressedAt.y) >= TOUCH_MOVE_PX) {
            pressed = false;
            el.removeAttribute("data-pressed");
            lift();
          }
          return;
        }
        if (!dragStarts({ touch, dx: at.x - start.x, dy: at.y - start.y, held })) return;
        lift();
        return;
      }
      ev.preventDefault();
      place();
      aim();
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      at = { x: ev.clientX, y: ev.clientY };
      lastEvent = { metaKey: ev.metaKey, ctrlKey: ev.ctrlKey, shiftKey: ev.shiftKey, altKey: ev.altKey };
      // Released after a long-press without moving: leave the menu sheet open (data-pressed clears when it closes).
      if (touch && pressed && !lifted) {
        end(false, true);
        return;
      }
      end(true);
    };
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      if (pressed && !lifted) closeMenu(false, { immediate: true });
      end(false);
    };
    const esc = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (pressed && !lifted) closeMenu(false, { immediate: true });
      end(false);
    };
    // While pressed or lifted on touch, suppress the browser's own contextmenu; let our own __touch through.
    const noMenu = (ev: Event) => {
      if ((ev as { __touch?: boolean }).__touch) return;
      if (!lifted && !pressed) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
    };
    const noScroll = (ev: TouchEvent) => {
      if ((lifted || pressed) && ev.cancelable) ev.preventDefault();
    };

    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", esc, true);
    window.addEventListener("contextmenu", noMenu, true);
    document.addEventListener("touchmove", noScroll, { passive: false });
    if (touch)
      liftTimer = window.setTimeout(() => {
        held = true;
        pressed = true;
        pressedAt = { ...at };
        el.setAttribute("data-pressed", "");
        haptic("selection");
        const menuEv = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: at.x,
          clientY: at.y,
        });
        el.dispatchEvent(Object.assign(menuEv, { __touch: true }));
        // Lifting the finger after a long-press is not a tap on the row.
        const swallow = (c: Event) => {
          c.preventDefault();
          c.stopPropagation();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 800);
      }, LONG_PRESS_MS);
    active.current = () => {
      if (pressed && !lifted) closeMenu(false, { immediate: true });
      end(false);
    };
  }, []);
}
