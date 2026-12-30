// SPDX-License-Identifier: Apache-2.0
import type { SessionSummary } from "@shared/api";
import type { ConfirmedOutcome, ForgePrimitive, SessionIcon, SubjectIconId } from "@shared/sessionIcons";
import { useArrangement } from "../data/hooks";
import { useSessionIcon } from "../lib/sessionIcons";
import { effectiveLens, useAppSettings } from "../lib/settings";
import { HarnessGlyph } from "./bits";

const paths: Record<SubjectIconId, [body: string, detail: string]> = {
  shield: ["M8 1.3 14 4V8Q13.7 12 8 14.6 2.3 12 2 8V4Z", "M5 7.5 7.2 10 11 5.8"],
  database: ["M2 4C2 1 14 1 14 4V12C14 15 2 15 2 12Z", "M2 4C2 7 14 7 14 4M2 8C2 11 14 11 14 8"],
  rocket: [
    "M4.5 8.5Q7 1.8 14.5 1.5Q14.2 9 7.5 11.5Z",
    "M6 6H3L1.5 8.5H4.5M10 10V13L7.5 14.5V11.5M4.5 11.5L2 14M10.2 5.8h.1",
  ],
  terminal: [
    "M3 2.5H13Q14.5 2.5 14.5 4V12Q14.5 13.5 13 13.5H3Q1.5 13.5 1.5 12V4Q1.5 2.5 3 2.5Z",
    "M4 6 6 8 4 10M8 10H11",
  ],
  wrench: ["M9 2Q5 3 6 7L1.5 11.5 4.5 14.5 9 10Q14 11 14 5.5L11 7 9 5Z", "M4.5 11.5h.1"],
  bug: ["M4 6Q8 2 12 6V10A4 4 0 0 1 4 10Z", "M6 4 5 2M10 4 11 2M1.5 6 4 7M12 7 14.5 6M1.5 10H4M12 10H14.5M8 8V13"],
  search: ["M11.5 6.5A5 5 0 1 1 1.5 6.5A5 5 0 1 1 11.5 6.5Z", "M10 10 14.5 14.5"],
  layout: ["M2 2H14V14H2Z", "M2 6H14M7 6V14"],
  "git-branch": [
    "M3 5A1.7 1.7 0 1 1 3.1 5ZM3 14A1.7 1.7 0 1 1 3.1 14ZM12 6A1.7 1.7 0 1 1 12.1 6Z",
    "M3 5V10.5M12 6Q12 10 8 10H5",
  ],
  clock: ["M14 8A6 6 0 1 1 2 8A6 6 0 1 1 14 8Z", "M8 4V8L11 10"],
  flame: ["M7 1.5Q14 5 13 10A5 5 0 1 1 3 9L5 5 6 7Q8 4 7 1.5Z", "M7 14Q5 12 8 9Q11 12 9 14"],
  key: ["M8 3A4 4 0 1 1 9 8L4 14H1.5V11L7 6Q6.5 4 8 3Z", "M11 5H11.2"],
  cloud: ["M4 12.5Q0 12 1.8 8L4 7Q4 1.5 9 3Q12 3.6 12 7Q16 8 14 11L12 12.5Z", "M8 7V14M6 9 8 7 10 9"],
  plug: ["M4 5H12V8A4 4 0 0 1 4 8Z", "M6 2V5M10 2V5M8 12V14.5"],
  doc: ["M3 1.5H10L13 4.5V14.5H3Z", "M9 2V6H13M6 9H10M6 12H9"],
  chart: ["M2 2V14H14", "M5 11V8M9 11V4M13 11V6"],
  lock: ["M3 7H13V14H3Z", "M5 7V5A3 3 0 0 1 11 5V7M8 10V11.5"],
  sparkles: ["M6 3Q6 8 11 9Q6 10 6 15Q5 10 1 9Q5 8 6 3Z", "M12 1.5V6.5M9.5 4H14.5"],
  gear: [
    "M6 1.5H10L11 4 14 5 13 8 14 11 11 12 10 14.5H6L5 12 2 11 3 8 2 5 5 4Z",
    "M10 8A2 2 0 1 1 6 8A2 2 0 1 1 10 8Z",
  ],
  flask: ["M6 2V6L2 13Q2 14 3 14H13Q14 14 14 13L10 6V2Z", "M5 2H11M5 10H11"],
  phone: ["M5 1.5H11Q13 1.5 13 3.5V12.5Q13 14.5 11 14.5H5Q3 14.5 3 12.5V3.5Q3 1.5 5 1.5Z", "M7 12H9"],
  mail: ["M1.5 3H14.5V13H1.5Z", "M2 4 8 9 14 4"],
  mic: ["M5 4a3 3 0 0 1 6 0v3a3 3 0 0 1-6 0Z", "M2.5 7a5.5 5.5 0 0 0 11 0M8 12.5v2M5.5 14.5h5"],
  palette: [
    "M8 1.5a6.5 6.5 0 0 0 0 13c3 0-1-4 2-4h2a2.5 2.5 0 0 0 2.5-2.5A6.5 6.5 0 0 0 8 1.5Z",
    "M4.5 7h.1M7 4.5h.1M10.5 5h.1M12 8h.1",
  ],
  "git-pr": [
    "M5 3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0ZM5 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0ZM14 12.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z",
    "M3.5 5v6M12.5 11V6Q12.5 4 10.5 4H8M10 2 8 4l2 2",
  ],
  layers: ["M1.5 5 8 1.5 14.5 5 8 8.5Z", "M1.5 8 8 11.5 14.5 8M1.5 11 8 14.5 14.5 11"],
};

