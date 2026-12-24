// SPDX-License-Identifier: Apache-2.0
import { useRef } from "react";
import type { BoardGroup, SidebarGroup } from "../lib/settings";
import { type MenuList, openMenu, useMenuOpen } from "./ContextMenu";
import { ChevronIcon, GroupProjectsIcon } from "./Icons";

type Choice<T> = { value: T; label: string };
type GroupProps =
  | { kind: "board"; value: BoardGroup; onChange: (value: BoardGroup) => void }
  | { kind: "sidebar"; value: SidebarGroup; onChange: (value: SidebarGroup) => void };

export const BOARD_GROUPS: Choice<BoardGroup>[] = [
  { value: "status", label: "Status" },
  { value: "organized", label: "Organized" },
  { value: "time", label: "Time" },
];

const SIDEBAR_GROUPS: Choice<SidebarGroup>[] = [
  { value: "project", label: "Projects" },
  { value: "focus", label: "One project" },
  { value: "time", label: "Time" },
];

function radios<T>(options: Choice<T>[], current: T, change: (value: T) => void) {
  return options.map(({ value, label }) => ({
    label,
    radio: true,
    checked: value === current,
    run: () => change(value),
  }));
}

export function groupItems(props: GroupProps): MenuList {
  return props.kind === "board"
    ? radios(BOARD_GROUPS, props.value, props.onChange)
    : radios(SIDEBAR_GROUPS, props.value, props.onChange);
}

export function GroupMenu(props: GroupProps) {
  const button = useRef<HTMLButtonElement>(null);
  const open = useMenuOpen() && !!button.current?.hasAttribute("data-menu-open");
  const board = props.kind === "board";
  const options = board ? BOARD_GROUPS : SIDEBAR_GROUPS;
  const label = options.find((o) => o.value === props.value)?.label;
  const name = `${board ? "Group sessions" : "Group sidebar sessions"}: ${label}`;
  const show = (el: HTMLButtonElement, keyboard: boolean) =>
    openMenu(groupItems(props), el, { source: keyboard ? "keyboard" : "mouse", title: "Group by" });
  return (
    <button
      ref={button}
      type="button"
      className={board ? "filter-btn board-group-menu" : "stree-group-menu"}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={name}
      title={name}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => show(e.currentTarget, e.detail === 0)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
        if (e.key !== "ArrowDown") return;
        e.preventDefault();
        show(e.currentTarget, true);
      }}
    >
      {board && <GroupProjectsIcon size={14} />}
      <span className={board ? "filter-btn-text" : undefined}>{label}</span>
      {!board && <ChevronIcon direction="down" />}
    </button>
  );
}
