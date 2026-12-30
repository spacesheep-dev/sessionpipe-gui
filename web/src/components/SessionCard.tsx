// SPDX-License-Identifier: Apache-2.0
// One session on the board, as a row of a native list: the status glyph in the lead (the
// one signal for its state), the title and one time on the first line, what it is doing
// on the second (the request for a prompt that needs you, else the latest thing it said,
// its inline Markdown read as text) with the machine and repo trailing: two facts, the
// time and where. Turns and tools are the row's tooltip, or columns when "Show counts" is
// on; a tool that failed last is one small ✕. Subagents nest under it as single-line child
// rows on a tree guide that holds still under the pointer. A right-click (a long-press on
// touch) opens the session's menu; resting on a row warms its transcript (data/prefetch).
// A prompt the row shows whole is answered from it: Allow and Deny lead its menu, and `a`
// and `d` answer the row under the board's cursor, never a session open beside the board.
// What became of the answer is said in the request's place: the receipt while it is out,
// why it did not go, or why nothing can.
// The class names are the e2e contract (`article.card`, `.card-status`, `.card-meta`…),
// so they stay even though nothing here is a card any more.
import type { AgentRun, Attention, SessionFlag, SessionKey, SessionSummary } from "@shared/api";
import { promptWords } from "@shared/attachments";
import { deriveSessionOutcome } from "@shared/sessionIcons";
import {
  Fragment,
  type MutableRefObject,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { answerState, useSessionSend } from "../control/useSend";
import { useAppState, useStore, useUnread } from "../data/hooks";
import { prefetchProps } from "../data/prefetch";
import { agentFound, agentsChoice, agentsRunningFact, agentsShown, agentTabKey, setAgentsChoice } from "../lib/agents";
import { useAnswerClock } from "../lib/answerWindow";
import { useAskedInput } from "../lib/askedInput";
import { askedComputer } from "../lib/delegated";
import { usePhoneLayout, useTouchKeys } from "../lib/device";
import {
  ATTENTION_LABEL,
  askedQuestion,
  askFitsRow,
  attentionMessage,
  codeSpans,
  customSessionTitle,
  harnessMark,
  isCodeSpan,
  isPlanReview,
  isQuestion,
  oneLine,
  plainEmphasis,
  plainLead,
  plainTitle,
  repoShort,
  rowTime,
  STATE_LABEL,
  sessionTitle,
  toolLabel,
} from "../lib/format";
import { useGiveWay } from "../lib/giveWay";
import { hide, isHidden, unhide, useHidden } from "../lib/hidden";
import { inPanel, panelAnswers } from "../lib/keys";
import { labelItems } from "../lib/labels";
import { sessionItems, sessionMenuSubtitle, sessionMenuTitle } from "../lib/menus";
import { reducedMotion, tokenMs, useFlip, useHeldOrder, useListHold } from "../lib/motion";
import { Link, sessionPath } from "../lib/router";
import { backgroundFact, quietRun, submittedLabel } from "../lib/runs";
import { useSessionIcon } from "../lib/sessionIcons";
import { LENSES, type Lens, setTierLens, useAppSettings } from "../lib/settings";
import { useShortcut } from "../lib/shortcuts";
import { type OpenHow, openSession, openSplit } from "../lib/split";
import { durCoarse, ms } from "../lib/time";
import { TRIGGER_LEAD, triggerWords } from "../lib/triggered";
import { AgentRow, useAgentsOpen } from "./AgentRow";
import { HarnessGlyph, MidCut, Redacted, Since, StateDot } from "./bits";
import { type MenuItem, type MenuList, openMenu, useContextMenu } from "./ContextMenu";
import { LabelDot } from "./LabelDot";
import { NotifyOff } from "./NotifyOff";
import { OutcomeDot, SessionSubjectIcon } from "./SessionIcon";
import "../styles/lineage.css";

/** The row's trailing fact while the session waits on an agent it asked (sessionpipe ask,
 *  a handoff): "asking Codex", or "asking 2 agents". Null when it asked none. */
export function askingFact(s: Pick<SessionSummary, "delegations" | "counts">): string | null {
  const n = s.counts.delegationsRunning ?? 0;
  if (n <= 0) return null;
  if (n > 1) return `asking ${n} agents`;
  const open = (s.delegations ?? []).find((d) => !d.endedAt);
  return open ? `asking ${harnessMark(open.harness).label}` : "asking another agent";
}

interface SessionCardProps {
  s: SessionSummary;
  children?: SessionSummary[];
  familyActivity?: "needs_you" | "working";
  cursor?: number;
  /** The app-wide tier lens (null = everything): no snippet below 2, no tools or counts below 1. */
  lens?: Lens;
  /** Simple mode: no counts. */
  simple?: boolean;
  /** The session is the panel's active tab: the row stays selected. */
  open?: boolean;
  /** The panel's active tab, when it is one of this session's agents (that row is open). */
  openTab?: string | null;
  /** The search that found one of its agents: they show, whatever the disclosure says, and
   *  the finished ones listed are the ones it found. */
  agentsMatch?: string;
  /** The board's filters, for the menu's "Show only …" (stable setters). */
  onlyMachine?: (m: string) => void;
  onlyHarness?: (h: string) => void;
  /** Gone from the data while the list held still (lib/motion.ts useHeldOrder): drawn
   *  quiet and inert until the hold lets go. */
  gone?: boolean;
  /** The stream went down at this instant: the row keeps its place, its time stops. */
  frozenAt?: number | null;
  /** Advanced → "Show counts": turns, tools and errors as columns before the time. */
  counts?: boolean;
  /** Its number for ⌘1–9 (1-based; the hint shows while ⌘ is held in the installed app). */
  jump?: number;
  /** A session started from here with no title of its own yet is called by its first
   *  message (control/Starting.tsx useStartTitles), not by its folder. */
  startTitle?: string;
  /** The board is holding still (the pointer is on it): the tree under this row holds too,
   *  so a subagent that starts or ends never pushes the rows below. */
  held?: boolean;
  /** A row of the board's Hidden group: its trailing swipe unhides it. */
  hidden?: boolean;
}

/** What the tier lens takes off a row, for the page's "N hidden" line. */
export const cardHides = (s: SessionSummary, lens: Lens): number => {
  if (lens === null) return 0;
  let n = 0;
  if (lens < 2 && (s.progress?.assistant || s.lastAssistant || s.progress?.user || s.lastUser)) n++;
  if (lens < 1 && (s.currentTool || s.counts.tools > 0 || s.openAttentions.some((a) => a.message || a.tool))) n++;
  return n;
};

/** The same summary object, the same children and the same cursor: nothing to redraw.
 *  Every event rebuilds the sessions map, but only the session it belongs to gets a
 *  new summary, so the other rows keep their last render. */
const sameCard = (a: SessionCardProps, b: SessionCardProps): boolean =>
  a.s === b.s &&
  a.familyActivity === b.familyActivity &&
  a.cursor === b.cursor &&
  a.lens === b.lens &&
  a.simple === b.simple &&
  a.open === b.open &&
  a.openTab === b.openTab &&
  a.agentsMatch === b.agentsMatch &&
  a.onlyMachine === b.onlyMachine &&
  a.onlyHarness === b.onlyHarness &&
  a.gone === b.gone &&
  a.frozenAt === b.frozenAt &&
  a.counts === b.counts &&
  a.jump === b.jump &&
  a.held === b.held &&
  a.hidden === b.hidden &&
  a.startTitle === b.startTitle &&
  (a.children?.length ?? 0) === (b.children?.length ?? 0) &&
  (a.children ?? []).every((c, i) => c === b.children?.[i]);

/** "Show only <machine>" and "Show only <harness>", for a row's menu. */
const onlyItems = (s: SessionSummary, p: Pick<SessionCardProps, "onlyMachine" | "onlyHarness">): MenuList => [
  s.machine && p.onlyMachine && { label: `Show only ${s.machine}`, run: () => p.onlyMachine!(s.machine!) },
  p.onlyHarness && { label: `Show only ${harnessMark(s.harness).label}`, run: () => p.onlyHarness!(s.harness) },
];

export const SessionCard = memo(function SessionCard({
  s,
  children,
  familyActivity,
  cursor,
  lens = null,
  simple = false,
  open = false,
  openTab = null,
  agentsMatch,
  onlyMachine,
  onlyHarness,
  gone = false,
  frozenAt = null,
  counts = false,
  jump,
  held = false,
  hidden = false,
  startTitle,
}: SessionCardProps) {
  const store = useStore();
  const { contextualIcons } = useAppSettings();
  const override = useSyncExternalStore(store.subscribe, () => store.get().arrangement.icons?.[s.key]);
  const icon = useSessionIcon(s, { enabled: contextualIcons, lens, override });
  const title = !customSessionTitle(s.key) && !s.title?.trim() && startTitle ? startTitle : sessionTitle(s);
  const agents = s.agents ?? [];
  // A child session that is one of its agents shows once, as that agent's row.
  const twins = new Set(agents.map((a) => a.session).filter(Boolean));
  const kids = children?.filter((c) => !twins.has(c.key));
  // The sessions under it that need you, by the Board's rule (pages/Board.tsx sectionFor):
  // each is why this row is in Needs you, so its row says so, and an agent's shows even in
  // a folded tree.
  const hiddenNow = useHidden();
  const needing = new Set(
    children
      ?.filter((c) => c.state === "needs_you" && !isHidden(hiddenNow, c.key, c.stateSince, true))
      .map((c) => c.key),
  );
  const chosen = useAgentsOpen(s);
  // A tree that opens by itself (an agent started) waits while the board holds still; one
  // the person opens or folds does it at once.
  const auto = useRef(chosen);
  if (!held || agentsChoice(s.key) !== undefined) auto.current = chosen;
  const showAgents = agents.length > 0 && (auto.current || !!agentsMatch);
  const [allDone, setAllDone] = useState(false);
  const toggleAgents = (to = !showAgents) => {
    if (agents.length > 0 && to !== showAgents) setAgentsChoice(s.key, to);
  };
  // The subagents running now, and the agents it asked (one fact when both: "2 subagents
  // running · asking Codex").
  const fact = [agentsRunningFact(s), askingFact(s)].filter(Boolean).join(" · ") || null;
  // sessionpipe 0.10: paused on its own background work, a turn nobody typed, a run
  // nobody attended. One trailing fact at most, after the subagents'.
  const quiet = quietRun(s);
  const other =
    !fact &&
    (backgroundFact(s) ||
      (s.state === "working" && submittedLabel(s.currentTurn?.submittedBy)) ||
      (quiet && "unattended"));
  const attention = s.openAttentions[0];
  const unread = useUnread(s);
  const activity = s.state === "needs_you" ? s.state : (familyActivity ?? s.state);
  const showText = lens === null || lens >= 2;
  const showTools = lens === null || lens >= 1;
  // The prompt as the preview, unless the title already is it (askRest): then only what
  // follows its first line, never the same sentence twice. Its words only: no block of
  // pictures, and no path or link of one.
  const rest = askRest(promptWords(s.progress?.user || s.lastUser || "").trim(), title);
  const liveText = showText
    ? s.progress?.assistant?.trim() || s.lastAssistant?.trim() || (rest ? `“${rest}”` : "")
    : "";
  const isLiveText = !!s.progress?.assistant?.trim();
  // A stale row names its tool too, with no age: the time already says how long it is quiet.
  const tool = showTools && s.currentTool && (s.state === "working" || s.state === "stale") ? s.currentTool : undefined;
  // A working row's tool shows its age once the store calls it slow ("Bash · 12 m"), when
  // that is not the row's own time (toolAge, below).
  const slow = !!tool && s.state === "working" && !!s.flags?.some((f) => f.kind === "slow_tool");
  const attnTool = attention?.tool && showTools ? attention.tool : undefined;
  const ref = useRef<HTMLElement>(null);
  // A click opens the way Settings says, ⇧-click the other way, ⌘-click a background tab
  // (lib/split.ts openSession).
  const openAs = (how: OpenHow) => openSession(s.key, how, { from: ref.current?.getBoundingClientRect() });
  const modClick = (o: { background: boolean }) => openAs(o.background ? "background" : "other");
  // Allow / Deny in the menu, through the same signed send as the inbox, while a
  // permission is open (CardAnswer keeps them current) and the row's one line shows it
  // whole, which on a phone a command often is not. The line is read as the menu opens, so
  // nothing on the row moves for it; while the row says what became of an answer in the
  // request's place, the request is as whole as it last showed.
  const answer = useRef<AnswerItem[]>([]);
  const rowRef = useRef<HTMLDivElement>(null);
  const wasCut = useRef(true);
  const cut = useCallback(() => {
    const line = rowRef.current?.querySelector<HTMLElement>(".card-attn");
    if (!line) return true;
    if (!line.hasAttribute("data-said")) wasCut.current = line.scrollWidth > line.clientWidth;
    return wasCut.current;
  }, []);
  // What the row says of its prompt's answer (CardAnswer), read off the request first.
  const [said, setSaid] = useState<Said | null>(null);
  const say = useCallback(
    (next: Said | null) => {
      cut();
      setSaid(next);
    },
    [cut],
  );
  // `a` or `d` pressed where nothing can go: the row says why, of that prompt, until the
  // cursor leaves it.
  const [asked, setAsked] = useState<string | null>(null);
  const onRow = cursor !== undefined;
  useEffect(() => {
    if (!onRow) setAsked(null);
  }, [onRow]);
  // `a` and `d` on the row under the cursor (lib/shortcuts.ts tries board.* before
  // session.*): they answer the prompt the row shows whole. A row that cannot (a cut
  // command, a plan) passes them to the panel where it is open beside and the panel's key
  // would answer this same prompt, shown whole there; otherwise (a question, an answer
  // already out, another prompt of the session first in the panel) they are taken and
  // dropped, so they never answer anything but the prompt under the cursor.
  const answerKey = (allow: boolean) => () => {
    if (inPanel()) return false;
    const [yes, no] = gone || cut() ? [] : answer.current;
    if (yes && no && !yes.disabled && !no.disabled) return void (allow ? yes : no).run();
    if (open && attention && !said?.receipt && panelAnswers(attention.attentionId, allow)) return false;
    if (said?.off && attention) setAsked(attention.attentionId);
  };
  useShortcut("board.allow", answerKey(true), { enabled: onRow, priority: 2 });
  useShortcut("board.deny", answerKey(false), { enabled: onRow, priority: 2 });
  // One line at most, in the order it matters: the answer that is out, why the last one did
  // not go, why none can.
  const line: { kind: "receipt" | "error" | "off"; text: string } | null = !attention
    ? null
    : said?.receipt
      ? { kind: "receipt", text: said.receipt }
      : said?.error
        ? { kind: "error", text: said.error }
        : said?.off && asked === attention.attentionId
          ? { kind: "off", text: asLine(said.off, s.machine) }
          : null;
  const out = said?.receipt ? (said.held ? "held" : "going") : null;
  const menu = useContextMenu(
    () =>
      sessionItems(s, {
        store,
        surface: "list",
        answer: cut() ? [] : answer.current,
        children,
        extra: onlyItems(s, { onlyMachine, onlyHarness }),
      }),
    { title: () => sessionMenuTitle(s), subtitle: () => sessionMenuSubtitle(s) },
  );
  const repo = repoShort(s.repo);
  const trigger = triggerWords(s);
  const metaRef = useRef<HTMLSpanElement>(null);
  useGiveWay(metaRef, !!trigger, ".card-link");
  const { iso: time, tip: timeTip } = rowTime(s);
  // Its own age only when the tool began a minute or more after the row's time: otherwise
  // the number at the row's end already says it ("Edit · 4 m … 4 m").
  const toolAge = !!tool && slow && Date.parse(tool.since) - Date.parse(time) >= 60_000;
  const failed = showTools && lastFailed(s);
  const outcome =
    contextualIcons && !unread && (activity === "done" || activity === "idle") ? deriveSessionOutcome(s, lens) : null;
  const errorShown = outcome !== "merged" && (failed || (counts && !simple && showTools && s.counts.toolErrors > 0));
  // The counts the row no longer prints are its tooltip: "2 turns · 5 tools · 1 error".
  const tip = [title, countsLine(s, showTools)].filter(Boolean).join("\n");
  const warm = prefetchProps(store, s);
  // A phone's swipes (iOS Mail): trailing hides it (with Undo), or unhides a hidden one;
  // leading labels it.
  useSwipe(rowRef, {
    lead: () => openMenu(labelItems(store, [s.key]), rowRef.current!, { source: "touch", title: "Label" }),
    trail: () => (hidden ? unhide(s.key) : hide(s.key, s.stateSince, { title, session: s.key })),
  });
  return (
    <article
      ref={ref}
      className={`card card--${s.state}${quiet ? " card--quiet" : ""}`}
      data-flip={s.key}
      data-gone={gone ? "" : undefined}
      data-cursor={cursor !== undefined ? String(cursor) : undefined}
      aria-current={cursor !== undefined ? "true" : undefined}
      data-open={open ? "" : undefined}
      {...menu}
    >
      {attention?.kind === "permission" && <CardAnswer s={s} into={answer} shown={showTools} say={say} />}
      <div className="card-row" ref={rowRef} {...warm}>
        <SwipePanes lead="Label" trail={hidden ? "Unhide" : "Hide"} />
        {agents.length > 0 && (
          <button
            type="button"
            className="card-disclose"
            aria-expanded={showAgents}
            aria-label={showAgents ? "Hide subagents" : "Show subagents"}
            tabIndex={-1}
            onClick={(e) => {
              e.preventDefault();
              toggleAgents();
            }}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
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
        )}
        <Link
          to={sessionPath(s.harness, s.id)}
          className="card-link"
          title={tip}
          modClick={modClick}
          plainClick={() => openAs("primary")}
          data-nav-item=""
          onKeyDown={
            agents.length > 0
              ? (e) => {
                  // → opens the agents, ← folds them (Finder's list keys).
                  if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
                  if (e.key === "ArrowRight" && !showAgents) toggleAgents(true);
                  else if (e.key === "ArrowLeft" && showAgents) toggleAgents(false);
                  else return;
                  e.preventDefault();
                }
              : undefined
          }
          aria-expanded={agents.length > 0 ? showAgents : undefined}
        >
          {contextualIcons && <SessionSubjectIcon icon={icon} harness={s.harness} />}
          <span className="card-head">
            <h3
              className={`card-title ellipsis${unread && (activity === "idle" || activity === "done") ? " card-title--unread" : ""}`}
            >
              {title}
            </h3>
            {unread && (activity === "idle" || activity === "done") && (
              <span className="dot--unread card-unread-tab" aria-hidden="true" />
            )}
            <LabelDot session={s.key} />
          </span>
          {/* The state, the request and the time: one element for e2e, laid out across the
              row's two lines (the glyph in the lead, the time at line 1's end). */}
          <span className="card-status">
            <span className="card-state" data-jump={jump}>
              {/* An answer spins while sending and shows pause bars while held offline. */}
              {out === "held" && familyActivity !== "needs_you" ? (
                <span className="dot dot--held" style={{ width: 10, height: 10 }} aria-hidden="true" />
              ) : (
                <StateDot state={out && familyActivity !== "needs_you" ? "working" : activity} decorative />
              )}
              <span className="sr-only">{STATE_LABEL[activity]}</span>
              {unread && <span className="sr-only">Unread</span>}
            </span>
            {attention && (
              <span className={`card-kind ${attnTool ? "sr-only" : ""}`}>
                {attnTool ? " · " : ""}
                {ATTENTION_LABEL[isQuestion(attention) ? "question" : attention.kind] ?? attention.kind}
              </span>
            )}
            {attnTool && <code className="card-tool">{toolLabel(attnTool)}</code>}
            {!attention && tool && (
              <code className="card-tool">
                {toolLabel(tool.tool)}
                {toolAge && (
                  <>
                    {" · "}
                    {frozenAt ? <Frozen iso={tool.since} at={frozenAt} /> : <Since iso={tool.since} title={false} />}
                  </>
                )}
              </code>
            )}
            {/* One tooltip, on the whole cell: what the number measures. */}
            <span className="card-time meta-col" title={timeTip}>
              <NotifyOff s={s} />
              {outcome && !(outcome === "failed" && errorShown) && <OutcomeDot outcome={outcome} size={10} />}
              {errorShown && !(counts && !simple) && <ErrorMark s={s} />}
              {frozenAt ? <Frozen iso={time} at={frozenAt} /> : <Since iso={time} coarse title={false} />}
            </span>
          </span>

          <span className="card-line">
            {line ? (
              // A status: the key that answered moves no focus, so this is what is read out.
              <span className="card-attn" data-said={line.kind} role="status">
                {line.text}
              </span>
            ) : attnTool && attention && isQuestion(attention) ? (
              <AskedLine s={s} a={attention} className="card-attn" />
            ) : attention ? (
              <span className={`card-attn ${literalAsk(attnTool) ? "mono" : ""}`}>
                {attention.message && showTools ? (
                  attnTool ? (
                    <Redacted text={oneLine(attentionMessage(attention) ?? "", 240)} />
                  ) : (
                    <Inline text={oneLine(attention.message, 240)} />
                  )
                ) : (
                  "waiting for you"
                )}
              </span>
            ) : liveText ? (
              <span className="card-text">
                <Inline text={oneLine(isLiveText ? newest(liveText) : liveText, 300)} />
              </span>
            ) : null}
            {/* The tree under the row says it once it is open: then the words are for a
                screen reader only, and the preview keeps the line. */}
            {fact && <span className={`card-agents num${showAgents ? " sr-only" : ""}`}>{fact}</span>}
            {other && <span className="card-agents card-run">{other}</span>}
            <Flags flags={s.flags} tool={tool?.tool ?? attnTool} />
          </span>

          <span className="card-meta" ref={metaRef}>
            {contextualIcons && icon.kind === "harness" ? (
              <span className="sr-only">{harnessMark(s.harness).label}</span>
            ) : (
              <HarnessGlyph name={s.harness} size="sm" />
            )}
            {trigger ? (
              // A rule ran it (session.triggered_by): its name after where it runs. Nothing is
              // cut while the line holds it all; where it does not, the repo gives way first
              // (and leaves the line whole below a few characters, read still by a screen
              // reader: lib/giveWay.ts), then the rule's name, cut in its middle; the computer
              // stays whole up to 16em. The dot before the name is drawn with it, so a cut's
              // room is left before the dot, not between the dot and "trigger". Lineage,
              // never authority.
              <>
                {s.machine && <span className="card-where card-machine ellipsis">{s.machine}</span>}
                {repo && (
                  <span className="card-repo ellipsis" data-give-way="">
                    {s.machine ? "· " : ""}
                    {repo}
                  </span>
                )}
                {/* The branch stays for search and a screen reader, after the repo it is of. */}
                {s.branch && <span className="sr-only"> @ {s.branch}</span>}
                {!s.machine && repo && (
                  <span className="card-sep" aria-hidden="true">
                    ·
                  </span>
                )}
                <MidCut className="card-trigger" sep={s.machine ? "· " : ""} lead={TRIGGER_LEAD} text={trigger.name} />
              </>
            ) : (
              <span className="card-where ellipsis">
                {s.machine}
                {s.machine && repo ? " · " : ""}
                {repo}
                {/* The branch stays for search and the tooltip; the row shows the repo. */}
                {s.branch && <span className="sr-only"> @ {s.branch}</span>}
              </span>
            )}
          </span>

          {!simple && counts && (
            <span className="card-foot num">
              {/* A zero says nothing: its column stays, empty, so the columns still align. */}
              {s.counts.turns > 0 ? <span>{plural(s.counts.turns, "turn")}</span> : <span aria-hidden="true" />}
              {showTools &&
                (s.counts.tools > 0 ? <span>{plural(s.counts.tools, "tool")}</span> : <span aria-hidden="true" />)}
              {/* An error is the glyph, never red words; its column keeps its width. */}
              {showTools && (errorShown ? <ErrorMark s={s} /> : <span aria-hidden="true" />)}
            </span>
          )}
        </Link>
        <BesideButton onClick={() => openSplit(s.key, { from: ref.current?.getBoundingClientRect() })} />
      </div>
      {(showAgents || (kids && kids.length > 0) || agents.some((a) => waitsIn(a, needing))) && (
        <KidList
          s={s}
          agents={showAgents}
          needing={needing}
          match={agentsMatch}
          kids={kids ?? []}
          openTab={openTab}
          all={allDone}
          onAll={() => setAllDone(true)}
          onlyMachine={onlyMachine}
          onlyHarness={onlyHarness}
          held={held}
        />
      )}
    </article>
  );
}, sameCard);

/** How many finished agents show under a parent before "Show n more". A phone shows none
 *  while any agent is unfinished (they fold into "Show n finished"), unless a search found
 *  the tree. */
const DONE_SHOWN = 3;

/** Whether an agent is a child session that needs you (`needing`). */
const waitsIn = (a: AgentRun, needing: ReadonlySet<SessionKey>) => !!a.session && needing.has(a.session);

type KidItem = { kind: "agent"; a: AgentRun } | { kind: "kid"; c: SessionSummary };
const kidKey = (k: KidItem) => (k.kind === "agent" ? `a:${k.a.id}` : `c:${k.c.key}`);
const kidGroup = (k: KidItem) => (k.kind === "agent" ? (k.a.state === "done" ? "done" : "open") : "kid");

/** A parent's tree: its agents (the open ones, then the newest finished, then "Show n
 *  more"; on a phone, while any is open, the open ones and "Show n finished"; the finished
 *  ones a search found, when one did; folded, only the ones whose session `needing` holds)
 *  and its child sessions. It holds still under the
 *  pointer like the board does: an agent that finishes stays where it is until the
 *  pointer leaves, then slides down to the finished ones. */
function KidList({
  s,
  agents,
  needing,
  match,
  kids,
  openTab,
  all,
  onAll,
  held = false,
  ...only
}: {
  s: SessionSummary;
  agents: boolean;
  /** The sessions under it that need you: marked, and an agent's shown while folded. */
  needing: ReadonlySet<SessionKey>;
  match?: string;
  kids: SessionSummary[];
  openTab: string | null;
  all: boolean;
  onAll: () => void;
  held?: boolean;
} & Pick<SessionCardProps, "onlyMachine" | "onlyHarness">) {
  const ref = useRef<HTMLUListElement>(null);
  const hold = useListHold(ref) || held;
  const phone = usePhoneLayout();
  const list = s.agents ?? [];
  const unfinished = list.some((a) => a.state !== "done");
  const done = all ? Number.POSITIVE_INFINITY : phone && unfinished && !match ? 0 : DONE_SHOWN;
  const keep = match && !all ? (a: AgentRun) => agentFound(a, match) : undefined;
  const { shown, more } = agents
    ? agentsShown(list, done, keep)
    : { shown: list.filter((a) => waitsIn(a, needing)), more: 0 };
  // "Show 2 more" under finished rows, "Show 19 finished" where none is listed.
  const what = shown.some((a) => a.state === "done") ? "more" : "finished";
  const items: KidItem[] = [
    ...shown.map((a): KidItem => ({ kind: "agent", a })),
    ...kids.map((c): KidItem => ({ kind: "kid", c })),
  ];
  const heldAll = useHeldOrder(items, kidKey, hold, kidGroup);
  // While held, a new agent waits with the rest of the news.
  const known = useRef<Set<string>>(new Set());
  // Held, new rows wait; but a list that has shown nothing yet (a first snapshot, a tree
  // just opened, the very first session) shows what it has at once.
  if (!hold || known.current.size === 0) known.current = new Set(heldAll.map((h) => h.key));
  const rows = hold ? heldAll.filter((h) => known.current.has(h.key)) : heldAll;
  useFlip(ref);
  return (
    <ul className="card-kids" ref={ref} aria-label={agents ? "Subagents" : undefined}>
      {rows.map((h) =>
        h.item.kind === "agent" ? (
          <AgentRow
            key={h.key}
            s={s}
            a={h.item.a}
            needs={waitsIn(h.item.a, needing)}
            open={openTab === (h.item.a.session ?? agentTabKey(s.key as SessionKey, h.item.a.id))}
            flip={h.key}
            gone={h.gone}
          />
        ) : (
          <KidRow key={h.key} c={h.item.c} needs={needing.has(h.item.c.key)} flip={h.key} gone={h.gone} {...only} />
        ),
      )}
      {more > 0 && (
        <li className="kid-more">
          <button type="button" className="kid-more-btn" onClick={onAll}>
            Show {more} {what}
          </button>
        </li>
      )}
    </ul>
  );
}

/** A subagent, or a session this one asked (`delegatedBy`): one line under its parent,
 *  on the tree guide, with the session menu, and the computer it runs on (two lines where
 *  the row is narrow). One that needs you says so in the needs-you colour: it is why its
 *  parent's row is in Needs you (pages/Board.tsx). */
function KidRow({
  c,
  needs,
  flip,
  gone = false,
  ...only
}: { c: SessionSummary; needs: boolean; flip?: string; gone?: boolean } & Pick<
  SessionCardProps,
  "onlyMachine" | "onlyHarness"
>) {
  const store = useStore();
  const menu = useContextMenu(() => sessionItems(c, { store, surface: "list", extra: onlyItems(c, only) }), {
    title: () => sessionMenuTitle(c),
    subtitle: () => sessionMenuSubtitle(c),
  });
  return (
    <li {...menu} {...prefetchProps(store, c)} data-flip={flip} data-gone={gone ? "" : undefined}>
      <Link
        to={sessionPath(c.harness, c.id)}
        className="kid"
        data-needs={needs ? "" : undefined}
        title={sessionTitle(c)}
        plainClick={() => openSession(c.key, "primary")}
        modClick={(o) => openSession(c.key, o.background ? "background" : "other")}
      >
        <StateDot state={c.state} decorative />
        {/* An asked session is another harness's: its glyph says which (a subagent shares
            its parent's and keeps the row bare). */}
        {c.delegatedBy && (
          <span className="kid-glyph">
            <HarnessGlyph name={c.harness} size="sm" />
          </span>
        )}
        {/* The computer it runs on, also when it is its parent's: in the meta at the row's
            end, under the title where the row is narrow (styles/board.css). */}
        <span className="kid-text">
          <span className="kid-title ellipsis">{sessionTitle(c)}</span>
          <MidCut className="kid-where" text={askedComputer(c)} />
        </span>
        <span className="kid-sep" aria-hidden="true">
          ·
        </span>
        <NotifyOff s={c} under />
        {c.currentTool && c.state === "working" ? (
          <code className="kid-tool">{toolLabel(c.currentTool.tool)}</code>
        ) : (
          <span className="kid-state">{STATE_LABEL[c.state]}</span>
        )}
      </Link>
    </li>
  );
}

/** What a row says of its prompt's answer, in the request's place: the receipt while an
 *  answer is out ("Allowed · waiting for studio-mac"), to a computer that is offline
 *  (`held`) or not; why the last one did not go ("Not sent: …"); and why Allow and Deny are
 *  off, which the row says once `a` or `d` is pressed on it. */
interface Said {
  receipt?: string;
  held?: boolean;
  error?: string;
  off?: string;
}

/** A reason as a line of its own, after the tool's name: its first letter a capital ("Pair
 *  build-box to send messages"), unless a machine's name starts it. */
const asLine = (reason: string, machine?: string): string =>
  machine && reason.startsWith(machine) ? reason : reason.charAt(0).toUpperCase() + reason.slice(1);

/** The keys a board row's Allow and Deny answer to, shown beside them in its menu. */
const BOARD_KEYS = { allow: "board.allow", deny: "board.deny" };

/** Keeps a row's Allow / Deny menu items current: mounted only while a permission is
 *  open, so the other rows never pay for the send's state. Only beside a request the row
 *  shows (`shown`: the tier lens lets it) and could show whole (askFitsRow; the menu also
 *  asks the line whether it is cut), and never for a question: anything else is answered
 *  on the session's page, where it is shown whole. What became of an answer, from here or
 *  anywhere, it tells the row (`say`), as the Inbox's row is told. */
function CardAnswer({
  s,
  into,
  shown,
  say,
}: {
  s: SessionSummary;
  into: MutableRefObject<AnswerItem[]>;
  shown: boolean;
  say: (said: Said | null) => void;
}) {
  const { machines } = useAppState();
  const control = s.machine ? machines.get(s.machine)?.control : undefined;
  const a = s.openAttentions.find((x) => x.kind === "permission");
  const send = useSessionSend(s, control, s.openAttentions);
  const now = useAnswerClock(a ? [a] : []);
  const st = a ? answerState(s, a, control, send, now) : null;
  /** An answer is being signed and sent from this row: a second press waits for it. */
  const going = useRef(false);
  const items =
    a && st && shown && !isQuestion(a) && askFitsRow(a, s.harness)
      ? answerItems(
          a.tool,
          st,
          (allow) => {
            if (going.current) return;
            going.current = true;
            void send
              .onSend({ kind: "permission.answer", attentionId: a.attentionId, allow })
              .catch(() => {})
              .finally(() => {
                going.current = false;
              });
          },
          BOARD_KEYS,
        )
      : [];
  // Under a finger, a prompt this device cannot answer until its computer adds it has no
  // Allow and Deny that would only be refused, as under the prompt and in the Inbox. A mouse
  // keeps them, greyed.
  const noPair = useTouchKeys() && send.approval === "catching-up";
  // Not paired is no moment's state: the menu leaves the pair out, as it does Ask another
  // agent…, and the row says why once `a` or `d` is pressed (`noPair` too: a hardware
  // keyboard's a or d still says why).
  useLayoutEffect(() => {
    into.current = st?.tag === "unpaired" || noPair ? [] : items;
  });
  const receipt = st?.receipt?.text;
  const held = !!receipt && control?.online === false;
  const error = send.error ?? undefined;
  const off = typeof items[0]?.disabled === "string" ? items[0].disabled : undefined;
  useEffect(() => {
    say(receipt || error || off ? { receipt, held, error, off } : null);
  }, [say, receipt, held, error, off]);
  useEffect(
    () => () => {
      into.current = [];
      say(null);
    },
    [into, say],
  );
  return null;
}

/** An Allow or a Deny, as a menu's item. */
export type AnswerItem = Extract<MenuItem, { run: unknown }>;

/** Allow and Deny as menu items, disabled with the reason when nothing can go; a plan
 *  review's are Approve plan and Keep planning. None once the prompt's hook stopped
 *  waiting (answerState's "late"), once an answer is out or the prompt closed (`status`),
 *  where nothing could go again, and none on a device not approved ("unapproved"), where
 *  only an approval made elsewhere brings them back. `keys`: the keymap actions that answer
 *  on this surface, whose keys show beside the two; a surface no key answers on passes none. */
export function answerItems(
  tool: string | undefined,
  st: { off: boolean; reason: string | null; tag?: string; status?: string },
  answer: (allow: boolean) => unknown,
  keys?: { allow: string; deny: string },
): AnswerItem[] {
  if (st.tag === "late" || st.tag === "unapproved" || st.status) return [];
  const disabled = st.off ? (st.reason ?? true) : undefined;
  const plan = isPlanReview({ kind: "permission", tool });
  const what = tool ? ` ${toolLabel(tool)}` : "";
  return [
    { label: plan ? "Approve plan" : `Allow${what}`, action: keys?.allow, disabled, run: () => void answer(true) },
    { label: plan ? "Keep planning" : `Deny${what}`, action: keys?.deny, disabled, run: () => void answer(false) },
  ];
}

/** The tier lens as a submenu (Advanced only; Simple always shows everything). */
export function lensMenu(lens: Lens, simple: boolean): MenuList {
  if (simple) return [];
  return [
    {
      label: "Tier lens",
      items: LENSES.map((l) => ({
        label: l === null ? "All" : String(l),
        radio: true,
        checked: l === lens,
        run: () => setTierLens(l),
      })),
    },
  ];
}

/** A page's own menu, for a right-click on its empty space (the rows' menus win, being
 *  innermost). The menu is claimed for the page bar, not the page: the menu host moves
 *  the list cursor to the first row inside whatever claimed it, and a click between rows
 *  must not select one. No long-press: a native list has no background sheet. */
export function useBackgroundMenu(build: () => MenuList | null, o: { title?: () => string } = {}) {
  const m = useContextMenu(build, o);
  return {
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      const bar = e.currentTarget.querySelector<HTMLElement>(":scope > .bar") ?? e.currentTarget;
      m.onContextMenu(Object.assign(Object.create(e), { currentTarget: bar }) as ReactMouseEvent<HTMLElement>);
    },
  };
}

