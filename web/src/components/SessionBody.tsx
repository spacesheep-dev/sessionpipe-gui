// SPDX-License-Identifier: Apache-2.0
// One session's body, used by the Session page and by the side panel through
// components/SessionView.tsx (this module is its own chunk, fetched once the app is idle
// or the first session opens): on the page its title bar (PageBar: back, the state glyph
// and the title, then where it runs, the "⋯" menu), in the panel nothing above the
// timeline but the panel's own head; then the
// timeline grouped by turn (newest page first, older pages on demand, the stream
// appending) and the docked composer. The page scrolls the window or <main>. The panel scrolls its
// own element (`scrollRef`). The view sticks to the bottom while the person is within
// 48 px of it; scrolled up, nothing moves and an "n new" pill offers the way back. A
// session with several answers since the person last looked opens on a New line above
// the first of them instead (lib/newLine.ts), and one asking to start on a long plan on
// the plan's first line (PlanPanel). In
// Simple mode (lib/settings.ts) the same view is a chat: the person's prompts as bubbles
// on the right, the assistant's replies as plain prose under its name, the tools of a
// turn folded into one line. A message sent from here is drawn where its turn is or will
// be: a session this device started is its layout from the first frame (its first
// message as the title and the first bubble, one status row following the machine's
// acks), and the first hook event fills it in place (control/Starting.tsx). A turn that
// was stopped is drawn once, in its place, with what it had written and "Stopped" where
// a running turn says it is running (lib/replies.ts). Every row of
// the timeline has its own right-click menu (long-press on touch); the empty space around
// it has the view's options.
import type {
  AgentRun,
  Attention,
  ControlActivity,
  Delegation,
  MachineControl,
  SessionKey,
  SessionState,
  SessionSummary,
  StoredEvent,
  Tier,
} from "@shared/api";
import { sessionKey, splitKey } from "@shared/api";
import {
  createContext,
  Fragment,
  type MutableRefObject,
  type ReactNode,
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
import { forkOf } from "../control/Activity";
import { PromptBody, promptParts, SentFilesRows } from "../control/Attachments";
import { machineHome, tildify } from "../control/folders";
import { useAnswersOut, useControlActivity } from "../control/hooks";
import { SessionControl } from "../control/SessionControl";
import {
  appliedFact,
  editAgain,
  optionsIgnored,
  SentFailure,
  StatusRow,
  sentRow,
  startTitle,
  useStartOf,
} from "../control/Starting";
import { signHint } from "../control/signer";
import { useSessionSend } from "../control/useSend";
import { handoffEndWords, harnessCommand, isFinal, REFUSAL_WORDS, refusalWords, sentLine } from "../control/words";
import { useLimits, useMachines, useMachinesMap, useResyncs, useSession, useStore } from "../data/hooks";
import { LIST_PREVIEW, TAIL, takeWarm } from "../data/prefetch";
import { mergeBySeq, rereadQuery, rereadShort, tapSession } from "../data/sessionFeed";
import { agentLabel, agentsFact, agentType, openAgent, taskNotification } from "../lib/agents";
import "../lib/acp";
import { FilesButton } from "../files/FilesButton";
import { BESIDE, FilesDrawer } from "../files/FilesDrawer";
import { closeDrawer, FILE_PARAM, openDrawer, toggleDrawer, useDrawer } from "../files/state";
import { useAskedInput } from "../lib/askedInput";
import { useColumnRef } from "../lib/column";
import { usePhoneLayout, wideLayout } from "../lib/device";
import {
  ATTENTION_LABEL,
  attentionMessage,
  basename,
  customSessionTitle,
  harnessMark,
  isPlanReview,
  isQuestion,
  modelShort,
  repoBranch,
  repoShort,
  STATE_LABEL,
  sessionTitle,
  toolLabel,
} from "../lib/format";
import { useGiveWay } from "../lib/giveWay";
import { labelMenu } from "../lib/labels";
import { absoluteUrl, agentItems, askItem, copyItem, sessionItems } from "../lib/menus";
import { reducedMotion, useFlip } from "../lib/motion";
import { accountMode } from "../lib/net";
import { leftOff, type NewLineAt, newLinePlace } from "../lib/newLine";
import { lastHeard } from "../lib/offline";
import { usePageScrollerRef } from "../lib/pageScroll";
import { clockTime, eventWindows, leftBecause, sentenceName, servedBy, swaps, swapWords } from "../lib/pool";
import { cutReply, cutReplyStart, cutWords, said, stoppedWords, turnWords } from "../lib/replies";
import { useResizeAnchor, windowSize } from "../lib/resizeAnchor";
import { AGENT_PARAM, back, hrefFor, Link, navigate, sessionPath, setSearchParam, useSearchParam } from "../lib/router";
import { backgroundFact, submittedLabel } from "../lib/runs";
import { setTierLens, useAppSettings, useLens } from "../lib/settings";
import { useShortcut } from "../lib/shortcuts";
import { syncSpins } from "../lib/spin";
import { JUMP_EVENT, openSplit, takeJump } from "../lib/split";
import { agentTabKey } from "../lib/splitState";
import { atTier, TIER_HINT, TIER_LABEL } from "../lib/tier";
import { ClockHold, clock, dur, ms, useNow } from "../lib/time";
import { triggerWords } from "../lib/triggered";
import {
  type AgentItem,
  type DelegationItem,
  type EventItem,
  eventWords,
  groupTurns,
  handoffAnswer,
  type PromptWords,
  promptWords,
  sentTurns,
  type ToolItem,
  type Turn,
  turnBegan,
  turnSeq,
  unframe,
} from "../lib/turns";
import { NEW_WORDS } from "../native/accountWords.new";
import { HistoryOrMissing } from "../search/HistoryEntry";
import { AgentGlyph, AgentNow, AgentText } from "./AgentRow";
import { AskedSessions } from "./AskedSessions";
import { CopyIconButton, HarnessGlyph, MidCut, Redacted, Segmented, Since, Spinner, StateDot } from "./bits";
import { confirmAction, type MenuItem, type MenuList, MoreButton, openMenu, tidy, useContextMenu } from "./ContextMenu";
import { answerable } from "./ControlStrip";
import { LabelDot, useLabelKeys } from "./LabelDot";
import { CodeFrame, Markdown } from "./Markdown";
import { BackButton, PageBar } from "./PageBar";
import { foldPlan } from "./PlanText";
import { askingFact } from "./SessionCard";
import { SessionTitleIcon } from "./SessionIcon";
import { answerItems, SessionLoading, type SessionViewProps } from "./SessionView";
import { openUsage } from "./UsageGlance";
import "../styles/lineage.css";

/** The size of each older page; the newest page (TAIL) is data/prefetch's, which warms
 *  it on hover. Both slim: the full event is fetched only when a row is expanded. */
const OLDER = 200;
/** While following a live session, rows past this many are let go from the top (they
 *  are one "Older turns" click away), so a tab left open for hours stays small. */
const LIVE_CAP = TAIL + 2 * OLDER;
/** The view sticks to the bottom only while the person is this close to it. */
const PIN_PX = 48;
/** Arrivals the "new below" pill doesn't count: a reply growing, a heartbeat, a status
 *  line's usage report (none is a row of its own). */
const QUIET_TYPES = new Set(["turn.progress", "session.heartbeat", "limits.observed"]);
/** A delivered message with no turn of its own yet keeps its row this long. */
const DELIVERED_HOLD_MS = 120_000;

/** No open prompts, as one array, so what is read from them is not read again each render. */
const NO_PROMPTS: Attention[] = [];
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `#seq-N` on the URL: the row a search hit asks to open on (pages/Review.tsx), read once. */
const hashSeq = (): number | null => {
  const m = /^#seq-(\d+)$/.exec(location.hash);
  return m ? Number(m[1]) : null;
};

type Leaf = Extract<MenuItem, { run: unknown }>;

/** "Send a message…" and "Stop the running turn…", read off the strip when the menu
 *  opens: what a surface puts beside the session's own items. */
function controlItems(root: HTMLElement | null): { send: Leaf | null; cancel: Leaf | null } {
  const ta = root?.querySelector<HTMLTextAreaElement>(".ctl textarea");
  const cancel = root?.querySelector<HTMLButtonElement>(".ctl-cancel");
  const hint = root?.querySelector(".ctl-hint")?.textContent?.trim();
  return {
    send: ta
      ? {
          label: "Send a message…",
          action: "session.prompt",
          disabled: ta.disabled ? hint || true : undefined,
          run: () => focusPrompt(ta),
        }
      : null,
    cancel: cancel
      ? {
          label: "Stop the running turn…",
          action: "session.cancel",
          disabled: cancel.disabled || undefined,
          run: () => void askCancel(cancel),
        }
      : null,
  };
}

const focusPrompt = (ta: HTMLTextAreaElement) => {
  ta.focus();
  ta.scrollIntoView({ block: "nearest" });
};
const askCancel = async (btn: HTMLButtonElement) => {
  const ok = await confirmAction({
    title: "Stop the running turn?",
    body: "The agent stops what it is doing; the session stays open for the next message.",
    action: "Stop the turn",
  });
  if (ok && btn.isConnected && !btn.disabled) btn.click();
};

/** The tier lens as a radio submenu (Advanced). */
const lensMenu = (lens: Tier): MenuItem => ({
  label: "Tier lens",
  items: ([0, 1, 2, 3] as Tier[]).map((t) => ({
    label: `${t} · ${cap(TIER_LABEL[t])}`,
    radio: true,
    checked: lens === t,
    run: () => setTierLens(t),
  })),
});

/** What the timeline's rows share: where links point, which prompts are open, the menus
 *  that reach the strip, the machine a sent message went to, and the one anchor an
 *  expanding row keeps. */
interface Timeline {
  path: string;
  open: ReadonlySet<string>;
  working: boolean;
  state?: SessionState;
  /** When the session's latest event came: how long a quiet one has been quiet. */
  lastAt?: string;
  /** The tools an open prompt with no answer out is about, by their own names: such a call
   *  is asking, not running. A prompt names no call, only its tool. */
  asking: ReadonlySet<string>;
  /** An open prompt has no answer out yet: the session asks. With every answer out, its
   *  calls run as far as this page knows. */
  asks: boolean;
  root: RefObject<HTMLDivElement | null>;
  session: () => SessionSummary | undefined;
  /** The session's subagents (its summary's). */
  agents: readonly AgentRun[];
  /** The agent the view was opened on (`?agent=`, an agent tab): its block opens. */
  focus: string | null;
  /** Scroll to an agent's block and open it (a "Subagent finished" row). */
  showAgent: (id: string) => void;
  mode: "page" | "panel";
  /** The session's machine, as a sent message's row names it. */
  machine: string;
  online: boolean;
  control?: MachineControl;
  /** Puts a message's words back in the composer ("Edit and send again"). */
  compose: (text: string) => void;
  /** A row about to open or close in place: keep it where it is on screen, and stop
   *  following the bottom (the person is reading). Returns the let-go for a change that
   *  did not come (a read that failed), so no later change is held to it. */
  anchorOn: (el: HTMLElement) => () => void;
  /** The plan review open now, on a computer read in the conversation (PlanPanel): its
   *  prompt, the key of the call it is about, and its plan once read whole from the call's
   *  input (lib/askedInput.ts, the strip's own read), `read` once that read is over. */
  plan?: { id: string; item: string; text?: string; read: boolean };
  /** The open plan's panel has its plan: the view opens on it, once per prompt. */
  planShown: (id: string) => void;
}
/** A message sent from here that carried files (SentFilesRows). */
const carriedFiles = (a: ControlActivity): boolean => !!a.files?.length;

const TimelineCtx = createContext<Timeline | null>(null);
const useTimeline = () => useContext(TimelineCtx)!;
/** What the timeline's rows share, the instant its clocks stand at (null: they run), and
 *  the sent messages whose files its prompts show. */
function TimelineScope({
  value,
  standAt,
  files,
  children,
}: {
  value: Timeline;
  standAt: number | null;
  /** The messages sent from here with files (SentFilesRows). */
  files: readonly ControlActivity[];
  children: ReactNode;
}) {
  return (
    <ClockHold.Provider value={standAt}>
      <TimelineCtx.Provider value={value}>
        <SentFilesRows.Provider value={files}>{children}</SentFilesRows.Provider>
      </TimelineCtx.Provider>
    </ClockHold.Provider>
  );
}

/** The link to a row of this session (the view jumps to it on open); none on a spacesheep
 *  account, whose page of the session has no address for a row. */
const seqLink = (path: string, seq: number | undefined) =>
  seq === undefined || accountMode() || !absoluteUrl(path) ? null : `${absoluteUrl(path)}#seq-${seq}`;

/** Whether a message sent from here, with no turn of its own in the view, still gets its
 *  row at the end of the timeline: while it is on its way; once it failed, was stopped or
 *  was just delivered, only when nothing began after it (`lastStart`: when the latest
 *  turn began). A stopped one has no turn to wait for (its row is where what it had
 *  written is), so it stays like a failure's words. A start without its session yet
 *  always. */
function stillPending(a: ControlActivity, lastStart: number, hasTurns: boolean, now: number): boolean {
  if (a.kind === "start") return !hasTurns;
  if (!isFinal(a)) return true;
  const at = Date.parse(a.at);
  if (Number.isFinite(lastStart) && at < lastStart) return false;
  if (a.outcome !== "delivered" || stoppedWords(a.reply ?? "") !== null) return true;
  return now - Date.parse(a.ackedAt ?? a.at) < DELIVERED_HOLD_MS;
}

/** A prompt whose text its machine keeps (a privacy tier below 2): said as the feature it
 *  is, with a small lock, never as a gap ("A prompt of 110 characters"). */
const PROMPT_KEPT = "Its machine sends at a tier that keeps prompt text on the machine; only the length arrives.";
function PromptKept({ chars }: { chars: number | undefined }) {
  return (
    <>
      <svg className="prompt-lock" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
        <rect x="2.5" y="5.25" width="7" height="5" rx="1.25" fill="currentColor" />
        <path d="M4 5.25V4a2 2 0 0 1 4 0v1.25" fill="none" stroke="currentColor" strokeWidth="1.45" />
      </svg>
      {chars !== undefined ? (
        <>
          Prompt not shared · <span className="num">{chars}</span> characters
        </>
      ) : (
        "Prompt not shared"
      )}
    </>
  );
}

export function SessionBody({ harness, id, mode, scrollRef, onSession, onForgotten, agent }: SessionViewProps) {
  const pageAgent = useSearchParam(AGENT_PARAM);
  const focusAgent = (mode === "page" ? pageAgent : agent) ?? null;
  const store = useStore();
  const key = sessionKey(harness, id);
  const live = useSession(key);
  // A start this device signed names the key before any event does (STEER-SPEC B.5).
  const started = useStartOf(key);
  const machines = useMachinesMap();
  const machineList = useMachines();
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [summary, setSummary] = useState<SessionSummary | undefined>();
  const [children, setChildren] = useState<SessionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  // The tier lens is the app's (Settings › Tier lens, the chip, `l`); this control reads
  // and writes it. "all" is tier 3 here. Simple mode: the chat, everything shown.
  const lensSetting = useLens();
  const lens: Tier = lensSetting ?? 3;
  const { mode: uiMode } = useAppSettings();
  const chat = uiMode === "simple";
  const [follow, setFollow] = useState(true);
  const followRef = useRef(follow);
  followRef.current = follow;
  /** Within PIN_PX of the bottom (read on every scroll; a ref, so growth can read it). */
  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  /** Events that arrived while the person was scrolled up (the "n new" pill). */
  const [unseen, setUnseen] = useState(0);
  /** The window's size when a scroll or a growth was last looked at. */
  const sizeSeen = useRef<readonly [number, number] | null>(null);
  /** Following at the end when the window began to change size: the end is kept until
   *  the page has settled in the new one, whatever the scrolls in between say. */
  const pinnedAtResize = useRef(false);
  /** Whether the window is another size than when this was last asked. For another width,
   *  whether the end was being followed is written down then, before a scroll the new size
   *  causes can say otherwise. A change of height alone (a browser's toolbar) rewraps
   *  nothing, so the end is not kept through it: the reader may be scrolling away. */
  const resized = useCallback((): boolean => {
    const was = sizeSeen.current;
    const now = windowSize();
    sizeSeen.current = now;
    if (!was || (was[0] === now[0] && was[1] === now[1])) return false;
    if (was[0] !== now[0] && followRef.current && pinned.current) pinnedAtResize.current = true;
    return true;
  }, []);
  /** The row a disclosure click asked to keep in place (Timeline.anchorOn). */
  const held = useRef<{ el: HTMLElement; top: number } | null>(null);
  const lastSeq = useRef(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const columnRef = useColumnRef(listRef);

  const [hasOlder, setHasOlder] = useState(false);
  const [olderBusy, setOlderBusy] = useState(false);
  const firstSeq = useRef<number | undefined>(undefined);
  /** Taken just before older events are prepended, to keep the viewport still: the first row
   *  on screen (by seq) and where it was, plus the page height as a fallback. */
  const anchor = useRef<{ seq: number | null; top: number; height: number; y: number } | null>(null);
  const firstPaint = useRef(true);

  // The scroller: the panel's element, the page's <main>, or the window.
  const pageScrollRef = usePageScrollerRef();
  const sc = useCallback(() => scrollRef?.current ?? pageScrollRef?.current ?? null, [scrollRef, pageScrollRef]);
  const scrollHeight = useCallback(() => sc()?.scrollHeight ?? document.documentElement.scrollHeight, [sc]);
  const scrollY = useCallback(() => sc()?.scrollTop ?? window.scrollY, [sc]);
  const viewHeight = useCallback(() => sc()?.clientHeight ?? window.innerHeight, [sc]);
  const scrollTo = useCallback(
    (y: number, smooth = false) => {
      const el = sc();
      const behavior: ScrollBehavior = smooth && !reducedMotion() ? "smooth" : "auto";
      if (el) el.scrollTo({ top: y, behavior });
      else window.scrollTo({ top: y, behavior });
    },
    [sc],
  );
  const scrollBy = useCallback(
    (d: number) => {
      const el = sc();
      if (el) el.scrollTop += d;
      else window.scrollBy(0, d);
    },
    [sc],
  );
  /** To the very end, and stay there. */
  const toBottom = useCallback(
    (smooth = false) => {
      pinned.current = true;
      scrollTo(scrollHeight(), smooth);
    },
    [scrollTo, scrollHeight],
  );
  const setFollowing = useCallback(
    (on: boolean) => {
      followRef.current = on;
      setFollow(on);
      if (on) {
        setUnseen(0);
        toBottom(true);
      }
    },
    [toBottom],
  );

  // The newest page in one round trip, with one listener on the stream from the open to
  // the close (data/sessionFeed.ts): what arrives while the page is read is merged into
  // it, what arrives after is appended. Older pages load on demand.
  const resyncs = useResyncs();
  /** The `resyncs` this view's events were last read at. */
  const readAt = useRef(0);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const errorRef = useRef(error);
  errorRef.current = error;
  useEffect(() => {
    let cancelled = false;
    lastSeq.current = -1;
    firstSeq.current = undefined;
    firstPaint.current = true;
    setEvents([]);
    setLoading(true);
    setError(null);
    setHasOlder(false);
    readAt.current = store.get().resyncs;
    const ahead = reload === 0 ? takeWarm(key, readAt.current) : undefined;
    const append = (e: StoredEvent) => {
      setEvents((prev) => {
        if (prev.some((p) => p.session.seq === e.session.seq)) return prev;
        let next = [...prev, e];
        if (e.session.seq < lastSeq.current) next.sort((a, b) => a.session.seq - b.session.seq);
        lastSeq.current = Math.max(lastSeq.current, e.session.seq);
        if (followRef.current && next.length > LIVE_CAP) {
          next = next.slice(next.length - LIVE_CAP);
          firstSeq.current = next[0]!.session.seq;
          setHasOlder(true);
        }
        return next;
      });
      setTotal((t) => t + 1);
      // The pill counts what landed below the fold; a growing reply is one thing, not many.
      if (!pinned.current && !QUIET_TYPES.has(e.type)) setUnseen((n) => n + 1);
    };
    const tap = tapSession(store, key, append, ahead ? [...ahead.since] : []);
    (async () => {
      try {
        const d = await (ahead?.answer ??
          store.transport.session(harness, id, {
            tail: true,
            limit: TAIL,
            slim: true,
            preview: LIST_PREVIEW,
          }));
        if (cancelled) return;
        const page = await newestWhole(store, harness, id, d.events);
        if (cancelled) return;
        const acc = mergeBySeq(page.slice(), tap.release());
        lastSeq.current = acc[acc.length - 1]?.session.seq ?? -1;
        firstSeq.current = d.firstSeq ?? acc[0]?.session.seq;
        setSummary(d.session);
        setChildren(d.children);
        setTotal(d.total);
        setHasOlder(!!d.hasOlder);
        setEvents(acc);
      } catch (err) {
        if (cancelled) return;
        tap.release();
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      tap.stop();
    };
  }, [store, harness, id, key, reload]);

  // The stream came back (a drop, a page shown again after a long time away): the events
  // it kept from this view are read, once, and put where they belong. What the view shows
  // stays as it is, and so does where it is scrolled to; nothing is drawn twice or taken
  // away. An answer that comes back full means more than a page was missed: the view then
  // opens on the newest page as it does cold, without the skeleton. A page that had not
  // loaded is opened again.
  useEffect(() => {
    if (loading || resyncs === readAt.current) return;
    readAt.current = resyncs;
    if (errorRef.current && !eventsRef.current.length) {
      setReload((n) => n + 1);
      return;
    }
    let cancelled = false;
    let timer = 0;
    const page = { slim: true, preview: LIST_PREVIEW };
    const read = async (tries: number) => {
      try {
        const q = rereadQuery(eventsRef.current, TAIL);
        let d = await store.transport.session(harness, id, { ...q, ...page });
        const afresh = !!q.tail || rereadShort(d.events);
        if (afresh && !q.tail) d = await store.transport.session(harness, id, { tail: true, limit: TAIL, ...page });
        d = { ...d, events: await newestWhole(store, harness, id, d.events, eventsRef.current) };
        if (cancelled) return;
        setSummary(d.session);
        setChildren(d.children);
        setTotal(d.total);
        const held = eventsRef.current;
        const from = d.events[0]?.session.seq ?? Number.POSITIVE_INFINITY;
        const merged = (prev: StoredEvent[]) =>
          afresh
            ? mergeBySeq(
                d.events.slice(),
                prev.filter((e) => e.session.seq > from),
              )
            : mergeBySeq(prev, d.events);
        const next = merged(held);
        if (next === held) return;
        if (afresh) {
          firstSeq.current = d.firstSeq ?? next[0]?.session.seq;
          setHasOlder(!!d.hasOlder);
        } else if (!(followRef.current && pinned.current)) {
          // Rows may land above what is on screen (recorded late): the first row in view
          // stays put. The anchor is this change's alone: dropped if the stream brought the
          // same events first and nothing is drawn for it.
          const row = firstVisibleRow(rootRef.current, sc());
          if (row.seq !== null) {
            const mine = { ...row, height: scrollHeight(), y: scrollY() };
            anchor.current = mine;
            requestAnimationFrame(() => {
              if (anchor.current === mine) anchor.current = null;
            });
          }
        }
        const seen = new Set(held.map((e) => e.session.seq));
        const added = next.filter((e) => !seen.has(e.session.seq) && !QUIET_TYPES.has(e.type)).length;
        if (!pinned.current && added) setUnseen((n) => n + added);
        setEvents((prev) => {
          let list = merged(prev);
          lastSeq.current = Math.max(lastSeq.current, list[list.length - 1]?.session.seq ?? -1);
          if (followRef.current && list.length > LIVE_CAP) {
            list = list.slice(list.length - LIVE_CAP);
            firstSeq.current = list[0]!.session.seq;
            setHasOlder(true);
          }
          return list;
        });
      } catch {
        // Not read (the connection went again): asked again a few times; the next snapshot asks anyway.
        if (!cancelled && tries < 3) timer = window.setTimeout(() => void read(tries + 1), 1500 * (tries + 1));
      }
    };
    void read(0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [store, harness, id, loading, resyncs, sc, scrollHeight, scrollY]);

  // A session started from here was not on the receiver when the page opened (404); once
  // its first event lands, read it again, once.
  const retried = useRef(false);
  const appeared = !!live;
  useEffect(() => {
    if (!error || !appeared || retried.current) return;
    retried.current = true;
    setReload((n) => n + 1);
  }, [error, appeared]);

  /** The previous page of older events, prepended; the viewport stays where it was. */
  const loadOlder = useCallback(async () => {
    const before = firstSeq.current;
    if (olderBusy || before === undefined) return;
    setOlderBusy(true);
    try {
      const d = await store.transport.session(harness, id, { before, limit: OLDER, slim: true, preview: LIST_PREVIEW });
      anchor.current = { ...firstVisibleRow(rootRef.current, sc()), height: scrollHeight(), y: scrollY() };
      if (d.firstSeq !== undefined) firstSeq.current = d.firstSeq;
      setHasOlder(!!d.hasOlder);
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.session.seq));
        return [...d.events.filter((e) => !seen.has(e.session.seq)), ...prev];
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOlderBusy(false);
    }
  }, [store, harness, id, olderBusy, scrollHeight, scrollY, sc]);

  /** Scroll to the row of a seq when it is loaded (centred, marked for a moment), and then
   *  drop the hash that asked for it (the entry's state stays: a Settings mark, the split's);
   *  true when the row was there. */
  const jumpTo = useCallback((seq: number | null): boolean => {
    if (seq === null) return false;
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-seq="${seq}"]`);
    if (!row) return false;
    if (location.hash === `#seq-${seq}`) history.replaceState(history.state, "", location.pathname + location.search);
    followRef.current = false;
    pinned.current = false;
    setFollow(false);
    row.scrollIntoView({ block: "center" });
    row.classList.add("is-target");
    setTimeout(() => row.classList.remove("is-target"), 1600);
    return true;
  }, []);
  /** Scroll to an agent's block (it opens itself: it is the focus, or was just asked). */
  const [shownAgent, setShownAgent] = useState<string | null>(null);
  const jumpToAgent = useCallback((agentId: string | null): boolean => {
    if (!agentId) return false;
    const block = rootRef.current?.querySelector<HTMLElement>(`[data-agent="${CSS.escape(agentId)}"]`);
    if (!block) return false;
    // Off at once, not at the next render: the view's growth would otherwise pin it
    // straight back to the bottom.
    followRef.current = false;
    pinned.current = false;
    setFollow(false);
    block.scrollIntoView({ block: "start" });
    return true;
  }, []);
  const showAgent = useCallback(
    (agentId: string) => {
      setShownAgent(agentId);
      requestAnimationFrame(() => jumpToAgent(agentId));
    },
    [jumpToAgent],
  );
  // The address's #seq is the page's own; a tab beside is handed its row (lib/split.ts
  // handJump), on its first paint below or here when it is already open.
  const tabKey = mode === "panel" && agent ? agentTabKey(key, agent) : key;
  useEffect(() => {
    const onHash = () => mode === "page" && jumpTo(hashSeq());
    const onJump = () => {
      if (firstPaint.current) return;
      const seq = takeJump(tabKey);
      if (seq !== null) jumpTo(seq);
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener(JUMP_EVENT, onJump);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener(JUMP_EVENT, onJump);
    };
  }, [jumpTo, mode, tabKey]);

  /** Open on a row when what comes from it on is taller than two thirds of the view: the
   *  row a third of the way down, so it reads from its start. */
  const landOn = useCallback(
    (el: HTMLElement): boolean => {
      const top = el.getBoundingClientRect().top - (sc()?.getBoundingClientRect().top ?? 0) + scrollY();
      if (scrollHeight() - top <= (viewHeight() * 2) / 3) return false;
      followRef.current = false;
      pinned.current = false;
      setFollow(false);
      scrollTo(top - viewHeight() / 3);
      return true;
    },
    [sc, scrollY, scrollHeight, viewHeight, scrollTo],
  );
  /** Open on the New line, so the first new answer reads from its start. */
  const toNewLine = useCallback((): boolean => {
    const line = rootRef.current?.querySelector<HTMLElement>(".new-line");
    return !!line && landOn(line);
  }, [landOn]);
  /** The plan reviews the view has opened on, or let be: each is landed on once, so its
   *  growth later, or a reread, never moves the view again. */
  const landedPlans = useRef(new Set<string>());
  /** Open on the open plan's first line (a computer's PlanPanel), once per prompt. */
  const toPlan = useCallback((): boolean => {
    const el = rootRef.current?.querySelector<HTMLElement>(".turn-plan[data-plan-open]");
    const id = el?.dataset.planOpen;
    if (!el || !id || landedPlans.current.has(id)) return false;
    landedPlans.current.add(id);
    return landOn(el);
  }, [landOn]);
  /** The open plan came in after the first paint (its read is the strip's): open on it
   *  then, the same way, unless the person has already scrolled away from the bottom. */
  const planShown = useCallback(
    (id: string) => {
      if (firstPaint.current || landedPlans.current.has(id)) return;
      if (followRef.current && pinned.current) toPlan();
      else landedPlans.current.add(id);
    },
    [toPlan],
  );

  // Bottom-anchored first paint (the newest turn is what a session opens on, unless the
  // URL names a row or there is a New line to open on), before the browser paints, and a
  // still viewport when older events land above it, whether or not the browser's own
  // scroll anchoring already moved it.
  useLayoutEffect(() => {
    if (events.length === 0) return;
    if (firstPaint.current) {
      firstPaint.current = false;
      const seq = takeJump(tabKey) ?? (mode === "page" ? hashSeq() : null);
      if (!jumpTo(seq) && !jumpToAgent(focusAgent) && !toNewLine() && !toPlan()) toBottom();
      return;
    }
    const a = anchor.current;
    if (a) {
      anchor.current = null;
      const row = a.seq === null ? null : rootRef.current?.querySelector(`[data-seq="${a.seq}"]`);
      if (row) {
        const d = row.getBoundingClientRect().top - a.top;
        if (Math.abs(d) > 1) scrollBy(d);
      } else {
        const want = a.y + (scrollHeight() - a.height);
        if (Math.abs(scrollY() - want) > 1) scrollTo(want);
      }
    }
  }, [
    events,
    scrollTo,
    scrollBy,
    scrollHeight,
    scrollY,
    jumpTo,
    jumpToAgent,
    focusAgent,
    toNewLine,
    toPlan,
    toBottom,
    tabKey,
    mode,
  ]);
  // Asked for another agent while open (a second "Open beside" on the same tab, the URL).
  const lastFocus = useRef(focusAgent);
  useEffect(() => {
    if (focusAgent === lastFocus.current) return;
    lastFocus.current = focusAgent;
    if (focusAgent) requestAnimationFrame(() => jumpToAgent(focusAgent));
  }, [focusAgent, jumpToAgent]);

  // Sticking to the bottom (Slack's, iMessage's): whatever grows the view (a new row, a
  // reply streaming, the composer's own lines, a font arriving) keeps the end in sight,
  // but only while following and within PIN_PX of it; scrolled up, nothing moves. Runs
  // before paint (a ResizeObserver callback), so a cold open never shows a re-anchor.
  // A disclosure that opened or closed keeps its own row where it was instead.
  const shape = !live && !summary && !started ? (loading ? "loading" : "missing") : "view";
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver !== "function") return;
    let last = root.offsetHeight;
    const ro = new ResizeObserver(() => {
      const h = root.offsetHeight;
      if (h === last) return;
      last = h;
      const a = held.current;
      if (a) {
        held.current = null;
        if (a.el.isConnected) {
          const d = a.el.getBoundingClientRect().top - a.top;
          if (Math.abs(d) > 1) scrollBy(d);
        }
        return;
      }
      resized();
      if (pinnedAtResize.current || (followRef.current && pinned.current)) scrollTo(scrollHeight());
    });
    ro.observe(root);
    return () => ro.disconnect();
  }, [shape, scrollTo, scrollBy, scrollHeight, resized]);
  // A phone unfolded, folded or turned, a window dragged narrower: the row being read
  // stays where it was under the bar (lib/resizeAnchor.ts), by the paragraph inside a reply
  // longer than the screen. Followed at its end, the end is the place.
  const settlingInSize = useResizeAnchor({
    rows: "[data-seq]:not(.turn-head)",
    key: "data-seq",
    blocks: ".md > *",
    of: key,
    root: () => rootRef.current,
    scroller: sc,
    barBottom: () => barBottom(rootRef.current, sc()),
    enabled: () => !pinnedAtResize.current && !(followRef.current && pinned.current),
    settle: (last) => {
      resized();
      if (!pinnedAtResize.current) return;
      scrollTo(scrollHeight());
      if (last) pinnedAtResize.current = false;
    },
  });
  // Where the person is: following resumes when they come back down to the end, and
  // stops the moment they scroll up away from it. A scroll that comes with another window
  // size is not theirs: the browser is fitting the page to its new window, and WebKit
  // sends it first, with the end already out of reach. Nor is any scroll while the end is
  // kept through that change, or while the page settles in the new size: in WebKit the
  // layout the size class decides comes a frame or two later, and a folded phone's page,
  // shorter for it, is clamped to its end, which is not the reader coming down to it.
  useEffect(() => {
    const target: EventTarget = sc() ?? window;
    let lastY = scrollY();
    resized();
    const onScroll = () => {
      const y = scrollY();
      if (resized() || pinnedAtResize.current || settlingInSize()) {
        lastY = y;
        return;
      }
      const near = scrollHeight() - (y + viewHeight()) <= PIN_PX;
      pinned.current = near;
      setAway(!near);
      if (near) {
        setUnseen(0);
        if (!followRef.current && y > lastY) {
          followRef.current = true;
          setFollow(true);
        }
      } else if (y < lastY - 2 && followRef.current) {
        followRef.current = false;
        setFollow(false);
      }
      lastY = y;
    };
    target.addEventListener("scroll", onScroll, { passive: true });
    return () => target.removeEventListener("scroll", onScroll);
  }, [sc, scrollY, viewHeight, scrollHeight, resized, settlingInSize]);
  const anchorOn = useCallback((el: HTMLElement) => {
    followRef.current = false;
    pinned.current = false;
    setFollow(false);
    const a = { el, top: el.getBoundingClientRect().top };
    held.current = a;
    return () => {
      if (held.current === a) held.current = null;
    };
  }, []);
  // Every disclosure in the timeline (a tool's details, "Ran 4 tools", a subagent's
  // block) keeps the row that was clicked where it is: caught on the way down, before the
  // row opens, in one listener for the view.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onClick = (e: MouseEvent) => {
      const row = (e.target as Element | null)?.closest?.(".timeline summary, .timeline .agent-toggle");
      if (row instanceof HTMLElement && root.contains(row)) anchorOn(row);
    };
    root.addEventListener("click", onClick, true);
    return () => root.removeEventListener("click", onClick, true);
  }, [anchorOn, shape]);

  /** The events of a page are slim (data cut to a preview); the detail route has the
   *  whole event. Swap one in by its seq. */
  const fillEv = useCallback(
    async (e: StoredEvent) => {
      const full = await wholeEvent(store, harness, id, e);
      if (full) setEvents((prev) => prev.map((p) => (p.session.seq === full.session.seq ? full : p)));
    },
    [store, harness, id],
  );

  // A copy of another session (a message sent there went to a fork, CONTROL.md §6): the
  // original, named in the bar, linked.
  const isCopy = useCallback((a: ControlActivity) => forkOf(a) === key, [key]);
  const original = useControlActivity(isCopy)[0]?.session ?? "";
  const originalSummary = useSession(original);
  // The agents this page asked (the handoff sheet's `from`): their rows at the end of the
  // view until the events say what became of them (AskRows).
  const isFromHere = useCallback(
    (a: ControlActivity) => a.from === key && a.session !== key && (a.kind === "prompt" || a.kind === "start"),
    [key],
  );
  const askedFromHere = useControlActivity(isFromHere);

  const s = live ?? summary;
  // The launcher is a subscription: a run's page finds a launcher that reports later. The
  // runs a session launched are in its list of the sessions it asked (AskedSessions).
  const launcherKey = s?.launchedBy && s.launchedBy !== key ? s.launchedBy : "";
  const launcherSummary = useSession(launcherKey);
  const sRef = useRef(s);
  sRef.current = s;
  useEffect(() => {
    if (s) onSession?.(s);
  }, [s, onSession]);

  // The docked bar's height, so a row scrolled into view (a jump, the focused prompt) is
  // never left under it (styles/session.css: scroll-padding-bottom).
  useEffect(() => {
    if (mode !== "page") return;
    const bar = rootRef.current?.querySelector<HTMLElement>(".sess-ctl");
    if (!bar || typeof ResizeObserver !== "function") return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty("--sess-ctl-h", `${Math.round(bar.offsetHeight)}px`));
    ro.observe(bar, { box: "border-box" });
    return () => {
      ro.disconnect();
      root.style.removeProperty("--sess-ctl-h");
    };
  }, [mode, s?.key]);

  const visible = useMemo(
    () => events.map((e) => atTier(e, lens)).filter((e): e is StoredEvent => e !== null),
    [events, lens],
  );
  const agentRuns = s?.agents;
  const turns = useMemo(() => groupTurns(visible, agentRuns), [visible, agentRuns]);
  const hidden = events.length - visible.length;
  // Every loaded event's turns, whatever the lens leaves out: what a sent message joins.
  const allTurns = useMemo(() => (lens >= 3 ? turns : groupTurns(events, agentRuns)), [lens, turns, events, agentRuns]);

  // The New line (lib/newLine.ts). Where the person left off is read as the session first
  // shows, before useSeen marks it read, and only when it was unread then; the line is
  // placed once this session's first page is in and stays put while the page is open.
  // A cold open can have its page before the marks (the stream's snapshot): it waits for
  // them, re-rendered once when they land (useSeen can't move them before either).
  const marksIn = useSyncExternalStore(store.subscribe, () => !!store.get().marks.since);
  const opened = useRef<{ key: string; mark?: string; line?: NewLineAt | null; late?: boolean } | null>(null);
  if (marksIn && s?.key === key && opened.current?.key !== key) {
    const mark = leftOff(s, store.get().marks);
    if (mark !== null) opened.current = { key, mark };
  }
  const first = events[0];
  const pageIn = !loading && !!first && sessionKey(first.harness.name, first.session.id) === key;
  if (pageIn && opened.current?.key === key && opened.current.line === undefined) {
    opened.current.line = newLinePlace(allTurns, opened.current.mark, { attended: s?.attended });
    opened.current.late = !firstPaint.current;
  }
  const newLineSeq = opened.current?.key === key ? opened.current.line?.seq : undefined;
  // Placed after the first paint (the marks came after the page): open on it then, the
  // same way, unless the person has already scrolled away from the bottom.
  useLayoutEffect(() => {
    const o = opened.current;
    if (newLineSeq === undefined || !o?.late) return;
    o.late = false;
    if (followRef.current && pinned.current) toNewLine();
  }, [newLineSeq, toNewLine]);

  // The messages sent from here to this session (its start among them), and the turn each
  // became: the turn shows the words as they were signed (tier 2 sends only a length),
  // the files and, until the turn has a reply of its own, the reply the machine streamed
  // back. One still on its way has its row at the end, where its turn will be.
  const isMine = useCallback(
    // A send nobody heard the answer to is no message of the session yet: the composer says it.
    (a: ControlActivity) =>
      a.session === key && (a.kind === "prompt" || a.kind === "start") && !forkOf(a) && !a.unheard,
    [key],
  );
  const sentAll = useControlActivity(isMine);
  // Every message sent from here with files: the machine's list in a turn's words names
  // each file by the message's nonce (a start's by its session), and its bytes are the
  // row's. One list for the whole timeline, new only when a message with files is.
  const withFiles = useControlActivity(carriedFiles);
  const filesSeen = withFiles.map((a) => a.id).join();
  const fileRows = useMemo(() => withFiles, [filesSeen]);
  const joined = useMemo(
    () =>
      sentTurns(
        sentAll.map((a) => ({
          id: a.id,
          at: a.at,
          takenAt: a.takenAt,
          text: promptParts(a.text ?? "").body,
          files: a.files,
          start: a.kind === "start",
          outcome: a.outcome,
          code: a.code,
          ackedAt: a.ackedAt,
        })),
        allTurns,
        (t) => promptParts(t).body,
        { fromStart: !hasOlder },
      ),
    [sentAll, allTurns, hasOlder],
  );
  const sentByTurn = useMemo(() => {
    const m = new Map<number, ControlActivity>();
    for (const a of sentAll) {
      const n = joined.get(a.id);
      if (n !== undefined) m.set(n, a);
    }
    return m;
  }, [sentAll, joined]);
  // A just-delivered message keeps its row a while; only then does the view need a clock.
  const holding = sentAll.some((a) => a.outcome === "delivered" && !joined.has(a.id));
  const clockNow = useNow(holding ? "coarse" : "off");
  const pending = useMemo(() => {
    const begun = allTurns.filter((t) => t.start);
    // When the latest turn began: by its own date, but never later than its start reached
    // the receiver, whose clock a message's `at` is on. By the date alone a machine whose
    // clock is ahead dropped a failure the moment it was drawn.
    const last = begun[begun.length - 1]?.start;
    const lastStart = Math.min(ms(last?.time), ms(last?.arrivedAt));
    return sentAll.filter((a) => !joined.has(a.id) && stillPending(a, lastStart, begun.length > 0, clockNow)).reverse();
  }, [sentAll, joined, allTurns, clockNow]);
  // A pending turn takes the number (and so the key) its real turn will have: the first
  // hook event fills the same block in place.
  const lastN = Math.floor(Math.max(0, ...turns.map((t) => t.n), ...allTurns.map((t) => t.n)));
  /** The loaded window ends at the latest turn, so its last turn is turn `counts.turns`. */
  const loadedTurns = turns.filter((t) => t.start).length;
  const turnOffset = Math.max(0, (s?.counts.turns ?? loadedTurns) - loadedTurns);

  const isLive = !!s && (s.state === "working" || s.state === "needs_you");
  // A session this device started: its first turns slide into place as they arrive.
  const fresh = !!started && turns.filter((t) => t.start).length <= 2;
  useFlip(listRef, 12);

  // The machine the session (or the start) runs on.
  const startMachine = started ? machineList.find((m) => m.control?.machineId === started.machineId) : undefined;
  const machineName = s?.machine ?? startMachine?.name ?? "the machine";
  const control = s?.machine ? machines.get(s.machine)?.control : startMachine?.control;

  // The pool at work on this session (UX-SPEC §7.1, §7.2): the account serving it when it
  // is not its own, and each moment it switched, from its own limits.observed events. An
  // account is named as the machine's pool names it, else by its login's email.
  const limits = useLimits();
  const poolAccounts = control?.pool?.accounts;
  const logins = control?.accounts;
  const nameFor = useCallback(
    (id: string | undefined): string | undefined => {
      if (!id) return undefined;
      const pooled = poolAccounts?.find((a) => a.id === id);
      if (pooled) return sentenceName(pooled, poolAccounts);
      const login = logins?.find((a) => a.id === id);
      return login?.email ? sentenceName({ id, email: login.email }) : login?.name;
    },
    [poolAccounts, logins],
  );
  const served = s ? (s.servedBy ?? servedBy(events, s, { fromStart: !hasOlder })) : null;
  const swapRows = useMemo(() => {
    if (!s) return [];
    const reports = events.filter((e) => e.type === "limits.observed");
    return swaps(events, s, { fromStart: !hasOlder }).map((sw) => {
      // Why it left: the last report of the account it left, read at that report's time;
      // failing that, what the hello says of that account now.
      const prior = reports
        .filter((e) => e.session.seq < sw.seq && (e.data?.account_id ?? s.accountId) === sw.from)
        .at(-1);
      const acct = poolAccounts?.find((a) => a.id === sw.from);
      const because =
        (prior ? leftBecause({ entry: { windows: eventWindows(prior) } }, Date.parse(prior.time)) : null) ??
        (acct
          ? leftBecause(
              { status: acct.status, limitedBy: acct.limitedBy, entry: limits.find((e) => e.accountId === sw.from) },
              Date.now(),
            )
          : null);
      return { seq: sw.seq, text: swapWords(nameFor(sw.to) ?? "another account", nameFor(sw.from), because) };
    });
  }, [events, s, hasOlder, poolAccounts, limits, nameFor]);
  // Each switch goes to the turn it fell in: the last turn whose start precedes it.
  const swapNotes = useMemo(() => {
    const by = new Map<number, string[]>();
    for (const sw of swapRows) {
      let home: number | undefined;
      for (const t of turns) if ((turnSeq(t) ?? -1) <= sw.seq) home = t.n;
      if (home !== undefined) by.set(home, [...(by.get(home) ?? []), sw.text]);
    }
    return by;
  }, [swapRows, turns]);
  const compose = useCallback(
    (text: string) => window.dispatchEvent(new CustomEvent("sp:compose", { detail: { key, text } })),
    [key],
  );

  // The Files drawer (web/src/files): the files this session read and changed, from the
  // receiver's index and the loaded events at the lens. One drawer per surface (the
  // page's and the panel's), toggled from the bar, the panel's head and ⇧F; on the page,
  // `?file=<path>` opens it on one file and follows the one shown.
  const drawer = useDrawer(key, mode);
  const fileParam = useSearchParam(FILE_PARAM);
  useEffect(() => {
    if (mode === "page" && fileParam) openDrawer(key, fileParam, "page");
  }, [mode, fileParam, key]);
  useEffect(() => {
    if (mode !== "page") return;
    const shown = drawer.open ? drawer.path : null;
    if (fileParam !== shown) setSearchParam(FILE_PARAM, shown, { replace: true });
  }, [mode, drawer.open, drawer.path, fileParam]);
  // Over the timeline (the panel, a narrow page) the drawer covers it: what is under it
  // leaves the tab order and the accessibility tree until the drawer closes.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !drawer.open) return;
    const mq = window.matchMedia(BESIDE);
    const covered = () => [
      ...root.querySelectorAll<HTMLElement>(":scope > .timeline, :scope > .sess-ctl, :scope > .page-note"),
    ];
    const apply = () => {
      const on = mode === "panel" || !mq.matches;
      for (const el of covered()) el.toggleAttribute("inert", on);
    };
    apply();
    mq.addEventListener("change", apply);
    return () => {
      mq.removeEventListener("change", apply);
      for (const el of covered()) el.removeAttribute("inert");
    };
  }, [drawer.open, mode]);
  /** A jump the drawer asks for: beside the timeline the row is in view; over it the
   *  drawer steps aside first. */
  const jumpFromFiles = useCallback(
    (seq: number): boolean => {
      if (mode === "page" && window.matchMedia(BESIDE).matches) return jumpTo(seq);
      closeDrawer(key, mode);
      requestAnimationFrame(() => jumpTo(seq));
      return true;
    },
    [mode, key, jumpTo],
  );

  // The session keys (lib/shortcuts.ts). A view in the panel answers only while it is the
  // active tab; the page's view wins over the panel's unless focus is inside the panel.
  const inert = () => !rootRef.current || !!rootRef.current.closest(".panel-body--off") || !s;
  const click = (sel: string) => {
    if (inert()) return false;
    const el = rootRef.current?.querySelector<HTMLButtonElement>(sel);
    if (!el || el.disabled) return false;
    el.click();
    return true;
  };
  const keyOpts = { within: rootRef, priority: mode === "page" ? 1 : 0 };
  useShortcut("session.allow", () => click(".ctl .btn--allow:not(:disabled)"), keyOpts);
  useShortcut("session.deny", () => click(".ctl .btn--deny:not(:disabled)"), keyOpts);
  useShortcut(
    "session.cancel",
    () => {
      if (inert()) return false;
      const el = rootRef.current?.querySelector<HTMLButtonElement>(".ctl-cancel:not(:disabled)");
      if (!el) return false;
      void askCancel(el);
    },
    keyOpts,
  );
  useShortcut(
    "session.prompt",
    () => {
      if (inert()) return false;
      const ta = rootRef.current?.querySelector<HTMLTextAreaElement>(".ctl textarea:not(:disabled)");
      if (!ta) return false;
      focusPrompt(ta);
    },
    keyOpts,
  );
  useShortcut("session.follow", () => (inert() || !isLive ? false : setFollowing(!followRef.current)), keyOpts);
  useShortcut(
    "session.openPage",
    () => (inert() || mode === "page" ? false : navigate(sessionPath(harness, id))),
    keyOpts,
  );
  useShortcut("session.older", () => (inert() || !hasOlder || olderBusy ? false : void loadOlder()), keyOpts);
  // The "n new" pill's way back, from the keyboard.
  useShortcut("session.latest", () => (inert() ? false : setFollowing(true)), keyOpts);
  // ⇧A: the strip's "Ask another agent…" (the Handoff sheet), where the strip offers it.
  useShortcut("session.ask", () => click("[data-ctl-ask]:not(:disabled)"), keyOpts);
  // ⇧F: the Files drawer.
  useShortcut("session.files", () => (inert() ? false : toggleDrawer(key, mode)), keyOpts);
  // ⌥⌘1 … ⌥⌘7 label this session, ⌥⌘0 clears it.
  useLabelKeys(() => (inert() ? [] : [key]), keyOpts);

  const path = sessionPath(harness, id);
  const followItem = (): MenuItem | null =>
    isLive
      ? {
          label: "Follow the live turn",
          action: "session.follow",
          checked: follow,
          run: () => setFollowing(!followRef.current),
        }
      : null;
  // The empty space of the view: how it shows, not what it shows.
  const bgMenu = useContextMenu(
    () => [
      followItem(),
      hasOlder && {
        label: "Older turns",
        action: "session.older",
        disabled: olderBusy || undefined,
        run: () => void loadOlder(),
      },
      { sep: true },
      !chat && lensMenu(lens),
      { sep: true },
      ((send) => send && { ...send, label: "Focus the prompt" })(controlItems(rootRef.current).send),
      mode === "panel" && { label: "Open as page", action: "session.openPage", run: () => navigate(path) },
    ],
    { title: () => (sRef.current ? sessionTitle(sRef.current) : "Session") },
  );
  // The docked bar: the answers and the strip's own actions, never the view's options.
  const ctlMenu = useContextMenu(() => {
    const cur = sRef.current;
    if (!cur) return null;
    const { send, cancel } = controlItems(rootRef.current);
    return [...answerItems(rootRef.current, cur), { sep: true }, send, cancel];
  });

  // A prompt whose answer is out asks no more (answers.ts, the same on every surface).
  const prompts = s?.openAttentions ?? NO_PROMPTS;
  const out = useAnswersOut(prompts);
  const unanswered = useMemo(() => prompts.filter((a) => out[a.attentionId]?.status !== "sent"), [prompts, out]);
  // The open plan review and the call it is about: the newest of its tool with no end, or
  // the one named by its id (lib/askedInput.ts reads the same call's input).
  const planAsk = prompts.find((a) => isPlanReview(a) && answerable(a));
  const planItem = useMemo(() => {
    if (!planAsk) return undefined;
    let newest: string | undefined;
    for (let t = turns.length - 1; t >= 0 && !newest; t--)
      for (let i = turns[t]!.items.length - 1; i >= 0; i--) {
        const it = turns[t]!.items[i]!;
        if (it.kind !== "tool" || toolOf(it) !== planAsk.tool) continue;
        if (it.started?.data.call_id === planAsk.attentionId) return it.key;
        if (!it.ended && !newest) newest = it.key;
      }
    return newest;
  }, [planAsk, turns]);
  const planRead = useAskedInput(s, planAsk);
  const planWords = planRead.input?.plan;
  const planText = typeof planWords === "string" && planWords.trim() ? planWords : undefined;
  const plan = useMemo(
    () =>
      planAsk && planItem
        ? { id: planAsk.attentionId, item: planItem, text: planText, read: planRead.read }
        : undefined,
    [planAsk, planItem, planText, planRead.read],
  );
  const timeline = useMemo<Timeline>(
    () => ({
      path,
      open: new Set(prompts.map((a) => a.attentionId)),
      working: s?.state === "working",
      state: s?.state,
      lastAt: s?.lastAt,
      asking: new Set(unanswered.flatMap((a) => (a.tool ? [a.tool] : []))),
      asks: unanswered.length > 0,
      root: rootRef,
      session: () => sRef.current,
      agents: agentRuns ?? [],
      focus: shownAgent ?? focusAgent,
      showAgent,
      mode,
      machine: machineName,
      online: control?.online ?? false,
      control,
      compose,
      anchorOn,
      plan,
      planShown,
    }),
    [
      path,
      prompts,
      unanswered,
      s?.state,
      s?.lastAt,
      agentRuns,
      shownAgent,
      focusAgent,
      showAgent,
      mode,
      machineName,
      control,
      compose,
      anchorOn,
      plan,
      planShown,
    ],
  );
  // While its computer is offline nothing says how long a turn or a tool has run: the
  // rings of a session at work or gone quiet stop (styles/session.css) and, while it says
  // it is at work, the view's clocks stand at the last that was heard of it (its poll, or
  // the session's latest event), as they stand while the stream is down (SessionView). How
  // long a quiet one has been quiet still counts; an idle or done one has nothing to stop.
  // A machine with no control has no heartbeat to miss: never so.
  const machineOff = control?.online === false && (isLive || s?.state === "stale");
  const wasOffline = useRef(machineOff);
  useEffect(() => {
    if (wasOffline.current && !machineOff && rootRef.current) syncSpins(rootRef.current);
    wasOffline.current = machineOff;
  }, [machineOff]);
  const downAt = useContext(ClockHold);
  const heardAt = machineOff && isLive ? Math.max(ms(lastHeard(control)) || 0, ms(s?.lastAt) || 0) : 0;
  const standAt = downAt ?? (heardAt > 0 ? heardAt : null);

  // The composer arrives once the session does: it slides in under a page that was
  // starting, and is simply there on an ordinary open.
  const wasStarting = useRef(!s && !!started);
  if (!s && started) wasStarting.current = true;

  if (shape === "loading") return <SessionLoading mode={mode} rootRef={rootRef} />;
  if (shape === "missing") {
    // The receiver's "not_found" is the ordinary missing session, said in words; any other
    // failure is named as it came.
    const failed = error && !/^(not_found|404\b)/.test(error) ? error : null;
    const none = (
      <div className={`page session ${mode === "panel" ? "session--panel" : ""}`} ref={rootRef}>
        {mode === "page" && <PageBar title="Session" back={<BackButton onClick={() => back("/")} />} large={false} />}
        <div className="state state--center">
          <h2 className="state-title">{failed ? "This session didn't load" : "No such session here"}</h2>
          <p className="state-text">
            {failed ?? "This receiver holds nothing for it: it was forgotten, or never arrived."}
          </p>
          <div className="state-actions">
            <Link to="/" className="btn">
              Back to the board
            </Link>
          </div>
        </div>
      </div>
    );
    // Not on the receiver: this machine's own agent history may hold it (search/History.tsx).
    return failed ? none : <HistoryOrMissing harness={harness} id={id} mode={mode} rootRef={rootRef} fallback={none} />;
  }

  const kids = s ? (children.length ? children : childrenFromStore(store, key)) : [];
  // The session's own title once it has one; until then a start's first message, never
  // the folder's name.
  const custom = s ? customSessionTitle(s.key) : undefined;
  const title = custom
    ? custom
    : s?.title?.trim()
      ? sessionTitle(s)
      : (startTitle(started) ?? (s ? sessionTitle(s) : "New session"));
  const startState: SessionState = !started?.outcome ? "idle" : isFinal(started) ? "idle" : "working";
  const copyOf = original
    ? {
        path: sessionPath(splitKey(original).harness, splitKey(original).id),
        title: originalSummary ? sessionTitle(originalSummary) : "another session",
      }
    : undefined;
  // A launcher this receiver never saw is named by its key, so it can be looked up elsewhere.
  const launcher = launcherKey
    ? launcherSummary
      ? { path: sessionPath(launcherSummary.harness, launcherSummary.id), title: sessionTitle(launcherSummary) }
      : { path: null, title: launcherKey }
    : undefined;

  // The session's "⋯", in three sections at most: what it can be asked now (Allow, Deny,
  // a message, Stop), how the view shows and what it is (Follow, the lens, its own
  // items), then Forget, last on its own.
  const pageMenu = (): MenuList => {
    if (!s)
      return started ? [{ label: "Edit and start again", run: () => editAgain(started, startMachine?.name) }] : [];
    const { send, cancel } = controlItems(rootRef.current);
    const own = sessionItems(s, { store, surface: mode, children: kids, onForgotten }).filter((i) => !("sep" in i));
    return tidy([
      ...answerItems(rootRef.current, s),
      send,
      cancel,
      { sep: true },
      followItem(),
      { label: "Files", action: "session.files", checked: drawer.open, run: () => toggleDrawer(key, mode) },
      !chat && lensMenu(lens),
      ...own,
    ]);
  };

  const flags = !chat && s?.flags?.length ? s.flags : null;
  const applied = appliedFact(started);
  const waiting = s ? backgroundFact(s) : null;
  const folder = started?.cwd ? tildify(started.cwd, machineHome(control)) : undefined;
  // The timeline's rows: the loaded turns, each with the message sent from here that
  // became it, then the messages still on their way.
  // A "Session" group that only says the session started tells nothing the title band
  // does not (its time is in the meta's tooltip), and arriving a beat after the first
  // turn it pushed that turn down: the started moment held still but for it.
  const onlyStarted = (t: Turn) =>
    t.n === 0 &&
    !hasOlder &&
    t.items.length > 0 &&
    t.items.every(
      (i) =>
        i.kind === "event" &&
        i.e.type === "session.started" &&
        ["", "startup", undefined].includes(i.e.data?.source as string | undefined),
    );
  // A message a Stop handed over is an exchange made of its transcript, which a lens under
  // "conversation" leaves out: the message sent from here still has its row there.
  const shown = new Set(turns.map((t) => t.n));
  const veiled = allTurns
    .filter((t) => t.continues !== undefined && !shown.has(t.n) && sentByTurn.has(t.n))
    .map((t): Turn => ({ n: t.n, items: [], continues: t.continues }));
  const turnLabel = (n: number) =>
    n === 0
      ? hasOlder
        ? turnOffset > 0
          ? `Turn ${turnOffset}, continued`
          : "Earlier"
        : "Session"
      : `Turn ${n + turnOffset}`;
  const rows = [
    ...[...turns.filter((t) => !onlyStarted(t)), ...veiled]
      .sort((a, b) => a.n - b.n)
      .map((t) => ({ t, sent: sentByTurn.get(t.n), pending: false })),
    ...pending.map((a, i) => ({
      t: { n: lastN + 1 + i, items: [] } as Turn,
      sent: a as ControlActivity | undefined,
      pending: true,
    })),
  ];

  return (
    <TimelineScope value={timeline} standAt={standAt} files={fileRows}>
      <CodeFrame.Provider value={CodeWell}>
        <div
          className={`page session ${mode === "panel" ? "session--panel" : ""} ${chat ? "session--chat" : ""} ${drawer.open && s ? "session--files" : ""} ${s ? "" : "starting"}`}
          ref={rootRef}
          data-ui={chat ? "simple" : "advanced"}
          data-machine={machineOff ? "offline" : undefined}
          data-starting={
            !s && started
              ? started.outcome === "taken" && started.reply !== undefined
                ? "progress"
                : (started.outcome ?? "queued")
              : undefined
          }
          {...bgMenu}
        >
          {mode === "page" && (
            <PageBar
              back={<BackButton onClick={() => back("/")} />}
              title={
                <>
                  <StateDot state={s?.state ?? startState} />
                  {s && <BarLabel s={s} />}
                  {s && <SessionTitleIcon s={s} />}
                  <span className="sess-title-text">{title}</span>
                </>
              }
              titleClassName="sess-title"
              large={false}
              className="sess-bar"
              meta={
                s ? (
                  <>
                    <SessionMeta s={s} total={total} copyOf={copyOf} launcher={launcher} chat={chat} />
                    {applied && <span className="sess-applied">{applied}</span>}
                  </>
                ) : (
                  <>
                    <span className="sess-where">
                      {[machineName, harnessMark(harness).label, folder].filter(Boolean).join(" · ")}
                    </span>
                    {applied && <span className="sess-applied">{applied}</span>}
                  </>
                )
              }
              actions={
                <>
                  {s && <FilesButton session={key} mode="page" />}
                  <MoreButton build={pageMenu} title={() => title} />
                </>
              }
            />
          )}

          {s && <AskedSessions key={s.key} s={s} />}
          {!chat && s && lens < 3 && <LensTools lens={lens} hidden={hidden} maxTier={s.maxTier} />}
          {flags && (
            <p className="page-note sess-flags">
              {flags.map((f) => (
                <span key={f.kind} className={f.kind === "error_streak" ? "is-err" : undefined}>
                  {f.detail}
                </span>
              ))}
            </p>
          )}
          {served && s && (
            <p className="page-note sess-served" data-served>
              <span>
                Served by{" "}
                <a
                  href={`${hrefFor("/usage")}#${encodeURIComponent(`pool:${machineName}`)}`}
                  onClick={(ev) => {
                    if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                    ev.preventDefault();
                    openUsage(`pool:${machineName}`);
                  }}
                >
                  {nameFor(served.accountId) ?? "another account"}
                </a>{" "}
                since{" "}
                <time
                  className="num"
                  dateTime={served.since}
                  title={new Date(served.since).toLocaleString([], { hourCycle: "h23" })}
                >
                  {clockTime(served.since)}
                </time>
              </span>
            </p>
          )}
          {error && s && events.length > 0 && <p className="page-note is-err">{error}</p>}
          {/* Nothing came back because the request failed: say why, rather than an empty
              timeline that reads like a lens hiding everything. */}
          {error && s && events.length === 0 && !loading && (
            <p className="page-note is-err sess-load-err" role="alert">
              This session&rsquo;s events didn&rsquo;t load: {error}{" "}
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => setReload((n) => n + 1)}>
                Try again
              </button>
            </p>
          )}
          {waiting && (
            <p className="page-note sess-waiting">
              {waiting.replace(/^w/, "W")}; each one wakes the session when it finishes.
            </p>
          )}
          {optionsIgnored(started) && (
            <p className="page-note">
              {machineName} ran this at its own mode; its sessionpipe ignores per-session options.
            </p>
          )}

          <ol className={`timeline ${chat ? "timeline--chat" : ""}`} ref={columnRef}>
            {hasOlder && (
              <li className="older">
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  onClick={() => void loadOlder()}
                  disabled={olderBusy}
                >
                  {olderBusy ? "Loading…" : `Older turns · ${Math.max(0, total - events.length)} earlier events`}
                </button>
              </li>
            )}
            {rows.map(({ t, sent, pending: p }) => (
              <TurnBlock
                key={t.n}
                turn={t}
                newLine={
                  newLineSeq !== undefined && t.items.some((i) => i.kind === "event" && i.e.session.seq === newLineSeq)
                }
                sent={sent}
                pending={p}
                flip={fresh}
                swaps={swapNotes.get(t.n)}
                label={
                  // The harness counts a message its Stop handed over as the same turn.
                  t.continues ? `${turnLabel(t.continues)}, continued` : turnLabel(t.continues ?? t.n)
                }
                lens={lens}
                liveTurn={!p && !!s?.currentTurn && t === turns[turns.length - 1]}
                fill={fillEv}
                chat={chat}
                harness={s?.harness ?? harness}
              />
            ))}
            {s && <AskRows sent={askedFromHere} delegations={s.delegations ?? []} chat={chat} />}
            {!loading && !error && s && visible.length === 0 && rows.length === 0 && (
              <li className="page-note">{events.length > 0 ? "No events at this tier." : "No events yet."}</li>
            )}
            {/* A chat with nothing said yet (only the session's start): say so where the
                first message will land, rather than leave the column blank. */}
            {chat &&
              !loading &&
              s &&
              !hasOlder &&
              visible.length > 0 &&
              pending.length === 0 &&
              turns.every((t) => t.n === 0) && (
                <li className="state">
                  <h2 className="state-title">No messages yet</h2>
                  <p className="state-text">What you and the agent say shows here as it happens.</p>
                </li>
              )}
          </ol>

          {s && drawer.open && (
            <FilesDrawer
              session={s}
              control={control}
              mode={mode}
              events={visible}
              onJump={jumpFromFiles}
              chat={chat}
            />
          )}

          {s && (
            <div
              className={`sess-ctl ${chat ? "sess-ctl--chat" : ""} ${wasStarting.current ? "sess-ctl--arrive" : ""}`}
              {...ctlMenu}
            >
              {unseen > 0 && away && (
                <button type="button" className="sess-new" onClick={() => setFollowing(true)}>
                  <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                    <path
                      d="M6 2.5v7M3 6.5l3 3 3-3"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span className="num">{unseen > 99 ? "99+" : unseen}</span> new
                </button>
              )}
              {/* What this device sends goes on while the computer is offline: the control's
                  clocks run, as its rings do (styles/session.css), unless the stream is down. */}
              <ClockHold.Provider value={downAt}>
                <SessionControl session={s} control={control} attentions={s.openAttentions} chat={chat} />
              </ClockHold.Provider>
            </div>
          )}
        </div>
      </CodeFrame.Provider>
    </TimelineScope>
  );
}

