// SPDX-License-Identifier: Apache-2.0
import type { SessionKey } from "@shared/api";
import { createContext, type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { useDrawerDrag } from "../lib/motion";
import { type OpenHow, openSession } from "../lib/split";
import { CloseIcon } from "./Icons";
import { SessionTree, TreeOpener } from "./SessionTree";

export const DrawerContext = createContext<{ open: boolean; toggle: () => void; attention: boolean } | null>(null);

export function SessionsDrawer({
  openKey,
  replace,
  closing,
  onClose,
  children,
}: {
  openKey: SessionKey | null;
  replace: boolean;
  closing: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDrawerDrag(ref, onClose, !closing);
  useLayoutEffect(() => {
    if (!closing) ref.current?.focus({ preventScroll: true });
  }, [closing]);
  const select = useCallback(
    (key: SessionKey, how: OpenHow) => {
      openSession(key, how, { replace });
      onClose();
    },
    [replace, onClose],
  );

  return (
    <>
      <button
        type="button"
        className="drawer-scrim"
        aria-label="Dismiss sessions"
        tabIndex={-1}
        inert={closing}
        data-dismiss={closing ? undefined : ""}
        data-closing={closing ? "" : undefined}
        onClick={onClose}
      />
      <div
        ref={ref}
        className="drawer"
        id="sessions-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Sessions"
        tabIndex={-1}
        inert={closing}
        data-closing={closing ? "" : undefined}
      >
        <div className="drawer-bar">
          <button type="button" className="icon-btn drawer-x" aria-label="Close sessions" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <TreeOpener.Provider value={select}>
          <SessionTree open={openKey} touch />
        </TreeOpener.Provider>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation of a link also fires click */}
        <nav
          className="drawer-pages"
          aria-label="Pages"
          onClick={(e) => {
            if (e.target instanceof Element && e.target.closest("a")) onClose();
          }}
        >
          {children}
        </nav>
      </div>
    </>
  );
}