/** Keeps `--sticky-top` on a page equal to its page bar's height, so section headers
 *  stick right under the bar however tall it is (a second tools row in a narrow column,
 *  the safe area on a phone, a larger text size). */
export function useStickyTop(page: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = page.current;
    const bar = el?.querySelector<HTMLElement>(":scope > .bar");
    if (!el || !bar || typeof ResizeObserver !== "function") return;
    const set = () => el.style.setProperty("--sticky-top", `${bar.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [page]);
}

/** The store's flags that say a session is stuck, folded into the end of line 2 in the
 *  muted tier: a slow tool and a loop. A slow tool the row already names is not said
 *  again ("Read  Read · 3 m"); an error streak is the ✕ before the time; compacting and
 *  a gap are the session page's. */
function Flags({ flags, tool }: { flags: SessionFlag[] | undefined; tool?: string }) {
  const shown = (flags ?? []).filter((f) => f.kind === "loop" || (f.kind === "slow_tool" && !tool));
  if (!shown.length) return null;
  return (
    <span className="card-flags">
      {shown.map((f) => (
        <span key={f.kind}>{f.detail}</span>
      ))}
    </span>
  );
}

/** The last tool failed, or the store reads an error streak: the one red mark a row has. */
const lastFailed = (s: SessionSummary): boolean =>
  s.flags?.some((f) => f.kind === "error_streak") || s.recentTools?.[s.recentTools.length - 1]?.ok === false;

/** "2 turns · 5 tools · 1 error", for the row's tooltip; nothing for a zero. */
function countsLine(s: SessionSummary, tools: boolean): string {
  return [
    s.counts.turns > 0 && plural(s.counts.turns, "turn"),
    tools && s.counts.tools > 0 && plural(s.counts.tools, "tool"),
    tools && s.counts.toolErrors > 0 && plural(s.counts.toolErrors, "error"),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The error mark: a small ✕ in --err, no word; what it means is its name and tooltip. */
function ErrorMark({ s }: { s: SessionSummary }) {
  const streak = s.flags?.find((f) => f.kind === "error_streak")?.detail;
  const name = streak ?? (s.counts.toolErrors > 0 ? plural(s.counts.toolErrors, "tool error") : "The last tool failed");
  return (
    <span className="card-err" role="img" aria-label={name} title={name}>
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
        <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    </span>
  );
}

/** A time stopped at the moment the stream went down: the same grammar, no ticking. */
function Frozen({ iso, at }: { iso: string | undefined; at: number }) {
  if (!iso) return null;
  return (
    <time dateTime={iso} className="num">
      {durCoarse(at - ms(iso))}
    </time>
  );
}

// ----- swipe actions on a phone row -----

/** How far a row travels before letting go performs its action. */
const SWIPE_AT = 72;

/** The actions a swipe uncovers, under the row's content: shown only while it moves. */
export function SwipePanes({ lead, trail }: { lead?: string; trail?: string }) {
  return (
    <>
      {lead && (
        <span className="swipe-pane swipe-pane--lead" aria-hidden="true">
          {lead}
        </span>
      )}
      {trail && (
        <span className="swipe-pane swipe-pane--trail" aria-hidden="true">
          {trail}
        </span>
      )}
    </>
  );
}

/** A row's horizontal swipe on touch: its first child (the content) follows the finger,
 *  the pane under it shows what letting go will do, and past SWIPE_AT it is done (a tick
 *  of vibration where there is one). A vertical move is the page's scroll; a long-press
 *  is still the action sheet. Never on the signed answers: a swipe hides or labels. */
export function useSwipe(ref: RefObject<HTMLElement | null>, on: { lead?: () => void; trail?: () => void }): void {
  const act = useRef(on);
  act.current = on;
  useEffect(() => {
    const row = ref.current;
    if (!row) return;
    let start: { x: number; y: number; id: number } | null = null;
    let dx = 0;
    let swiping = false;
    let armed = false;
    const content = () => row.querySelector<HTMLElement>(":scope > .card-link, :scope > .inbox-main");
    const set = (x: number, animate: boolean) => {
      const el = content();
      if (!el) return;
      el.style.transition = animate ? `transform ${tokenMsSafe()}ms cubic-bezier(0.22, 1, 0.36, 1)` : "none";
      el.style.transform = x ? `translateX(${x}px)` : "";
      if (x > 0) row.setAttribute("data-swipe", "lead");
      else if (x < 0) row.setAttribute("data-swipe", "trail");
      if (!x && animate) window.setTimeout(() => row.removeAttribute("data-swipe"), tokenMsSafe());
      const past = Math.abs(x) >= SWIPE_AT;
      if (past !== armed) {
        armed = past;
        row.toggleAttribute("data-swipe-armed", past);
        if (past) navigator.vibrate?.(6);
      }
    };
    const down = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      start = { x: e.clientX, y: e.clientY, id: e.pointerId };
      dx = 0;
      swiping = false;
    };
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      const x = e.clientX - start.x;
      const y = e.clientY - start.y;
      if (!swiping) {
        if (Math.abs(y) > 10 && Math.abs(y) > Math.abs(x)) {
          start = null;
          return;
        }
        if (Math.abs(x) < 12) return;
        if ((x > 0 && !act.current.lead) || (x < 0 && !act.current.trail)) return;
        swiping = true;
      }
      // Rubber past the action's width, nothing the other way when it has no action.
      const max = row.offsetWidth * 0.6;
      dx = Math.max(-max, Math.min(max, x));
      set(dx, false);
    };
    const up = () => {
      if (!start) return;
      start = null;
      if (!swiping) return;
      const go = Math.abs(dx) >= SWIPE_AT;
      const which = dx > 0 ? act.current.lead : act.current.trail;
      set(0, true);
      row.removeAttribute("data-swipe-armed");
      armed = false;
      // The finger lifting is not a tap on the row.
      const swallow = (c: Event) => {
        c.preventDefault();
        c.stopPropagation();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
      if (go) which?.();
    };
    row.addEventListener("pointerdown", down);
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", up);
    row.addEventListener("pointercancel", up);
    return () => {
      row.removeEventListener("pointerdown", down);
      row.removeEventListener("pointermove", move);
      row.removeEventListener("pointerup", up);
      row.removeEventListener("pointercancel", up);
    };
  }, [ref]);
}

const tokenMsSafe = () => (reducedMotion() ? 0 : tokenMs("--dur", 200));

// ----- one-line previews: inline Markdown read as text -----

/** One line of an agent's text with its inline Markdown read, not printed: a code span is
 *  mono without its ticks, emphasis and links are their words, a heading or quote mark
 *  goes. Placeholders for removed secrets keep their highlight. */
/** Whether a tool's request is a literal a person might copy (a command, a path), set in
 *  mono; an MCP tool's is a sentence ("Open a pull request on acme/billing"), and so is a
 *  question from the agent, in the UI face. */
export const literalAsk = (tool: string | undefined): boolean =>
  !!tool && !tool.startsWith("mcp__") && !isQuestion({ kind: "permission", tool });

/** A question row's request: the question, from the call's input where the session sent
 *  it, beside the "Question" chip; nothing (the chip alone) until it is read, or where it
 *  was not sent. Its own component, so only a question's row reads the input. */
export function AskedLine({ s, a, className }: { s: SessionSummary; a: Attention; className: string }) {
  const { input } = useAskedInput(s, a);
  const q = askedQuestion(input);
  return q ? (
    <span className={className}>
      <Redacted text={oneLine(q.text, 240)} />
    </span>
  ) : null;
}

/** A preview line's inline Markdown: `code` spans in mono, the rest down to its words
 *  (lib/format.ts plainLead and plainEmphasis, as a title is). */
export function Inline({ text }: { text: string }) {
  const parts = codeSpans(plainLead(text));
  if (parts.length === 1) return <Redacted text={plainEmphasis(parts[0]!)} />;
  return (
    <>
      {parts.map((p, i) =>
        isCodeSpan(p) ? (
          <code key={i} className="inline-code">
            <Redacted text={p.slice(1, -1)} />
          </code>
        ) : (
          <Redacted key={i} text={plainEmphasis(p)} />
        ),
      )}
    </>
  );
}

// ----- Advanced → "Show counts", per device -----

const COUNTS_KEY = "sessionpipe-gui.board.counts";
let countsOn: boolean | null = null;
const countsListeners = new Set<() => void>();
const readCounts = (): boolean => {
  if (countsOn !== null) return countsOn;
  try {
    countsOn = localStorage.getItem(COUNTS_KEY) === "1";
  } catch {
    countsOn = false;
  }
  return countsOn;
};

/** Whether the board prints turns, tools and errors as columns (Advanced only). */
export function useShowCounts(): boolean {
  return useSyncExternalStore(
    (l) => {
      countsListeners.add(l);
      return () => {
        countsListeners.delete(l);
      };
    },
    readCounts,
    () => false,
  );
}

export function setShowCounts(on: boolean): void {
  countsOn = on;
  try {
    if (on) localStorage.setItem(COUNTS_KEY, "1");
    else localStorage.removeItem(COUNTS_KEY);
  } catch {
    // a private window: the choice lasts for this page
  }
  for (const l of countsListeners) l();
}

/** The store's flags as one muted line: "· 3 tool errors in a row · waiting for 2 events".
 *  Only an error streak is coloured. Renders nothing when there are none. */
export function FlagLine({ flags, className }: { flags: SessionFlag[] | undefined; className: string }) {
  if (!flags?.length) return null;
  return (
    <p className={className}>
      {flags.map((f, i) => (
        <Fragment key={f.kind}>
          <span className="sep">{i > 0 ? " · " : "· "}</span>
          <span className={f.kind === "error_streak" ? "is-err" : undefined}>{f.detail}</span>
        </Fragment>
      ))}
    </p>
  );
}

/** "Open beside": two panes, in a row's reserved trailing slot, shown on hover. */
export function BesideButton({
  onClick,
  className = "card-beside",
  children,
}: {
  onClick: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`icon-btn ${className}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
      aria-label="Open beside"
      title="Open beside"
      tabIndex={-1}
    >
      {children ?? (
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
      )}
    </button>
  );
}