function Shape({ shape }: { shape: ForgePrimitive }) {
  const ink = { fill: shape.fill ? "currentColor" : "none", vectorEffect: "non-scaling-stroke" };
  switch (shape.kind) {
    case "path":
      return <path {...ink} d={shape.d} />;
    case "circle":
      return <circle {...ink} cx={shape.cx} cy={shape.cy} r={shape.r} />;
    case "rect":
      return <rect {...ink} x={shape.x} y={shape.y} width={shape.width} height={shape.height} rx={shape.rx} />;
    case "line":
      return <line {...ink} x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} />;
  }
}

export function SessionSubjectIcon({
  icon,
  harness,
  small = false,
}: {
  icon: SessionIcon;
  harness: string;
  small?: boolean;
}) {
  if (icon.kind === "harness") return <HarnessGlyph name={harness} size={small ? "sm" : "md"} decorative />;
  return <SubjectDrawing icon={icon} />;
}

export function SubjectDrawing({ icon }: { icon: Exclude<SessionIcon, { kind: "harness" }> }) {
  const subject = icon.kind === "builtin" ? icon : icon.recipe;
  return (
    <span
      className={`glyph-wrap session-icon session-icon--${subject.tone}`}
      data-subject={subject.id}
      aria-hidden="true"
      title={subject.label}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        width="16"
        height="16"
        fill="none"
        fillOpacity="0.38"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {icon.kind === "builtin" ? (
          <>
            <path d={paths[icon.id][0]} fill="currentColor" vectorEffect="non-scaling-stroke" />
            <path d={paths[icon.id][1]} vectorEffect="non-scaling-stroke" />
          </>
        ) : (
          icon.recipe.shapes.map((shape, i) => <Shape key={i} shape={shape} />)
        )}
      </svg>
    </span>
  );
}

export function SessionTitleIcon({ s, chip = false }: { s: SessionSummary; chip?: boolean }) {
  const settings = useAppSettings();
  const override = useArrangement().icons?.[s.key];
  const icon = useSessionIcon(s, { enabled: settings.contextualIcons, lens: effectiveLens(settings), override });
  return settings.contextualIcons || chip ? <SessionSubjectIcon icon={icon} harness={s.harness} small={chip} /> : null;
}

const outcomes = {
  merged: ["Merged", "M1.8 5.2 4 7.4 8.3 2.9"],
  failed: ["Failed", "M2.7 2.7 7.3 7.3M7.3 2.7 2.7 7.3"],
  open_pr: ["Open PR", "M3 2.4V7.6M7 2.4V3.5Q7 5.3 5.2 5.3H3M2.4 2.4H3.6M6.4 2.4H7.6"],
} satisfies Record<ConfirmedOutcome, [string, string]>;

export function OutcomeDot({ outcome, size }: { outcome: ConfirmedOutcome; size: number }) {
  const [word, d] = outcomes[outcome];
  return (
    <span className="outcome-dot" data-outcome={outcome} title={word} role="img" aria-label={word}>
      <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true">
        <circle cx="5" cy="5" r="5" fill="currentColor" />
        <path
          d={d}
          stroke="var(--bg-2)"
          fill="none"
          strokeWidth={outcome === "open_pr" ? 1.2 : 1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