/** A reply's fenced block, with its own menu. */
function CodeWell({ text, children }: { text: string; children: ReactNode }) {
  const menu = useContextMenu(() => [copyItem("Copy code", text)]);
  return (
    <div className="md-pre" {...menu}>
      {children}
    </div>
  );
}

/** The bar's meta, two facts in one muted tier: where it runs (machine · repo). The state
 *  is the glyph before the title; the model, the age, the counts and the tier are the
 *  meta's tooltip. A copy of another session names its original instead of the repo. */
function SessionMeta({
  s,
  total,
  copyOf,
  launcher,
  chat,
}: {
  s: SessionSummary;
  total: number;
  /** This session is a copy (a fork) of that one. */
  copyOf?: { path: string; title: string };
  /** The session that launched this one (`session.launched_by`); no path when this receiver never saw it. */
  launcher?: { path: string | null; title: string };
  chat: boolean;
}) {
  const repo = chat ? repoShort(s.repo) : repoBranch(s);
  const place = repo || (s.cwd ? basename(s.cwd) : "");
  const fact = agentsFact(s);
  // Asked by another session (sessionpipe ask, a handoff): that session, named and linked,
  // first; a `delegatedBy` session is not a subagent, so "for" never meets "parent".
  const parent = useSession(s.delegatedBy ?? "");
  const askedBy = s.delegatedBy ? splitKey(s.delegatedBy) : null;
  const trigger = triggerWords(s);
  const whereRef = useRef<HTMLSpanElement>(null);
  // The room is the bar's lead beside the title (the phone's line under it), never this
  // line's own box, which is as wide as what it holds.
  useGiveWay(whereRef, !!trigger, ".bar-lead, .bar-sub");
  const more = [
    STATE_LABEL[s.state],
    fact,
    askingFact(s),
    s.attended === false && "unattended",
    s.model && modelShort(s.model),
    `started ${new Date(s.startedAt).toLocaleString([], { hourCycle: "h23" })}`,
    plural(s.counts.turns, "turn"),
    plural(s.counts.tools, "tool"),
    s.counts.toolErrors > 0 && plural(s.counts.toolErrors, "error"),
    s.counts.filesChanged > 0 && plural(s.counts.filesChanged, "file"),
    s.counts.subagents > 0 && plural(s.counts.subagents, "subagent"),
    s.counts.compactions > 0 && plural(s.counts.compactions, "compaction"),
    plural(total, "event"),
    `arrived at tier ${s.maxTier}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className="sess-where" title={more} data-events={total} ref={whereRef}>
      {askedBy && (
        <span className="sess-for">
          for{" "}
          <Link to={sessionPath(askedBy.harness, askedBy.id)} title={parent ? sessionTitle(parent) : s.delegatedBy}>
            {parent ? sessionTitle(parent) : `a ${harnessMark(askedBy.harness).label} session`}
          </Link>
        </span>
      )}
      {s.machine && <span className="sess-machine">{s.machine}</span>}
      {copyOf ? (
        <span className="sess-copy">
          Copy of <Link to={copyOf.path}>{copyOf.title}</Link>
        </span>
      ) : (
        place && (
          <span className="sess-repo" data-give-way={trigger ? "" : undefined}>
            {place}
          </span>
        )
      )}
      {launcher && (
        <span className="sess-copy sess-launch">
          Launched by{" "}
          {launcher.path ? (
            <Link to={launcher.path} title={launcher.title}>
              {launcher.title}
            </Link>
          ) : (
            <span title={launcher.title}>{launcher.title}</span>
          )}
        </span>
      )}
      {/* A rule's run (session.triggered_by): words, not a link, since the receiver never
          sees the rule. Whole while the line holds it; where it does not, the repo gives
          way first (gone whole below a few characters), then the rule's name, cut in its
          middle. A stop for the keyboard, whose tooltip (the app's, at once on focus) says
          where the rule lives. Lineage, never authority. */}
      {trigger && (
        <span className="sess-trigger">
          <MidCut lead={trigger.lead} text={trigger.name} tip={trigger.tip} />
        </span>
      )}
    </span>
  );
}

/** The tier lens while it hides something (Advanced): one quiet line over the timeline
 *  with the segmented control Settings has, what it takes away, and Show all. At
 *  "everything" it is gone; the lens is then in "⋯" and on `l`. */
function LensTools({ lens, hidden, maxTier }: { lens: Tier; hidden: number; maxTier: Tier }) {
  return (
    <div
      className="lens sess-lens"
      title={`${TIER_HINT[lens]}${lens > maxTier ? ` · arrived at tier ${maxTier}` : ""}`}
    >
      <span className="lens-label sr-only">Tier lens</span>
      <Segmented<Tier>
        value={lens}
        onChange={(t) => setTierLens(t)}
        label="Tier lens"
        options={([0, 1, 2, 3] as Tier[]).map((t) => ({
          value: t,
          label: String(t),
          title: `${TIER_LABEL[t]}: ${TIER_HINT[t]}`,
        }))}
      />
      <span className="lens-hint">
        {cap(TIER_LABEL[lens])}
        {hidden > 0 ? <span className="num"> · {hidden} hidden</span> : null}
      </span>
      <button type="button" className="btn btn--sm btn--ghost lens-all" onClick={() => setTierLens(null)}>
        Show all
      </button>
    </div>
  );
}

/** Children straight from the live store, for when the detail call has not answered yet. */
function childrenFromStore(store: ReturnType<typeof useStore>, key: string): SessionSummary[] {
  const out: SessionSummary[] = [];
  const { harness, id } = { harness: key.slice(0, key.indexOf(":")), id: key.slice(key.indexOf(":") + 1) };
  for (const s of store.get().sessions.values()) if (s.harness === harness && s.parentId === id) out.push(s);
  return out;
}

type Fill = (e: StoredEvent) => Promise<void>;

/** One event whole, by its seq, from the detail route (on a spacesheep account the page's
 *  own store: a read on the phone). Undefined when the session no longer has it. */
async function wholeEvent(
  store: ReturnType<typeof useStore>,
  harness: string,
  id: string,
  e: StoredEvent,
): Promise<StoredEvent | undefined> {
  const d = await store.transport.session(harness, id, { after: e.session.seq - 1, limit: 1 });
  return d.events.find((x) => x.session.seq === e.session.seq);
}

/** A page with its newest reply whole: the view opens on it, and past the index's 2 KB it
 *  came cut. The copy the view already holds when that one is whole (`held`), else one
 *  event read before the page is drawn, so nothing grows under the reader; drawn cut, with
 *  its "Show more", when that read fails. */
async function newestWhole(
  store: ReturnType<typeof useStore>,
  harness: string,
  id: string,
  events: StoredEvent[],
  held: readonly StoredEvent[] = [],
): Promise<StoredEvent[]> {
  let i = events.length - 1;
  while (i >= 0 && events[i]!.type !== "turn.transcript" && events[i]!.type !== "turn.progress") i--;
  const e = events[i];
  if (!e || e.preview?.assistant === undefined) return events;
  const swap = (full: StoredEvent) => events.map((x) => (x === e ? full : x));
  const kept = held.find((x) => x.session.seq === e.session.seq);
  if (kept && kept.preview?.assistant === undefined) return swap(kept);
  try {
    const full = await wholeEvent(store, harness, id, e);
    return full ? swap(full) : events;
  } catch {
    return events;
  }
}

/** The bottom of what covers the top of this view: its bar, or in a panel with none the
 *  panel's own top edge. */
const barBottom = (root: HTMLElement | null, scroller: HTMLElement | null): number =>
  root?.querySelector(".bar")?.getBoundingClientRect().bottom ?? scroller?.getBoundingClientRect().top ?? 0;

/** The first timeline row of this view whose top edge is on screen (below the bar and a
 *  stuck turn head), by seq. Turn heads are sticky, so they never anchor. */
function firstVisibleRow(root: HTMLElement | null, scroller: HTMLElement | null): { seq: number | null; top: number } {
  if (!root) return { seq: null, top: 0 };
  const headerBottom = barBottom(root, scroller) + 28;
  for (const el of root.querySelectorAll<HTMLElement>("[data-seq]:not(.turn-head)")) {
    const top = el.getBoundingClientRect().top;
    if (top >= headerBottom) return { seq: Number(el.dataset.seq), top };
  }
  return { seq: null, top: 0 };
}

function TurnBlock({
  turn,
  lens,
  liveTurn,
  fill,
  label,
  chat = false,
  harness = "",
  sent,
  pending = false,
  flip = false,
  newLine = false,
  swaps,
}: {
  turn: Turn;
  lens: Tier;
  liveTurn: boolean;
  fill: Fill;
  label: string;
  /** Simple mode: the turn as a chat exchange (see ChatTurn). */
  chat?: boolean;
  harness?: string;
  /** The message sent from here that this turn is (or will be). */
  sent?: ControlActivity;
  /** No event of this turn has arrived yet: the message is on its way. */
  pending?: boolean;
  /** Slide into place as the turns around it arrive (a session started here). */
  flip?: boolean;
  /** The first answer since the person last looked: the New line sits above it. */
  newLine?: boolean;
  /** The pool switched accounts during this turn: one quiet row each (UX-SPEC §7.2). */
  swaps?: string[];
}) {
  const { machine, online, control, compose, session, working, state, agents, asks } = useTimeline();
  const transcript = [...turn.items].reverse().find((i) => i.kind === "event" && i.e.type === "turn.transcript") as
    | EventItem
    | undefined;
  const progress = transcript
    ? undefined
    : ([...turn.items].reverse().find((i) => i.kind === "event" && i.e.type === "turn.progress") as
        | EventItem
        | undefined);
  const ended = turn.items.find((i) => i.kind === "event" && i.e.type === "turn.ended") as EventItem | undefined;
  // What it said, from its own record and from the acks of the message that became it,
  // and whether it was stopped (lib/replies.ts). A stopped turn is over whatever the
  // session's reading still says: its process is gone, and no hook of its own said so.
  const words = turnWords({
    own: (transcript ?? progress)?.e.data.assistant,
    reply: sent?.reply,
    final: !!sent && isFinal(sent),
    reason: ended?.e.data.reason,
  });
  const live = liveTurn && !words.stopped;
  // A call with no end runs only in the latest turn of a working session, as the turn's
  // own Running row and the board say. While the session waits for the person it is
  // asking, and once every answer is out it runs; once nothing has come for a while,
  // quiet; any other was cut off.
  const look: ToolLook | undefined = !live
    ? undefined
    : working
      ? "run"
      : state === "needs_you"
        ? asks
          ? "ask"
          : "run"
        : state === "stale"
          ? "quiet"
          : undefined;
  // Only a running turn or a running tool shows a moving duration; the other blocks
  // (most of the page) have nothing to redraw each second. A subagent's tools run while
  // it does, whatever its parent is at, unless this turn was stopped under it (agentOver).
  const stoppedAt = words.stopped ? ms(ended?.e.time) : undefined;
  const hasRunningTool = turn.items.some((i) => {
    if (i.kind === "tool") return !i.ended && look === "run";
    if (i.kind !== "agent") return false;
    const run = runOf(i, agents);
    return run.state === "running" && !agentOver(run, stoppedAt) && i.tools.some((t) => !t.ended);
  });
  const now = useNow(live || hasRunningTool ? "fine" : "off");
  // The person's words as the record has them; cut there, the message sent from here
  // as it was signed (lib/turns.ts promptWords).
  const promptEv = (transcript ?? progress)?.e;
  const written = promptWords(promptEv, sent?.text);
  const prompt = written.text;
  const promptChars = turn.start?.data.prompt_chars as number | undefined;
  // A turn someone asked for: it began with a prompt, or with a message its Stop handed over.
  const asked = !!turn.start || turn.continues !== undefined;
  const began = turnBegan(turn);
  const startMs = ms(began);
  const endMs = ms(ended?.e.time);
  // A Stop's own `ms` counts from the turn's start, not from the message it handed over.
  // A stopped turn's end is stamped by the hook that began the next turn, however much
  // later that was: without an `ms` of its own, how long it ran is not known.
  const elapsed = ended
    ? ((turn.start ? (ended.e.data.ms as number | undefined) : undefined) ??
      (words.stopped ? undefined : endMs - startMs))
    : live
      ? now - startMs
      : undefined;
  const startSeq = turn.start?.session.seq;
  // Claude Code's own follow-up when a background agent stops: not a person's prompt.
  const notice = taskNotification(prompt);
  // An answer a handoff brought back (CONTROL.md §6): the asked agent's words, not the
  // person's, but only once the events say a handoff was relayed here (a prompt anyone
  // writes can wear the frame; without the delegation it shows as the message it is).
  const framed = prompt ? handoffAnswer(prompt) : undefined;
  const answer =
    framed && relayedFrom(session()?.delegations, framed.harness, turn.start?.time ?? sent?.at) ? framed : undefined;
  // What the machine said of the message sent from here: its failure, in place; while
  // it is on its way (or the agent is at it with nothing to show yet) the one status row.
  const failed = !!sent && isFinal(sent) && sent.outcome !== "delivered";
  const ackReply = words.ack;
  // The row a link to the turn's reply lands on, whichever record its words came from.
  const replySeq = (transcript ?? progress)?.e.session.seq;
  const status = (() => {
    if (!sent || failed || words.stopped) return null;
    if (pending) return sentRow(sent, { machine, online });
    if (live && !ended)
      return {
        text: "Running",
        since: sent.takenAt ?? began,
        spinning: true,
        tip: undefined,
        state: "running",
      };
    return null;
  })();
  const failure = failed && sent ? <SentFailure a={sent} machine={machine} control={control} onEdit={compose} /> : null;
  // Where a running turn says it is running, a stopped one says so: one quiet line, a
  // sentence when it had written nothing.
  const stoppedLine = words.stopped ? (words.own || words.ack ? "Stopped" : "Stopped before the first word.") : null;

  if (chat)
    return (
      <ChatTurn
        turn={turn}
        lens={lens}
        liveTurn={live}
        fill={fill}
        now={now}
        harness={harness}
        prompt={prompt}
        written={written}
        notice={notice?.agentId}
        answer={answer}
        promptChars={promptChars}
        transcript={transcript}
        progress={progress}
        ended={ended}
        sent={sent}
        pending={pending}
        ownReply={words.own}
        ackReply={ackReply}
        stopped={stoppedLine}
        look={look}
        status={status}
        failure={failure}
        flip={flip}
        newLine={newLine}
        swaps={swaps}
      />
    );

  const endReason = ended ? String(ended.e.data.reason ?? "stop") : undefined;
  const endErr = endReason === "error";
  // How it ended, when not the usual way. A turn stopped at its terminal ends with
  // `interrupt`: its Stopped line says that, in words.
  const endOdd = endReason && endReason !== "stop" && endReason !== "interrupt" && !endErr ? endReason : undefined;
  const items = turn.items.filter(
    (it) => !(it.kind === "event" && (it.e.type === "turn.progress" || it.e.type === "turn.ended")),
  );
  return (
    <li
      className={`turn ${live || (pending && !failed && !words.stopped) ? "turn--live" : ""} ${turn.n === 0 ? "turn--pre" : ""}`}
      data-flip={flip ? String(turn.n) : undefined}
    >
      <TurnHead
        label={label}
        start={turn.start}
        at={began ?? sent?.at}
        elapsed={elapsed}
        running={(live && !ended) || (pending && !!sent && !isFinal(sent))}
        reason={endOdd}
        error={endErr ? String(ended?.e.data.error ?? "the turn ended with an error") : undefined}
      />
      {asked ? (
        notice ? (
          <AgentNotice agentId={notice.agentId} seq={startSeq} />
        ) : prompt ? (
          <Prompt
            text={prompt}
            seq={startSeq}
            by={submittedLabel(turn.start?.data.submitted_by)}
            files={written.fromSent ? sent?.files : undefined}
            e={promptEv}
            cut={written.cut}
            fill={fill}
          />
        ) : sent?.text ? (
          <Prompt text={sent.text} seq={startSeq} sent={sent} />
        ) : (
          <p className="prompt prompt--hidden" title={PROMPT_KEPT}>
            <PromptKept chars={promptChars} />
          </p>
        )
      ) : pending && sent?.text ? (
        <Prompt text={sent.text} sent={sent} />
      ) : null}
      <ol className="turn-items">
        {items.length === 0 && status && <StatusRow {...status} chat={false} />}
        {items.map((it) => {
          if (it.kind === "tool") {
            const plan = isPlanCall(it);
            // A plan's call is its name alone: the panel under it draws the plan (the raw
            // input stays under the chevron).
            const row = <ToolRow key={it.key} item={it} lens={lens} now={now} fill={fill} look={look} bare={plan} />;
            if (!plan) return row;
            // A plan review's plan, right under its own call: the turn goes on under it.
            return (
              <Fragment key={it.key}>
                {row}
                <PlanPanel item={it} lens={lens} fill={fill} live={live} as="li" />
              </Fragment>
            );
          }
          if (it.kind === "agent")
            return <AgentBlock key={it.key} item={it} lens={lens} now={now} fill={fill} stoppedAt={stoppedAt} />;
          if (it.kind === "delegation") return <AskRow key={it.key} item={it} as="li" />;
          const e = it.e;
          if (e.type === "turn.transcript") {
            if (it !== transcript) return null;
            // The acks' reply stands for its words, or it was stopped with nothing said:
            // what is drawn below is this row.
            if (!words.own && (ackReply || words.stopped)) return newLine ? <NewLine key={it.key} /> : null;
            const reply = <Reply key={it.key} e={e} text={words.own} turnSeq={startSeq} fill={fill} />;
            return newLine ? (
              <Fragment key={it.key}>
                <NewLine />
                {reply}
              </Fragment>
            ) : (
              reply
            );
          }
          if (e.type === "attention.needed") return <AttentionMarker key={it.key} e={e} />;
          if (e.type === "subagent.started" || e.type === "subagent.ended") return <AgentMarker key={it.key} e={e} />;
          return <EventMarker key={it.key} e={e} />;
        })}
        {newLine && !transcript && <NewLine />}
        {progress && words.own && (
          <Reply e={progress.e} text={words.own} turnSeq={startSeq} fill={fill} live={!words.stopped} />
        )}
        {ackReply && <AckReply text={ackReply} live={!!sent && !isFinal(sent)} seq={replySeq} />}
        {stoppedLine && <StatusRow text={stoppedLine} spinning={false} chat={false} state="stopped" />}
        {swaps?.map((text) => (
          <li key={text} className="marker marker--swap" data-swap>
            <Lead />
            <span className="marker-body">
              <span>{text}</span>
            </span>
          </li>
        ))}
        {endErr && ended && <EndMarker e={ended.e} />}
        {failure && <li className="turn-failed">{failure}</li>}
      </ol>
    </li>
  );
}

/** A turn's section head: its number, then trailing how long it ran (and why it stopped,
 *  when that was not the usual end); when it started shows on hover. Sticky under the
 *  bar, so the turn a row belongs to is always in sight. The "Turn ended" row it used to
 *  be followed by is this head's duration now. */
function TurnHead({
  label,
  start,
  at,
  elapsed,
  running,
  reason,
  error,
}: {
  label: string;
  start?: StoredEvent;
  /** When it began: its first event, or when the message was sent. */
  at?: string;
  elapsed?: number;
  running: boolean;
  /** How it stopped, when not the usual way ("interrupted"). */
  reason?: string;
  /** It ended with an error: the ✕ beside the duration, the words in its row below. */
  error?: string;
}) {
  const { path } = useTimeline();
  const seq = start?.session.seq;
  const menu = useContextMenu(() => [
    copyItem("Copy link to this turn", seqLink(path, seq)),
    at && copyItem("Copy time", at),
  ]);
  return (
    <header className="turn-head" data-seq={seq} {...menu}>
      <span className="turn-n">{label}</span>
      {running && <Spinner label="turn running" />}
      <span className="turn-facts num">
        {at && (
          <time className="turn-time" dateTime={at} title={new Date(at).toLocaleString([], { hourCycle: "h23" })}>
            {clock(at).slice(0, 5)}
          </time>
        )}
        {reason && <span className="turn-reason">{reason.replace(/_/g, " ")}</span>}
        {error && (
          <span className="turn-err" role="img" aria-label="ended with an error" title={error}>
            <ErrGlyph />
          </span>
        )}
        {elapsed !== undefined && <span className="turn-dur meta-col">{dur(elapsed)}</span>}
      </span>
    </header>
  );
}

/** The small ✕ that is an error's one signal in a row: red, 10 px, in the glyph column. */
function ErrGlyph() {
  return (
    <svg className="err-glyph" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
      <path d="M3 3l6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/** Reading a slim event whole for a button that asks for it ("Show all", "Show more"):
 *  `load` resolves true once the read went through, and `state` says how it goes. */
function useWhole(e: StoredEvent | undefined, fill: Fill | undefined) {
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const load = useCallback(async (): Promise<boolean> => {
    if (!e || !fill) return false;
    setState("loading");
    try {
      await fill(e);
      setState("idle");
      return true;
    } catch {
      setState("failed");
      return false;
    }
  }, [e, fill]);
  return { state, load };
}

/** Lines of a person's message shown before "Show all". */
const PROMPT_LINES = 8;

/** Whether an element's text runs past `lines` lines, clamped or not. */
function overLines(el: HTMLElement, lines: number): boolean {
  const lh = Number.parseFloat(getComputedStyle(el).lineHeight);
  return lh > 0 ? el.scrollHeight > lh * lines + 1 : el.scrollHeight > el.clientHeight + 1;
}

/** The person's prompt: a well in the timeline, a bubble in the chat. A message sent from
 *  here shows the files it carried under its words, as thumbnails and chips. A start's
 *  first message is the session's first bubble in both modes (the started moment is one
 *  surface). A long message shows its first eight lines and "Show all", which opens it in
 *  place; one the receiver cut short (`cut`) is read whole first. Only the words fold: the
 *  pictures it carried and the lines that say where it came from stay in sight. */
function Prompt({
  text,
  seq,
  bubble = false,
  sent,
  files,
  by,
  e,
  cut = false,
  fill,
}: {
  text: string;
  seq?: number;
  bubble?: boolean;
  /** The message on its way, drawn before the session has a record of it. */
  sent?: ControlActivity;
  /** The files a message sent from here carried, when its words are the record's. */
  files?: ControlActivity["files"];
  /** Who submitted the turn, when the harness said it was not the person ("Scheduled"). */
  by?: string;
  /** The record the words came in, and whether they are cut there (`preview.user`). */
  e?: StoredEvent;
  cut?: boolean;
  fill?: Fill;
}) {
  const { path, root, machine, anchorOn } = useTimeline();
  // A message sent through sessionpipe arrives framed ("Message via … (sessionpipe
  // control, …):"); the words show as written, and where they came from as a quiet line.
  // A question another session asked (sessionpipe ask) says who asked under it; an answer
  // a handoff brought back shows raw here (the chat draws it as the agent's turn).
  const { text: words, via, askedBy } = unframe(text);
  const answer = bubble ? undefined : handoffAnswer(text);
  const whole = useWhole(e, fill);
  const canLoad = cut && !!e && !!fill;
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const boxRef = useRef<HTMLQuoteElement>(null);
  const wordsRef = useRef<HTMLSpanElement>(null);
  const wordsId = useId();
  // Measured, never counted: a narrower screen, a larger text size or a turn of the phone
  // decide again by themselves.
  useLayoutEffect(() => {
    const el = wordsRef.current;
    if (!el) return;
    const measure = () => setLong(overLines(el, PROMPT_LINES));
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [words]);
  /** Open it in place, the whole of it read first when it was cut: the bubble's top stays
   *  where it is on screen. Or fold it again from its button (`at`), which stays under the
   *  finger as "Show all" with the eight lines above it: the top of a message opened past
   *  a screen is long gone, and held there the folded bubble would be gone with it. */
  const open = (on: boolean, at?: HTMLElement) => {
    const keep = on ? boxRef.current : (at ?? boxRef.current);
    const letGo = keep ? anchorOn(keep) : undefined;
    if (on && canLoad) void whole.load().then((ok) => (ok ? setAll(true) : letGo?.()));
    else setAll(on);
  };
  const menu = useContextMenu(() => [
    copyItem(cut ? NEW_WORDS.sessionCopyPreview : "Copy message", words),
    copyItem("Copy link to this turn", seqLink(path, seq)),
    canLoad && { sep: true },
    canLoad && { label: "Load full text", run: () => open(true) },
    { sep: true },
    controlItems(root.current).send,
  ]);
  const cls = bubble ? "chat-bubble" : sent?.kind === "start" ? "prompt chat-bubble" : "prompt";
  const folded = !all && (long || cut);
  // How the read goes, only while there is one to make: once the words are whole, by
  // this read or another (the reply's "Show more" reads the same turn), it is over.
  const reading = canLoad ? whole.state : "idle";
  const label =
    reading === "loading"
      ? "Loading…"
      : reading === "failed"
        ? NEW_WORDS.sessionLoadFailed
        : all
          ? "Show less"
          : "Show all";
  const render = (body: string) => (
    <>
      <span id={wordsId} ref={wordsRef} className={`prompt-words${folded ? " is-clamped" : ""}`}>
        <Redacted text={cut ? cutWords(body) : body} />
      </span>
      {(long || (canLoad && !all)) && (
        <button
          type="button"
          className="cut-btn prompt-more"
          aria-expanded={!folded}
          aria-controls={wordsId}
          disabled={reading === "loading"}
          onClick={(ev) => open(!all, ev.currentTarget)}
        >
          {label}
        </button>
      )}
    </>
  );
  return (
    <blockquote className={cls} data-start-message={sent?.kind === "start" ? "" : undefined} ref={boxRef} {...menu}>
      <PromptBody text={words} files={files ?? sent?.files} render={render} />
      {via && <span className="prompt-via">Sent from {via}</span>}
      {askedBy && (
        <span className="prompt-via">Asked by {harnessMark(splitKey(askedBy).harness).label} with sessionpipe ask</span>
      )}
      {answer && (
        <span className="prompt-via">
          answer from {harnessMark(answer.harness).label}, brought back by {machine}
        </span>
      )}
      {by && <span className="prompt-via">{by}</span>}
    </blockquote>
  );
}

/** The reply the machine streamed back with its acks, for a turn that has no reply event
 *  of its own yet, or whose own holds less (a stopped turn's): rendered as the reply will
 *  be, in the same place. `seq`: the turn's own record of its words, when it has one. */
function AckReply({ text, live, seq, chat = false }: { text: string; live: boolean; seq?: number; chat?: boolean }) {
  const { session } = useTimeline();
  const store = useStore();
  const menu = useContextMenu(() => {
    const s = session();
    return [
      copyItem("Copy reply", text),
      s && askItem(s, store, { label: "Ask another agent about this…", reply: text }),
    ];
  });
  if (chat)
    return (
      <div className="chat-card" data-seq={seq} {...menu}>
        <Markdown text={text} />
      </div>
    );
  return (
    <li className={`reply ${live ? "reply--live" : ""}`} data-seq={seq} {...menu}>
      <Markdown text={text} />
    </li>
  );
}

/** The assistant's text as markdown: plain prose, no box. `live` while it is still arriving.
 *  Whole as the receiver keeps it (2 KB, and the newest reply always); one it cut short ends
 *  cleanly with "…" and "Show more", which reads the rest and goes. A running reply it cut
 *  keeps its end, and starts with "…" until its turn's transcript replaces it. */
function Reply({
  e,
  text: given,
  turnSeq,
  fill,
  live = false,
  chat = false,
}: {
  e: StoredEvent;
  /** The words as the turn's reading has them (lib/replies.ts `turnWords`): nothing where
   *  the acks' reply stands for the transcript's. Absent, the event's own. */
  text?: string;
  turnSeq?: number;
  fill: Fill;
  live?: boolean;
  chat?: boolean;
}) {
  const { path, session, anchorOn } = useTimeline();
  const store = useStore();
  // Never Claude Code's stand-in for a reply that never came: nobody said that.
  const text = given ?? said(String(e.data.assistant ?? ""));
  const cut = e.preview?.assistant !== undefined;
  const running = e.type === "turn.progress";
  const whole = useWhole(e, fill);
  const shown = cut && text ? (running ? cutReplyStart(text) : cutReply(text)) : text;
  const menu = useContextMenu(() => {
    const s = session();
    return [
      copyItem(cut ? "Copy reply (preview)" : "Copy reply", text),
      copyItem("Copy link to this turn", seqLink(path, turnSeq ?? e.session.seq)),
      // The Handoff sheet prefilled with this reply, not the last one.
      s &&
        askItem(s, store, { label: "Ask another agent about this…", reply: text, turnSeq: turnSeq ?? e.session.seq }),
      cut && { sep: true },
      cut && { label: "Load full text", run: () => void whole.load() },
    ];
  });
  const more =
    cut && text && !running ? (
      <button
        type="button"
        className="cut-btn reply-more"
        disabled={whole.state === "loading"}
        onClick={(ev) => {
          // The rest opens under it: the reply's top stays where it is on screen.
          const box = ev.currentTarget.parentElement;
          const letGo = box ? anchorOn(box) : undefined;
          void whole.load().then((ok) => ok || letGo?.());
        }}
      >
        {whole.state === "loading"
          ? "Loading…"
          : whole.state === "failed"
            ? NEW_WORDS.sessionLoadFailed
            : NEW_WORDS.sessionShowMore}
      </button>
    ) : null;
  if (chat)
    return (
      <div className="chat-card" data-seq={e.session.seq} {...menu}>
        <Markdown text={shown} />
        {more}
      </div>
    );
  return (
    <li className={`reply ${live ? "reply--live" : ""}`} data-seq={e.session.seq} {...menu}>
      <Markdown text={shown} />
      {more}
    </li>
  );
}

/** The 16 px glyph column every timeline row starts with. When a row happened is its
 *  turn head's (on hover) and its menu's "Copy time", not a column on every row. */
function Lead({ children }: { children?: ReactNode }) {
  return <span className="marker-glyph">{children}</span>;
}

/** The raw event, for the menus: "Copy event" and "Copy time". */
const eventCopy = (e: StoredEvent): MenuList => [
  copyItem("Copy event", JSON.stringify(e, null, 2)),
  copyItem("Copy time", e.time),
];

/** A prompt the agent raised: the orange glyph in the gutter (no stripe), the kind and the
 *  message. While it is the open one, its menu answers it. */
function AttentionMarker({ e }: { e: StoredEvent }) {
  const { open, root, session } = useTimeline();
  const kind = String(e.data.kind);
  const id = typeof e.data.attention_id === "string" ? e.data.attention_id : undefined;
  const isOpen = !!id && open.has(id);
  const message = typeof e.data.message === "string" ? e.data.message : undefined;
  const tool = typeof e.data.tool === "string" ? e.data.tool : undefined;
  // The tool is named beside the message, so a message that starts with it drops it.
  const shown = attentionMessage({ message, tool });
  const menu = useContextMenu(() => {
    const s = session();
    return [
      ...(isOpen && s ? answerItems(root.current, s, id) : []),
      { sep: true },
      copyItem("Copy message", message),
      ...eventCopy(e),
    ];
  });
  return (
    <li className={`marker marker--attn ${isOpen ? "is-open" : ""}`} data-seq={e.session.seq} title={e.type} {...menu}>
      <Lead>
        <StateDot state={isOpen ? "needs_you" : "idle"} size={10} decorative />
      </Lead>
      <span className="marker-body">
        <span className="marker-kind">{cap(ATTENTION_LABEL[kind] ?? kind)}</span>
        {tool && <span className="marker-tool">{toolLabel(tool)}</span>}
        {shown && (
          <span className="marker-msg">
            <Redacted text={shown} />
          </span>
        )}
      </span>
    </li>
  );
}

/** A subagent.started / .ended the timeline could not put in an agent's block (it named
 *  no agent): a quiet marker, as it came. */
function AgentMarker({ e }: { e: StoredEvent }) {
  const menu = useContextMenu(() => eventCopy(e));
  return (
    <li className="marker marker--agent" data-seq={e.session.seq} title={e.type} {...menu}>
      <Lead>
        <span className="marker-tree" aria-hidden="true">
          ↳
        </span>
      </Lead>
      <span className="marker-body">
        <span>
          {cap(String(e.data.agent_type ?? "subagent"))} {e.type === "subagent.started" ? "started" : "ended"}
        </span>
      </span>
    </li>
  );
}

/** A turn that ended with an error: the one end worth its own row (the head carries the
 *  duration of every other end), its words after the red ✕. */
function EndMarker({ e }: { e: StoredEvent }) {
  const err = e.data.error as string | undefined;
  const menu = useContextMenu(() => eventCopy(e));
  return (
    <li className="marker marker--end is-err" data-seq={e.session.seq} title={e.type} {...menu}>
      <Lead>
        <ErrGlyph />
      </Lead>
      <span className="marker-body">
        <span className="marker-msg">
          {err ? `The turn ended with an error: ${err}` : "The turn ended with an error"}
        </span>
      </span>
    </li>
  );
}

/** Any other event, in words ("Session started", "Changed handler.ts"); the raw type is
 *  the row's tooltip, the event itself in "Copy event". */
function EventMarker({ e }: { e: StoredEvent }) {
  const menu = useContextMenu(() => eventCopy(e));
  const w = eventWords(e);
  return (
    <li className={`marker marker--${e.type.split(".")[0]}`} data-seq={e.session.seq} title={e.type} {...menu}>
      <Lead />
      <span className="marker-body">
        <span className="marker-text">{w.text}</span>
        {w.detail && (
          <span className="marker-msg">
            <Redacted text={w.detail} />
          </span>
        )}
      </span>
    </li>
  );
}

type Status = ReturnType<typeof sentRow>;

/** One turn as a chat exchange (Simple mode): the person's prompt as a bubble on the
 *  right (when it was sent shows on hover), then under the harness's mark and name the
 *  turn's tools folded into one quiet line ("Ran 4 tools"), and the reply as plain
 *  prose. The open permission is the docked bar's, so it is not repeated here; an
 *  answered one is a quiet note. While the agent works, one "Running · 12 s" row; a
 *  message on its way, its status row in the same place. */
function ChatTurn({
  turn,
  lens,
  liveTurn,
  fill,
  now,
  harness,
  prompt,
  written,
  notice,
  answer,
  promptChars,
  transcript,
  progress,
  ended,
  sent,
  pending,
  ownReply,
  ackReply,
  stopped: stoppedLine,
  look,
  status,
  failure,
  flip,
  newLine = false,
  swaps,
}: {
  turn: Turn;
  lens: Tier;
  liveTurn: boolean;
  fill: Fill;
  now: number;
  harness: string;
  prompt: string | undefined;
  /** Whether `prompt` is cut, or is the message sent from here (lib/turns.ts promptWords). */
  written: PromptWords;
  /** The agent a `<task-notification>` prompt reports on: a quiet line, not a bubble. */
  notice?: string;
  /** The prompt is an answer a handoff brought back: the asked agent's turn, not a bubble. */
  answer?: HandoffAnswer;
  promptChars: number | undefined;
  transcript: EventItem | undefined;
  progress: EventItem | undefined;
  ended: EventItem | undefined;
  sent?: ControlActivity;
  pending: boolean;
  /** The turn's own words as they are drawn, and the acks' reply where it stands for them. */
  ownReply: string;
  ackReply?: string;
  /** The turn was stopped: the line that says so, in the running row's place. */
  stopped: string | null;
  /** How its calls with no end show (TurnBlock). */
  look?: ToolLook;
  status: Status;
  failure: ReactNode;
  flip: boolean;
  newLine?: boolean;
  swaps?: string[];
}) {
  const { open, working } = useTimeline();
  const tools = turn.items.filter((i): i is ToolItem => i.kind === "tool");
  // One plan a turn: the newest call's. One it sent back is in its tools, under Plan.
  const planCall = [...tools].reverse().find(isPlanCall);
  const agentItems = turn.items.filter((i): i is AgentItem => i.kind === "agent");
  const asks = turn.items.filter((i): i is DelegationItem => i.kind === "delegation");
  // An ask the agent made while it worked sits with its tools; one made after the turn
  // ended (a handoff from here, once the reply was in) sits after the reply.
  const endedMs = ended ? ms(ended.e.time) : Number.NaN;
  const after = (it: DelegationItem) => Number.isFinite(endedMs) && ms((it.started ?? it.ended)?.time) > endedMs;
  const asksDuring = asks.filter((it) => !after(it));
  const asksAfter = asks.filter(after);
  // The harness's idle notice ("waiting for your input") asked for nothing: no note.
  const notes = turn.items.filter(
    (i): i is EventItem =>
      i.kind === "event" &&
      i.e.type === "attention.needed" &&
      i.e.data.kind !== "idle" &&
      !open.has(String(i.e.data.attention_id ?? "")),
  );
  const endErr = ended && String(ended.e.data.reason) === "error" ? ((ended.e.data.error as string) ?? "error") : null;
  const replyItem = transcript ?? progress;
  const replyText = replyItem ? ownReply.trim() : "";
  const busy = liveTurn && !ended && working;
  const startSeq = turn.start?.session.seq;
  // A running turn's one row: the sent message's status, else Running with its timer.
  const row: Status =
    status ?? (busy ? { text: "Running", since: turnBegan(turn), spinning: true, state: "running" } : null);
  const agent =
    tools.length > 0 ||
    agentItems.length > 0 ||
    asks.length > 0 ||
    !!replyText ||
    !!ackReply ||
    !!row ||
    !!stoppedLine ||
    !!failure ||
    notes.length > 0 ||
    !!swaps?.length ||
    !!endErr;
  // Before the first turn there is nothing a chat shows (session markers stay out of it).
  // A turn someone asked for began with a prompt, or with a message its Stop handed over.
  const asked = !!turn.start || turn.continues !== undefined;
  if (!asked && !agent && !pending) return null;
  const at = turnBegan(turn) ?? sent?.at;
  return (
    <li
      className={`turn turn--chat ${liveTurn || (pending && !failure && !stoppedLine) ? "turn--live" : ""}`}
      data-seq={startSeq}
      data-flip={flip ? String(turn.n) : undefined}
    >
      {asked && notice ? (
        <AgentNotice agentId={notice} seq={startSeq} />
      ) : asked && answer ? (
        <AnswerTurn answer={answer} at={at} seq={startSeq} e={(transcript ?? progress)?.e} fill={fill} />
      ) : asked || (pending && sent) ? (
        <div className="chat-you">
          {at && (
            <time className="chat-time num" dateTime={at} title={new Date(at).toLocaleString([], { hourCycle: "h23" })}>
              {clock(at).slice(0, 5)}
            </time>
          )}
          {prompt ? (
            <Prompt
              text={prompt}
              seq={startSeq}
              bubble
              by={submittedLabel(turn.start?.data.submitted_by)}
              files={written.fromSent ? sent?.files : undefined}
              e={(transcript ?? progress)?.e}
              cut={written.cut}
              fill={fill}
            />
          ) : sent?.text ? (
            <Prompt text={sent.text} seq={startSeq} bubble sent={sent} />
          ) : (
            <p className="chat-bubble chat-bubble--hidden" title={PROMPT_KEPT}>
              <PromptKept chars={promptChars} />
            </p>
          )}
        </div>
      ) : null}
      {agent && (
        <div className="chat-ai">
          <span className="chat-meta">
            <HarnessGlyph name={harness} size="sm" />
            {harnessMark(harness).label}
          </span>
          {tools.length > 0 && <ChatTools tools={tools} lens={lens} now={now} fill={fill} look={look} />}
          {planCall && (
            <PlanPanel key={planCall.key} item={planCall} lens={lens} fill={fill} live={liveTurn} as="div" />
          )}
          {agentItems.length > 0 && (
            <ol className="turn-items chat-agents">
              {agentItems.map((it) => (
                <AgentBlock
                  key={it.key}
                  item={it}
                  lens={lens}
                  now={now}
                  fill={fill}
                  stoppedAt={stoppedLine ? endedMs : undefined}
                />
              ))}
            </ol>
          )}
          {asksDuring.map((it) => (
            <AskRow key={it.key} item={it} as="div" />
          ))}
          {notes.map((it) => (
            <p key={it.key} className="chat-note" data-seq={it.e.session.seq}>
              {cap(ATTENTION_LABEL[String(it.e.data.kind)] ?? String(it.e.data.kind))}
              {typeof it.e.data.tool === "string" ? ` · ${toolLabel(it.e.data.tool)}` : ""}
            </p>
          ))}
          {newLine && <NewLine chat />}
          {endErr && (
            <p className="chat-err">
              <ErrGlyph />
              The turn ended with an error: {endErr}
            </p>
          )}
          {replyItem && replyText && (
            <Reply
              e={replyItem.e}
              text={ownReply}
              turnSeq={startSeq}
              fill={fill}
              live={!transcript && !stoppedLine}
              chat
            />
          )}
          {ackReply && <AckReply text={ackReply} live={!!sent && !isFinal(sent)} seq={replyItem?.e.session.seq} chat />}
          {swaps?.map((text) => (
            <p key={text} className="chat-note" data-swap>
              {text}
            </p>
          ))}
          {asksAfter.map((it) => (
            <AskRow key={it.key} item={it} as="div" />
          ))}
          {failure}
          {row && <StatusRow {...row} chat />}
          {stoppedLine && <StatusRow text={stoppedLine} spinning={false} chat state="stopped" />}
        </div>
      )}
    </li>
  );
}

/** Where the person left off: "New" and a hairline across the column, above the first
 *  answer since they last looked (lib/newLine.ts). In the meta tier: it says where, and
 *  asks nothing. */
function NewLine({ chat = false }: { chat?: boolean }) {
  const line = (
    // biome-ignore lint/a11y/useSemanticElements: an <hr> can't hold the word "New"
    <div className="new-line" role="separator" aria-label="New since you looked">
      New
    </div>
  );
  // Among a turn's rows it is an item that holds the separator: a list's own children
  // can't be separators (axe's "list").
  return chat ? line : <li>{line}</li>;
}

/** How a call with no end shows: running while its session works, asking while the
 *  session waits for the person, quiet once nothing has come for a while. None: it is not
 *  running (its turn was stopped, or is over). */
type ToolLook = "run" | "ask" | "quiet";

/** A call's tool, by its own name ("Bash", "AskUserQuestion"). */
const toolOf = (t: ToolItem): string => String((t.started ?? t.ended)?.data.tool ?? "");

/** A plan review's call (ExitPlanMode, Codex's exit_plan_mode). */
const isPlanCall = (t: ToolItem): boolean => isPlanReview({ kind: "permission", tool: toolOf(t) });

/** The plan in a call's input, whole: none where the input holds no plan. */
function planOf(input: unknown): string | undefined {
  let v = input;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  const plan = v && typeof v === "object" ? (v as { plan?: unknown }).plan : undefined;
  return typeof plan === "string" && plan.trim() ? plan : undefined;
}

/** A plan review's plan, on a computer read in the conversation, whole, at the column's
 *  width, right under its call (the dock asks the one question; the phone keeps the plan
 *  on its card, ControlStrip's PlanText). No head: the plan's own heading leads. An open
 *  plan is the strip's read of its call's input (the timeline's events are cut to a
 *  preview); any other, its call read whole. One already answered when the page opened
 *  shows its first eight lines and "Show all"; one answered while the page is open stays
 *  as it was. None where the input has no plan (tier 2, or a lens under 3). */
function PlanPanel({
  item,
  lens,
  fill,
  live,
  as: Tag,
}: {
  item: ToolItem;
  lens: Tier;
  fill: Fill;
  /** Its turn is the session's live one: a call there with no end is the one asking. */
  live: boolean;
  as: "li" | "div";
}) {
  const phone = usePhoneLayout();
  const { plan: asking, planShown, anchorOn } = useTimeline();
  const ev = item.ended?.data.input !== undefined ? item.ended : item.started;
  const input = lens >= 3 ? ev?.data.input : undefined;
  const cut = ev?.preview?.input !== undefined;
  const mine = asking?.item === item.key ? asking : undefined;
  // The open plan's words stay once its prompt goes: answered here, it reads on as it was.
  const [kept, setKept] = useState<string>();
  if (mine?.text && mine.text !== kept) setKept(mine.text);
  const text = mine?.text ?? kept ?? (cut ? undefined : planOf(input));
  // Folded only where it was over when the page opened, once: approving it here moves nothing.
  const [folds] = useState(() => !!item.ended || !live);
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const box = useRef<HTMLElement>(null);
  const whole = useWhole(ev, fill);
  const tried = useRef(false);
  // The open plan is the strip's read; anything else is its call, read once.
  const waits = !!mine && !mine.read;
  const load = whole.load;
  useEffect(() => {
    if (phone || input === undefined || text !== undefined || !cut || waits || tried.current) return;
    tried.current = true;
    void load();
  }, [phone, input, text, cut, waits, load]);
  const folded = folds && !all;
  useLayoutEffect(() => {
    const el = box.current?.querySelector<HTMLElement>(".turn-plan-text");
    if (!el) return;
    if (!folded) {
      el.style.maxHeight = "";
      return;
    }
    const measure = () => setLong(foldPlan(el));
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, folded]);
  const openId = mine && text ? mine.id : undefined;
  useLayoutEffect(() => {
    if (openId && !phone) planShown(openId);
  }, [openId, phone, planShown]);
  const menu = useContextMenu(() => (text ? [copyItem("Copy plan", text)] : null));
  if (phone || input === undefined || (text === undefined && !cut)) return null;
  return (
    <Tag className="turn-plan" ref={box as RefObject<HTMLLIElement & HTMLDivElement>} data-plan-open={openId} {...menu}>
      {text ? (
        <>
          <Markdown text={text} className={folded ? "turn-plan-text is-clamped" : "turn-plan-text"} />
          {folds && long && (
            <button
              type="button"
              className="cut-btn prompt-more"
              aria-expanded={all}
              onClick={(e) => {
                // Opened, its top stays put; folded again, its button stays under the pointer.
                const keep = all ? e.currentTarget : box.current;
                if (keep) anchorOn(keep);
                setAll(!all);
              }}
            >
              {all ? "Show less" : "Show all"}
            </button>
          )}
        </>
      ) : whole.state === "failed" ? (
        <button type="button" className="cut-btn" onClick={() => void load()}>
          {NEW_WORDS.sessionLoadFailed}
        </button>
      ) : (
        <p className="turn-plan-wait">Loading…</p>
      )}
    </Tag>
  );
}

/** The tools line while a call has no end: "Running Bash", "Asking to run Bash" (a
 *  question or a plan as what it is), "Bash · quiet for 12 m". */
function unendedWords(look: ToolLook, tool: string, quietMs: number): string {
  const name = toolLabel(tool || "a tool");
  if (look === "run") return NEW_WORDS.toolsRunning(name);
  if (look === "quiet") return NEW_WORDS.toolsQuiet(name, dur(quietMs));
  const asked = { kind: "permission", tool };
  if (isQuestion(asked)) return NEW_WORDS.toolsAskingQuestion;
  if (isPlanReview(asked)) return NEW_WORDS.toolsAskingPlan;
  return NEW_WORDS.toolsAsking(name);
}

/** The tools of a turn as one quiet disclosure line, the usual rows when opened. While a
 *  call has no end the line names it as the session stands, and its glyph takes the
 *  chevron's place, so the words start where "Ran 3 tools" does. */
function ChatTools({
  tools,
  lens,
  now,
  fill,
  look,
}: {
  tools: ToolItem[];
  lens: Tier;
  now: number;
  fill: Fill;
  /** How a call with no end shows (TurnBlock); none, the run is over. */
  look?: ToolLook;
}) {
  const { asking, lastAt } = useTimeline();
  const ref = useRef<HTMLDetailsElement>(null);
  const errors = tools.filter((t) => t.ended && t.ended.data.ok === false).length;
  // The call the line names: the one an open prompt is about, else the latest with no end.
  const unended = look ? tools.filter((t) => !t.ended) : [];
  const named = unended.find((t) => asking.has(toolOf(t))) ?? unended[unended.length - 1];
  const menu = useContextMenu(() => {
    const d = ref.current;
    if (!d) return null;
    return [
      {
        label: d.open ? "Hide tools" : `Show ${plural(tools.length, "tool")}`,
        run: () => {
          d.open = !d.open;
        },
      },
    ];
  });
  return (
    <details className="chat-tools" ref={ref}>
      <summary className="chat-tools-sum" {...menu}>
        {!named || !look ? (
          <>
            <Chevron />
            <span>Ran {plural(tools.length, "tool")}</span>
          </>
        ) : (
          <>
            {look === "run" ? (
              <span className="spinner spinner--sm" aria-hidden="true" />
            ) : (
              <StateDot state={look === "ask" ? "needs_you" : "stale"} decorative />
            )}
            <span>{unendedWords(look, toolOf(named), now - ms(lastAt))}</span>
          </>
        )}
        {errors > 0 && (
          <span className="chat-tools-err">
            <ErrGlyph />
            {errors} failed
          </span>
        )}
      </summary>
      <ol className="turn-items">
        {tools.map((it) => (
          <ToolRow key={it.key} item={it} lens={lens} now={now} fill={fill} look={look} />
        ))}
      </ol>
    </details>
  );
}

function Chevron({ className }: { className?: string }) {
  return (
    <svg
      className={className ? `chev ${className}` : "chev"}
      viewBox="0 0 12 12"
      width="10"
      height="10"
      aria-hidden="true"
    >
      <path
        d="M4.5 2.5 8 6l-3.5 3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** "Showing a preview · Load full text" after a slim field. */
function Cut({ e, field, fill }: { e: StoredEvent; field: string; fill: Fill }) {
  const [busy, setBusy] = useState(false);
  const full = e.preview?.[field];
  if (full === undefined) return null;
  return (
    <span className="cut">
      A preview of {full.toLocaleString()} characters ·{" "}
      <button
        type="button"
        className="cut-btn"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void fill(e).finally(() => setBusy(false));
        }}
      >
        {busy ? "Loading…" : "Load full text"}
      </button>
    </span>
  );
}

/** The one line a tool's input reads as: its command, path, pattern or address. An input
 *  that arrived as a JSON string (some harnesses send it so) is read as the object. */
function toolSubject(input: unknown): string {
  if (typeof input === "string") {
    const t = input.trim();
    if (!t.startsWith("{")) return input;
    try {
      return toolSubject(JSON.parse(t)) || "";
    } catch {
      // Cut to a preview, it no longer parses: its first known field still reads.
      const m = /"(command|file_path|path|pattern|url|query|description)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t);
      return m ? m[2]!.replace(/\\n.*$/s, "").replace(/\\(.)/g, "$1") : input;
    }
  }
  if (!input || typeof input !== "object") return "";
  const o = input as Record<string, unknown>;
  for (const k of ["command", "file_path", "path", "pattern", "url", "query", "q", "description", "prompt"]) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.split("\n")[0]!;
  }
  return "";
}

/** A tool row's state: how a call with no end shows (none: "cut", cut off with its turn),
 *  else how it ended. */
type ToolStatus = ToolLook | "cut" | "ok" | "err";
/** What a tool row's glyph says to a screen reader. */
const TOOL_SAID: Record<ToolStatus, string> = {
  run: "running",
  ask: NEW_WORDS.toolAsking,
  quiet: NEW_WORDS.toolQuiet,
  cut: "stopped",
  ok: "ok",
  err: "error",
};

function ToolRow({
  item,
  lens,
  now,
  fill,
  look,
  bare = false,
}: {
  item: ToolItem;
  lens: Tier;
  now: number;
  fill: Fill;
  /** How it shows while it has no end (its turn's look, a subagent's own state); none, it
   *  was cut off with its turn and is not running. */
  look?: ToolLook;
  /** No subject after its name: what is drawn under it shows the input (a plan's panel). */
  bare?: boolean;
}) {
  const e = item.ended ?? item.started!;
  const tool = String(e.data.tool);
  const label = toolLabel(tool);
  const status: ToolStatus = item.ended ? (item.ended.data.ok !== false ? "ok" : "err") : (look ?? "cut");
  // Only a running call counts its time: one that asks or went quiet is not at work. Nor
  // does one whose computer is offline: the last heard of it is often its own start, and
  // a time held there ("<0.1 s") would read as a measure.
  const offline = useTimeline().control?.online === false;
  const msv = item.ended
    ? (item.ended.data.ms as number | undefined)
    : status === "run" && !offline
      ? now - ms(item.started?.time)
      : undefined;
  const input = lens >= 3 ? (item.ended?.data.input ?? item.started?.data.input) : undefined;
  const output = lens >= 3 ? item.ended?.data.output : undefined;
  const error = item.ended?.data.error as string | undefined;
  const expandable = input !== undefined || output !== undefined || !!error;
  const subject = bare ? "" : toolSubject(input);
  const details = useRef<HTMLDetailsElement>(null);
  const inputEvent = item.ended?.data.input !== undefined ? item.ended : item.started;
  const cutIn = inputEvent?.preview?.input !== undefined;
  const cutOut = item.ended?.preview?.output !== undefined;
  const menu = useContextMenu(() => {
    const d = details.current;
    return [
      copyItem("Copy tool name", tool),
      { sep: true },
      input !== undefined && copyItem("Copy input", pretty(input)),
      output !== undefined && copyItem("Copy output", pretty(output)),
      error && copyItem("Copy error", error),
      { sep: true },
      d && {
        label: d.open ? "Hide details" : "Show details",
        run: () => {
          d.open = !d.open;
        },
      },
      cutIn && inputEvent && { label: "Load full input", run: () => fill(inputEvent) },
      cutOut && item.ended && { label: "Load full output", run: () => fill(item.ended!) },
    ];
  });
  // One 10 px glyph in the 16 px column, the same box as a subagent's: the spinner, the
  // needs-you disc, the clock, the drawn check, or the red ✕.
  const head = (
    <>
      <span className={`tool-status is-${status}`} role="img" aria-label={TOOL_SAID[status]}>
        {status === "run" ? (
          <span className="spinner spinner--sm" aria-hidden="true" />
        ) : status === "ask" ? (
          <StateDot state="needs_you" size={10} decorative />
        ) : status === "quiet" ? (
          <StateDot state="stale" size={10} decorative />
        ) : status === "ok" ? (
          <StateDot state="done" size={10} decorative />
        ) : status === "err" ? (
          <ErrGlyph />
        ) : null}
      </span>
      <span className="tool-main">
        <span className="tool-name" title={tool === label ? undefined : tool}>
          {label}
        </span>
        {error ? (
          <span className="tool-err ellipsis">{error}</span>
        ) : subject ? (
          <span className="tool-subject mono ellipsis">{subject}</span>
        ) : null}
      </span>
      {/* No time to show, no column: the subject keeps the room up to the chevron. */}
      {msv !== undefined && <span className="tool-dur num">{dur(msv)}</span>}
      {expandable && <Chevron />}
    </>
  );
  if (!expandable)
    return (
      <li className="tool" data-seq={e.session.seq} {...menu}>
        {head}
      </li>
    );
  return (
    <li className="tool tool--x" data-seq={e.session.seq} {...menu}>
      <details ref={details}>
        <summary>{head}</summary>
        <div className="tool-io">
          {input !== undefined && (
            <div>
              <IoHead label="Input" text={pretty(input)} />
              <pre>
                <Redacted text={pretty(input)} />
              </pre>
              <Cut e={inputEvent!} field="input" fill={fill} />
            </div>
          )}
          {output !== undefined && (
            <div>
              <IoHead label="Output" text={pretty(output)} />
              <pre>
                <Redacted text={pretty(output)} />
              </pre>
              <Cut e={item.ended!} field="output" fill={fill} />
            </div>
          )}
          {error && (
            <div>
              <IoHead label="Error" text={error} />
              <pre className="is-err">
                <Redacted text={error} />
              </pre>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

/** The head of a tool's input, output or error: its name, and Copy at the well's edge. */
function IoHead({ label, text }: { label: string; text: string }) {
  return (
    <span className="tool-io-head">
      <span className="tool-io-label">{label}</span>
      <CopyIconButton text={text} label={`Copy ${label.toLowerCase()}`} />
    </span>
  );
}

const pretty = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "preview" in (v as object)) return String((v as { preview: unknown }).preview);
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
};

/** The session's label beside the bar's title: its dot, which opens the Label menu at the
 *  dot. Nothing when it has none (the "⋯" menu sets one). */
function BarLabel({ s }: { s: SessionSummary }) {
  const store = useStore();
  return (
    <span className="bar-label">
      <button
        type="button"
        className="bar-label-btn"
        aria-label="Label"
        onClick={(e) => {
          const items = labelMenu(store, [s.key]);
          if ("items" in items) openMenu(tidyMenu(items.items), e.currentTarget.getBoundingClientRect());
        }}
      >
        <LabelDot session={s.key} />
      </button>
    </span>
  );
}

const tidyMenu = (list: MenuList): MenuItem[] => list.filter((i): i is MenuItem => !!i);

/** An agent the timeline has no reading for (past the summary's AGENTS_MAX, or before it
 *  arrived): what its own events say. */
function runOf(item: AgentItem, agents: readonly AgentRun[]): AgentRun {
  const known = agents.find((a) => a.id === item.id);
  if (known) return known;
  const first = item.started ?? item.launch?.started ?? item.tools[0]?.started ?? item.tools[0]?.ended;
  const ended = item.tools.filter((t) => t.ended);
  return {
    id: item.id,
    type: typeof item.started?.data.agent_type === "string" ? item.started.data.agent_type : undefined,
    state: item.ended ? "done" : "running",
    startedAt: first?.time ?? new Date().toISOString(),
    endedAt: item.ended?.time,
    lastAt: item.ended?.time ?? ended[ended.length - 1]?.ended?.time ?? first?.time ?? new Date().toISOString(),
    tools: ended.length,
    toolErrors: ended.filter((t) => t.ended!.data.ok === false).length,
    attributed: item.tools.length > 0,
    recentTools: [],
  };
}

/** Whether a subagent's calls with no end are over: it ended, or the turn that started it
 *  was stopped (at `stoppedAt`, NaN when not known) and nothing of its own came since. One
 *  heard from after the stop works on in the background. */
const agentOver = (run: AgentRun, stoppedAt?: number): boolean =>
  run.state === "done" || (stoppedAt !== undefined && !(ms(run.lastAt) > stoppedAt));

/** A page of an agent's tools that came before the loaded ones. */
const AGENT_PAGE = 50;

/** One subagent under the turn that spawned it: a disclosure group in the timeline, not a
 *  box. Its head is the launching call's row in a tool row's columns (the agent glyph,
 *  "Type · description", what it does now or how long it ran, the chevron), so its time
 *  lines up with theirs; Open beside lies over the chevron and takes its place on hover.
 *  Open, its own tool rows on the tree guide, earlier ones a page at a time, then its
 *  result when the harness sent one. Open while it runs, folded once done, unless the
 *  person or the URL opened it. */
function AgentBlock({
  item,
  lens,
  now,
  fill,
  stoppedAt,
}: {
  item: AgentItem;
  lens: Tier;
  now: number;
  fill: Fill;
  /** When the turn that started it was stopped (agentOver). */
  stoppedAt?: number;
}) {
  const store = useStore();
  const { agents, focus, session, mode, asking } = useTimeline();
  const run = runOf(item, agents);
  const focused = focus === item.id;
  // Its calls with no end follow the agent, not its parent: running while it runs, quiet
  // when it went quiet, cut off once it is over; one an open prompt is about is asking.
  const lookOf = (t: ToolItem): ToolLook | undefined =>
    agentOver(run, stoppedAt) ? undefined : asking.has(toolOf(t)) ? "ask" : run.state === "running" ? "run" : "quiet";
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? (focused || run.state !== "done");
  const [older, setOlder] = useState<ToolItem[]>([]);
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderDone, setOlderDone] = useState(false);
  const tools = [...older, ...item.tools];
  const missing = run.attributed && !run.session && !olderDone ? run.tools - tools.filter((t) => t.ended).length : 0;
  // A focus that arrives later (another agent tab on the same view) opens it again.
  useEffect(() => {
    if (focused) setChosen(null);
  }, [focused]);
  const s = session();
  const menu = useContextMenu(
    () => {
      const cur = session();
      return cur
        ? agentItems(cur, run, { extra: [{ label: open ? "Hide tools" : "Show tools", run: () => setChosen(!open) }] })
        : null;
    },
    { title: () => agentLabel(run) },
  );
  const loadOlder = async () => {
    const cur = session();
    const first = tools.map((t) => (t.started ?? t.ended)!.session.seq).sort((a, b) => a - b)[0];
    if (!cur || olderBusy) return;
    setOlderBusy(true);
    try {
      const d = await store.transport.session(cur.harness, cur.id, {
        agent: run.id,
        ...(first !== undefined ? { before: first } : { tail: true }),
        limit: AGENT_PAGE,
        slim: true,
        preview: LIST_PREVIEW,
      });
      // The page also carries the call that launched it: that is the block's head, not a row.
      const page = groupTurns(d.events)
        .flatMap((t) => t.items.flatMap((i) => (i.kind === "agent" ? i.tools : i.kind === "tool" ? [i] : [])))
        .filter((t) => !run.callId || (t.started ?? t.ended)?.data.call_id !== run.callId);
      const have = new Set(tools.map((t) => t.key));
      setOlder((prev) => [...page.filter((t) => !have.has(t.key)), ...prev]);
      if (!d.hasOlder || page.length === 0) setOlderDone(true);
    } catch {
      setOlderDone(true);
    } finally {
      setOlderBusy(false);
    }
  };
  const startSeq = (item.launch?.started ?? item.launch?.ended ?? item.started)?.session.seq;
  return (
    <li className={`agent-block ${open ? "is-open" : ""}`} data-agent={item.id} data-seq={startSeq}>
      <div className="agent-head" data-open={focused ? "" : undefined} {...menu}>
        <button
          type="button"
          className="agent-toggle"
          aria-expanded={open}
          onClick={() => setChosen(!open)}
          title={run.attributed || run.session ? undefined : "Codex doesn't report a subagent's tools separately"}
        >
          <span className="marker-glyph">
            <AgentGlyph a={run} size={10} />
          </span>
          <AgentText a={run} />
          <AgentNow a={run} />
          <Chevron className="agent-chev" />
        </button>
        {s && !(mode === "panel" && focused) && (
          <button
            type="button"
            className="icon-btn agent-beside"
            aria-label={`Open ${agentLabel(run)} beside`}
            data-tip="Open beside"
            onClick={() => openAgent(s, run, "beside")}
          >
            <svg
              viewBox="0 0 20 20"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="2.5" y="4" width="15" height="12" rx="1.5" />
              <path d="M11 4v12" />
            </svg>
          </button>
        )}
      </div>
      {open && (tools.length > 0 || missing > 0) && (
        <ol className="agent-items" aria-label={`${agentType(run)} tools`}>
          {missing > 0 && (
            <li className="agent-older">
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => void loadOlder()}
                disabled={olderBusy}
              >
                {olderBusy ? "Loading…" : `Earlier tools · ${missing}`}
              </button>
            </li>
          )}
          {tools.map((t) => (
            <ToolRow key={t.key} item={t} lens={lens} now={now} fill={fill} look={lookOf(t)} />
          ))}
        </ol>
      )}
      {open && run.result && <AgentResult text={run.result} />}
    </li>
  );
}

/** The agent's last word, when the harness sent it: prose, six lines until asked for all. */
function AgentResult({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !all) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [text, all]);
  const menu = useContextMenu(() => [copyItem("Copy result", text)]);
  return (
    <div className="agent-result" {...menu}>
      <span className="agent-result-label">Result</span>
      <div className={`agent-result-text ${all ? "" : "is-clamped"}`} ref={ref}>
        <Markdown text={text} />
      </div>
      {(long || all) && (
        <button type="button" className="cut-btn agent-result-more" onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** Claude Code's `<task-notification>` turn: "Subagent finished: Explore · …" with the
 *  agent glyph; a click goes to the agent's block. */
function AgentNotice({ agentId, seq }: { agentId: string; seq?: number }) {
  const { agents, showAgent } = useTimeline();
  const run = agents.find((a) => a.id === agentId);
  const menu = useContextMenu(() => [{ label: "Show the subagent", run: () => showAgent(agentId) }]);
  return (
    <div className="agent-notice" data-seq={seq} {...menu}>
      <button type="button" className="agent-notice-btn" onClick={() => showAgent(agentId)}>
        <span className="marker-glyph">
          <AgentGlyph a={run ?? { state: "done" }} size={10} />
        </span>
        <span className="agent-notice-text ellipsis">
          Subagent finished: {run ? agentLabel(run) : "a background agent"}
        </span>
      </button>
    </div>
  );
}

// ----- the agents this session asked (sessionpipe ask, a handoff): the lineage rows -----

type HandoffAnswer = NonNullable<ReturnType<typeof handoffAnswer>>;

/** One ask as its row reads it: from the summary's `Delegation` (the store's reading),
 *  from the turn's own events when the summary has none for it (past DELEGATIONS_MAX, or
 *  a reading still on its way), or from the activity of a message this page sent to
 *  another agent (`from`) before any event said what became of it. */
interface Ask {
  askId?: string;
  /** "You asked …": a handoff, or a message sent from here; else the agent asked on its own. */
  you: boolean;
  harness: string;
  to?: SessionKey;
  startedAt: string;
  endedAt?: string;
  ok?: boolean;
  ms?: number;
  reply?: string;
  error?: string;
  relayed?: Delegation["relayed"];
  /** The message, while the row is the activity's alone. */
  activity?: ControlActivity;
}

const askOf = (d: Delegation): Ask => ({
  askId: d.askId,
  you: d.via === "handoff",
  harness: d.harness,
  to: d.to,
  startedAt: d.startedAt,
  endedAt: d.endedAt,
  ok: d.ok,
  reply: d.reply,
  error: d.error,
  relayed: d.relayed,
  ...(d.ms !== undefined ? { ms: d.ms } : {}),
});

const strOf = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The events' own reading of an ask the summary has no Delegation for. */
function askFromItem(item: DelegationItem): Ask {
  const sd = item.started?.data ?? {};
  const ed = item.ended?.data ?? {};
  const to = strOf(ed.to) ?? strOf(sd.to);
  const relayed = ed.relayed;
  return {
    askId: item.askId,
    you: sd.via === "handoff" || relayed !== undefined,
    harness: strOf(sd.harness) ?? (to ? splitKey(to).harness : ""),
    to,
    startedAt: item.started?.time ?? item.ended?.time ?? new Date().toISOString(),
    endedAt: item.ended?.time,
    ok: typeof ed.ok === "boolean" ? ed.ok : undefined,
    ...(typeof ed.ms === "number" ? { ms: ed.ms } : {}),
    reply: strOf(ed.reply),
    error: strOf(ed.error),
    relayed: relayed === "delivered" || relayed === "unsupported" || relayed === "failed" ? relayed : undefined,
  };
}

/** A message this page sent to another agent, before the events: the session it named
 *  (a start's new one, or the one the ack said it went to). */
function askFromActivity(a: ControlActivity): Ask {
  const to = a.ackSession ?? a.session;
  return { you: true, harness: to ? splitKey(to).harness : "", to, startedAt: a.at, activity: a };
}

/** A daemon's refusal of an ask (CONTROL.md §13 codes), when the error starts with its
 *  code ("harness: gemini-cli is not installed here"); the control codes keep their words. */
const ASK_REFUSALS: Record<string, (machine: string) => string> = {
  ask_off: (m) => `asking between agents is off on ${m} (sessionpipe ask on)`,
  harness: (m) => `${m} can't run that agent`,
  depth: () => "an asked agent can't ask a third one",
  loop: () => "it would be asking itself",
};
function askRefusal(error: string, machine: string): string | null {
  const m = /^([a-z_]+)(?::\s|$)/.exec(error);
  if (!m) return null;
  const code = m[1]!;
  const own = ASK_REFUSALS[code];
  if (own) return own(machine);
  return REFUSAL_WORDS[code] ? refusalWords(code) : null;
}

/** A machine's detail ends the sentence it is quoted in; most arrive without a full stop. */
const stopped = (s: string): string => (/[.!?…]$/.test(s) ? s : `${s}.`);
const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
/** An asked session still at it: working, or waiting on you. */
const busy = (s: SessionSummary): boolean => s.state === "working" || s.state === "needs_you";

/** The row's state (UX-SPEC §3.1): one phrase in the meta tier, a live timer while it
 *  runs, red only when it went wrong. `child` is the asked session when the store has it:
 *  while the ask is under way its state is in the board's word ("working", "needs you"),
 *  as the page's list of asked sessions says it. */
function askState(
  a: Ask,
  o: { machine: string; online: boolean; child?: SessionSummary },
): { text: string; since?: string; err?: boolean; glyph: "run" | "ok" | "err" | "none" } {
  const act = a.activity;
  if (act) {
    const harness = a.to ? splitKey(a.to).harness : "";
    if (isFinal(act) && act.outcome !== "delivered")
      return { text: handoffEndWords(act, o.machine), err: true, glyph: "err" };
    if (act.outcome === "delivered" && o.child)
      return busy(o.child)
        ? { text: STATE_LABEL[o.child.state], since: o.child.stateSince, glyph: "run" }
        : { text: STATE_LABEL[o.child.state], glyph: o.child.state === "done" ? "ok" : "none" };
    if (!act.outcome && !o.online)
      return { text: `waiting for ${o.machine}. It asks when the machine is back.`, glyph: "run" };
    const line = sentLine(act, {
      machine: o.machine,
      online: o.online,
      command: harnessCommand(harness, harnessMark(harness).label),
    });
    return { text: line ? lower(line.text).replace(/[.…]?$/, "…") : "sent…", glyph: "run" };
  }
  if (!a.endedAt)
    return o.child && busy(o.child)
      ? { text: STATE_LABEL[o.child.state], since: o.child.stateSince, glyph: "run" }
      : { text: "running", since: a.startedAt, glyph: "run" };
  const took = a.ms !== undefined ? dur(a.ms) : dur(ms(a.endedAt) - ms(a.startedAt));
  if (a.ok === false) {
    const refusal = a.error ? askRefusal(a.error, o.machine) : null;
    if (refusal) return { text: `refused · ${refusal}`, err: true, glyph: "err" };
    return { text: `failed after ${took}${a.error ? ` · ${a.error}` : ""}`, err: true, glyph: "err" };
  }
  if (a.ok === undefined) return { text: "no answer", glyph: "none" };
  const relay =
    a.relayed === "delivered"
      ? " · answer below"
      : a.relayed === "unsupported"
        ? ` · couldn't bring it back: ${o.machine} can't message this session`
        : a.relayed === "failed"
          ? ` · couldn't bring it back: ${stopped(a.error ?? "it didn't arrive")}`
          : "";
  return { text: `answered in ${took}${relay}`, glyph: "ok" };
}

/** One agent this session asked, where the ask happened (UX-SPEC §3.1): one line in the
 *  agent's column, a glyph, "Asked Codex · <its title> · <state>", the whole row a link to
 *  the asked session; the answer folded under it only when it was not relayed here. */
function AskRow({ item, ask: given, as }: { item?: DelegationItem; ask?: Ask; as: "li" | "div" }) {
  const { session, machine, online, control } = useTimeline();
  const s = session();
  const d = item ? s?.delegations?.find((x) => x.askId === item.askId) : undefined;
  const a = given ?? (d ? askOf(d) : askFromItem(item!));
  const child = useSession(a.to ?? "");
  const st = askState(a, { machine, online, child });
  const label = harnessMark(a.harness).label;
  const verb = `${a.you ? "You asked" : "Asked"} ${label}`;
  const title = child ? sessionTitle(child) : "new session";
  const target = a.to ? splitKey(a.to) : null;
  const path = target ? sessionPath(target.harness, target.id) : null;
  const running = st.glyph === "run" && !a.activity;
  const stop = useRef<MenuList>([]);
  const menu = useContextMenu(
    () => [
      path && { label: "Open the asked session", run: () => navigate(path) },
      path && wideLayout() && { label: "Open beside", run: () => openSplit(a.to!) },
      copyItem("Copy the answer", a.reply ?? null),
      target && copyItem("Copy session ID", target.id),
      { sep: true },
      ...stop.current,
    ],
    { title: () => verb, subtitle: () => st.text },
  );
  const glyph =
    st.glyph === "run" ? (
      <span className="spinner spinner--sm" aria-hidden="true" />
    ) : st.glyph === "ok" ? (
      <StateDot state="done" size={10} decorative />
    ) : st.glyph === "err" ? (
      <ErrGlyph />
    ) : null;
  const body = (
    <>
      <span className="marker-glyph">{glyph}</span>
      <span className="ask-text">
        <span className="ask-verb">{verb}</span>
        <span className="ask-title" title={title}>
          {title}
        </span>
        <span className={`ask-state ${st.err ? "is-err" : ""}`}>
          {st.text}
          {st.since && (
            <>
              {" "}
              <Since iso={st.since} />
            </>
          )}
        </span>
      </span>
      <span className="ask-chev" aria-hidden="true">
        ›
      </span>
    </>
  );
  const Tag = as;
  return (
    <Tag
      className="ask"
      data-ask={a.askId ?? a.activity?.id}
      data-seq={item?.started?.session.seq ?? item?.ended?.session.seq}
      {...menu}
    >
      {path ? (
        <Link to={path} className="ask-link" modClick={(o) => openSplit(a.to!, { background: o.background })}>
          {body}
        </Link>
      ) : (
        <span className="ask-link ask-link--none">{body}</span>
      )}
      {a.reply && a.relayed !== "delivered" && <AskFold reply={a.reply} />}
      {running && child && control && <AskStop child={child} control={control} label={label} into={stop} />}
    </Tag>
  );
}

/** The answer, folded like a turn's tools: "Show the answer", the reply as prose. */
function AskFold({ reply }: { reply: string }) {
  const [open, setOpen] = useState(false);
  const menu = useContextMenu(() => [copyItem("Copy the answer", reply)]);
  return (
    <details
      className="chat-tools ask-fold"
      open={open}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="chat-tools-sum" {...menu}>
        <Chevron />
        <span>{open ? "Hide the answer" : "Show the answer"}</span>
      </summary>
      <div className="chat-card">
        <Markdown text={reply} />
      </div>
    </details>
  );
}

/** "Stop Codex…" for a running ask: a `cancel` on the asked session through the one
 *  signed send path, mounted only while the row can offer it. Writes the menu item into
 *  the row's ref, as the board's rows keep their Allow / Deny. */
function AskStop({
  child,
  control,
  label,
  into,
}: {
  child: SessionSummary;
  control: MachineControl;
  label: string;
  into: MutableRefObject<MenuList>;
}) {
  const send = useSessionSend(child, control, child.openAttentions);
  useLayoutEffect(() => {
    into.current = [
      {
        label: `Stop ${label}…`,
        disabled: send.secure ? undefined : signHint(send.rp),
        run: async () => {
          const ok = await confirmAction({
            title: `Stop ${label}?`,
            body: "Its session keeps what it did so far.",
            action: "Stop",
          });
          if (ok) await send.onSend({ kind: "cancel" }).catch(() => {});
        },
      },
    ];
  });
  useEffect(
    () => () => {
      into.current = [];
    },
    [into],
  );
  return null;
}

/** A message that did not go keeps its row this long before it folds to the activity. */
const ASK_FAILED_HOLD_MS = 60_000;

/** The messages this page sent to other agents that no event has caught up with yet (the
 *  handoff sheet's `from`): their rows at the end of the view, oldest first, each gone
 *  once a Delegation names the session it made, or a minute after one failed. */
function AskRows({
  sent,
  delegations,
  chat,
}: {
  sent: ControlActivity[];
  delegations: readonly Delegation[];
  chat: boolean;
}) {
  const failed = sent.some((a) => isFinal(a) && a.outcome !== "delivered");
  const now = useNow(failed ? "coarse" : "off");
  const rows = sent.filter((a) => {
    const to = a.ackSession ?? a.session;
    if (to && delegations.some((d) => d.to === to)) return false;
    if (isFinal(a) && a.outcome !== "delivered") return now - Date.parse(a.ackedAt ?? a.at) < ASK_FAILED_HOLD_MS;
    return true;
  });
  if (rows.length === 0) return null;
  const items = [...rows].reverse().map((a) => <AskRow key={a.id} ask={askFromActivity(a)} as={chat ? "div" : "li"} />);
  return chat ? (
    <li className="turn turn--chat">
      <div className="chat-ai">{items}</div>
    </li>
  ) : (
    <li className="turn">
      <ol className="turn-items">{items}</ol>
    </li>
  );
}

/** The session whose answer a handoff relayed into this one just before `at`: the newest
 *  delegation of that harness that reads `relayed: "delivered"` and ended by then. */
function relayedFrom(ds: readonly Delegation[] | undefined, harness: string, at?: string): SessionKey | undefined {
  const t = ms(at);
  let best: Delegation | undefined;
  for (const d of ds ?? []) {
    if (d.relayed !== "delivered" || !d.to || d.harness !== harness) continue;
    const e = ms(d.endedAt);
    if (Number.isFinite(t) && Number.isFinite(e) && e > t + 60_000) continue;
    if (!best || ms(best.endedAt) < e) best = d;
  }
  return best?.to;
}

/** The answer a handoff brought back (UX-SPEC §3.2): the asked agent's glyph and name with
 *  "answer", the reply as prose, in the agent's column; linked to the asked session when
 *  the reading knows it. The session's own reply to it follows as usual. */
function AnswerTurn({
  answer,
  at,
  seq,
  e,
  fill,
}: {
  answer: HandoffAnswer;
  at?: string;
  seq?: number;
  /** The transcript (or progress) the answer was read from: slim, its `user` may be cut. */
  e?: StoredEvent;
  fill: Fill;
}) {
  const { session, path } = useTimeline();
  const from = relayedFrom(session()?.delegations, answer.harness, at);
  const target = from ? splitKey(from) : null;
  const label = harnessMark(answer.harness).label;
  const menu = useContextMenu(() => [
    copyItem("Copy the answer", answer.reply),
    copyItem("Copy link to this turn", seqLink(path, seq)),
    { sep: true },
    target && { label: "Open the asked session", run: () => navigate(sessionPath(target.harness, target.id)) },
  ]);
  const meta = (
    <>
      <HarnessGlyph name={answer.harness} size="sm" />
      {label}
      <span className="chat-meta-sub"> · answer</span>
    </>
  );
  return (
    <div className="chat-ai chat-answer" data-seq={seq} {...menu}>
      <span className="chat-meta">
        {target ? <Link to={sessionPath(target.harness, target.id)}>{meta}</Link> : meta}
        {at && (
          <time
            className="chat-answer-time num"
            dateTime={at}
            title={new Date(at).toLocaleString([], { hourCycle: "h23" })}
          >
            {clock(at).slice(0, 5)}
          </time>
        )}
      </span>
      <div className="chat-card">
        <Markdown text={answer.reply} />
        {e && <Cut e={e} field="user" fill={fill} />}
      </div>
    </div>
  );
}