/** A reply still being written, from where its newest thought starts, so a row's line
 *  shows the newest words and CSS cuts only its end. 140 characters or fewer stay whole.
 *  Longer text starts after the latest sentence break (".", "!", "?" or ":" and a space,
 *  or a new line) in its last 160 characters that leaves 40 or more; with none, at the
 *  word that starts nearest 90 from the end, after a "…". */
export function newest(text: string): string {
  if (text.length <= 140) return text;
  const from = Math.max(0, text.length - 160);
  /** Where each match of `re` in the last 160 characters ends. */
  const ends = (re: RegExp) => [...text.slice(from).matchAll(re)].map((m) => from + m.index + m[0].length);
  const sentence = ends(/[.!?:]\s+|\n\s*/g)
    .filter((at) => text.length - at >= 40)
    .pop();
  if (sentence !== undefined) return text.slice(sentence);
  const off = (at: number) => Math.abs(text.length - at - 90);
  const word = ends(/\s+/g).sort((a, b) => off(a) - off(b))[0];
  return `…${text.slice(word ?? -89)}`;
}

/** The prompt as a row's preview, unless the title already is it (lib/format.ts
 *  uncutTitle): then only what follows its first line, never the same sentence twice. The
 *  title is plain words, so the first line is compared as plain words too. */
export function askRest(ask: string, title: string): string {
  const [first = "", ...more] = ask.split("\n");
  return ask && plainTitle(first.trim()) === title ? more.join(" ").trim() : ask;
}

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
