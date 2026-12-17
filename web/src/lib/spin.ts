// SPDX-License-Identifier: Apache-2.0

/** Offset the orbit to the document clock. CSS owns playback, including pause and resume. */
export function syncSpin(element: HTMLElement): void {
  if (typeof CSSAnimation === "undefined" || !element.classList.contains("dot--working")) return;
  const spin = element.getAnimations?.().find((a) => a instanceof CSSAnimation && a.animationName === "spin");
  if (spin?.playState !== "running") return;
  // Resuming a paused orbit gives it a new start time once the browser commits the frame.
  spin.ready.then(
    () => {
      if (!element.isConnected || spin.playState !== "running") return;
      const start = spin.startTime;
      const duration = spin.effect?.getComputedTiming().duration;
      if (typeof start === "number" && typeof duration === "number" && duration > 0)
        element.style.setProperty("--spin-delay", `${-(start % duration)}ms`);
    },
    () => {
      // A state change can cancel a pending orbit.
    },
  );
}

/** Rejoin the other orbits after a connection comes back. */
export function syncSpins(root: ParentNode = document): void {
  for (const dot of root.querySelectorAll<HTMLElement>(".dot--working")) syncSpin(dot);
}
