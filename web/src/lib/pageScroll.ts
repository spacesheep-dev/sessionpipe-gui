// SPDX-License-Identifier: Apache-2.0
// The regular touch layout and the desktop split panel keep the shell in the
// viewport and scroll the page inside <main>. Other layouts scroll the window.
import { createContext, type RefObject, useContext } from "react";

export const PageScrollerCtx = createContext<RefObject<HTMLElement | null> | null>(null);

export const usePageScrollerRef = (): RefObject<HTMLElement | null> | null => useContext(PageScrollerCtx);

export const pageScroller = (): HTMLElement | null =>
  typeof document === "undefined"
    ? null
    : document.querySelector<HTMLElement>(".shell:is(.shell--regular, .shell--split) > main#main");

export const pageScrollY = (): number => pageScroller()?.scrollTop ?? window.scrollY;

export const scrollPageTo = (top: number, behavior?: ScrollBehavior): void => {
  const el = pageScroller();
  if (el) el.scrollTo({ top, ...(behavior ? { behavior } : {}) });
  else window.scrollTo({ top, ...(behavior ? { behavior } : {}) });
};
