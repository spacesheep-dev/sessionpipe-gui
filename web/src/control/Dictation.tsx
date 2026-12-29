// SPDX-License-Identifier: Apache-2.0
// Voice-to-text dictation beside a prompt, self-contained so any composer can place it:
// a hook that drives the native speech plugin (in the Tauri shell) or browser Web Speech
// API adapter with generation guards and clean flush semantics, the mic button, and the
// live interim / error tray.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createNativeSpeechAdapter } from "../native/speech";
import {
  createBrowserSpeechAdapter,
  type DictationState,
  extractSpeechDelta,
  INITIAL_SPEECH_CURSOR,
  mapSpeechError,
  type SpeechAdapter,
  type SpeechCursor,
  type SpeechSession,
} from "./speech";
import "./dictation.css";

const STOP_FALLBACK_MS = 600;
const NO_SPEECH_DISMISS_MS = 4000;

export interface UseDictationOptions {
  enabled?: boolean;
  resetKey?: string;
  lang?: string;
  onCommit: (chunk: string) => void;
  adapter?: SpeechAdapter | null;
}

export interface DictationHandle {
  readonly state: DictationState;
  readonly supported: boolean;
  readonly active: boolean;
  readonly interim: string;
  readonly announcement: string;
  start(): void;
  stop(): void;
  toggle(): void;
  cancel(): void;
  finish(): string;
  dismissError(): void;
}

function isActiveState(state: DictationState): boolean {
  return state.kind === "starting" || state.kind === "listening" || state.kind === "stopping";
}

function interimOf(state: DictationState): string {
  return state.kind === "listening" || state.kind === "stopping" ? state.interim : "";
}

export function createDefaultSpeechAdapter(win?: unknown): SpeechAdapter | null {
  return createNativeSpeechAdapter(win !== undefined ? { win } : undefined) ?? createBrowserSpeechAdapter(win);
}

export function useDictation(opts: UseDictationOptions): DictationHandle {
  const adapter = useMemo(
    () => (opts.adapter !== undefined ? opts.adapter : createDefaultSpeechAdapter()),
    [opts.adapter],
  );
  const supported = adapter !== null;
  const enabled = opts.enabled !== false;

  const [state, setState] = useState<DictationState>(() => (supported ? { kind: "idle" } : { kind: "unsupported" }));
  const [announcement, setAnnouncement] = useState("");

  const stateRef = useRef<DictationState>(state);
  const runIdRef = useRef(0);
  const sessionRef = useRef<SpeechSession | null>(null);
  const cursorRef = useRef<SpeechCursor>(INITIAL_SPEECH_CURSOR);
  const committedAnyRef = useRef(false);
  const userAbortedRef = useRef(false);
  const errorSetRef = useRef(false);
  const stopTimerRef = useRef<number | null>(null);
  const noSpeechTimerRef = useRef<number | null>(null);
  const onCommitRef = useRef(opts.onCommit);
  onCommitRef.current = opts.onCommit;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const langRef = useRef(opts.lang);
  langRef.current = opts.lang;
  const resetKeyRef = useRef(opts.resetKey);
  resetKeyRef.current = opts.resetKey;

  const updateState = useCallback((next: DictationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const clearStopTimer = useCallback(() => {
    if (stopTimerRef.current !== null) {
      window.clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
  }, []);

  const clearNoSpeechTimer = useCallback(() => {
    if (noSpeechTimerRef.current !== null) {
      window.clearTimeout(noSpeechTimerRef.current);
      noSpeechTimerRef.current = null;
    }
  }, []);

  const mountedAdapterRef = useRef(adapter);
  useLayoutEffect(() => {
    if (mountedAdapterRef.current === adapter) return;
    mountedAdapterRef.current = adapter;
    runIdRef.current += 1;
    clearStopTimer();
    clearNoSpeechTimer();
    userAbortedRef.current = true;
    const activeSession = sessionRef.current;
    sessionRef.current = null;
    try {
      activeSession?.abort();
    } catch {
      // Ignore abort errors on already-stopped recognition.
    }
    updateState(adapter ? { kind: "idle" } : { kind: "unsupported" });
  }, [adapter, clearNoSpeechTimer, clearStopTimer, updateState]);

  const mountedResetKeyRef = useRef(opts.resetKey);
  useLayoutEffect(() => {
    if (mountedResetKeyRef.current === opts.resetKey) return;
    mountedResetKeyRef.current = opts.resetKey;
    runIdRef.current += 1;
    clearStopTimer();
    clearNoSpeechTimer();
    userAbortedRef.current = true;
    const activeSession = sessionRef.current;
    sessionRef.current = null;
    try {
      activeSession?.abort();
    } catch {
      // Ignore abort errors on already-stopped recognition.
    }
    if (stateRef.current.kind !== "unsupported" && stateRef.current.kind !== "idle") {
      updateState({ kind: "idle" });
    }
  }, [opts.resetKey, clearNoSpeechTimer, clearStopTimer, updateState]);

  const start = useCallback(() => {
    if (!adapter || !enabledRef.current) return;
    if (isActiveState(stateRef.current)) return;

    clearStopTimer();
    clearNoSpeechTimer();
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    const startedKey = resetKeyRef.current;
    const isCurrent = () => runIdRef.current === runId && resetKeyRef.current === startedKey;
    cursorRef.current = INITIAL_SPEECH_CURSOR;
    committedAnyRef.current = false;
    userAbortedRef.current = false;
    errorSetRef.current = false;
    updateState({ kind: "starting" });

    const lang = langRef.current || (typeof navigator !== "undefined" ? navigator.language : "") || "en-US";
    try {
      const session = adapter.start(
        { lang, continuous: true, interimResults: true },
        {
          onStart() {
            if (!isCurrent()) return;
            setAnnouncement("Listening");
            if (stateRef.current.kind === "starting") {
              updateState({ kind: "listening", interim: "", committedAny: committedAnyRef.current });
            }
          },
          onResult(event) {
            if (!isCurrent()) return;
            const delta = extractSpeechDelta(event, cursorRef.current);
            cursorRef.current = delta.nextCursor;
            for (const chunk of delta.finals) {
              committedAnyRef.current = true;
              onCommitRef.current(chunk);
            }
            if (stateRef.current.kind === "stopping") {
              updateState({ kind: "stopping", interim: delta.interim });
            } else {
              updateState({
                kind: "listening",
                interim: delta.interim,
                committedAny: committedAnyRef.current,
              });
            }
          },
          onError(rawError) {
            if (!isCurrent()) return;
            clearStopTimer();
            const mapped = mapSpeechError(rawError, {
              committedAny: committedAnyRef.current,
              userAborted: userAbortedRef.current,
            });
            if (!mapped) return;
            errorSetRef.current = true;
            sessionRef.current = null;
            setAnnouncement("");
            updateState({
              kind: "error",
              code: mapped.code,
              message: mapped.message,
              recoverable: mapped.recoverable,
            });
            if (mapped.code === "no-speech") {
              clearNoSpeechTimer();
              noSpeechTimerRef.current = window.setTimeout(() => {
                noSpeechTimerRef.current = null;
                if (stateRef.current.kind === "error" && stateRef.current.code === "no-speech") {
                  updateState({ kind: "idle" });
                }
              }, NO_SPEECH_DISMISS_MS);
            }
          },
          onEnd() {
            if (!isCurrent()) return;
            clearStopTimer();
            sessionRef.current = null;
            if (errorSetRef.current) return;
            const remaining = interimOf(stateRef.current).trim();
            if (remaining) {
              committedAnyRef.current = true;
              onCommitRef.current(remaining);
            }
            setAnnouncement("Dictation stopped");
            updateState({ kind: "idle" });
          },
        },
      );
      if (isCurrent() && isActiveState(stateRef.current)) {
        sessionRef.current = session;
      }
    } catch {
      if (!isCurrent()) return;
      sessionRef.current = null;
      errorSetRef.current = true;
      const mapped = mapSpeechError("unknown", { committedAny: false, userAborted: false });
      setAnnouncement("");
      if (mapped) {
        updateState({
          kind: "error",
          code: mapped.code,
          message: mapped.message,
          recoverable: mapped.recoverable,
        });
      }
    }
  }, [adapter, clearNoSpeechTimer, clearStopTimer, updateState]);

  const stop = useCallback(() => {
    const cur = stateRef.current;
    if (cur.kind !== "starting" && cur.kind !== "listening") return;
    const runId = runIdRef.current;
    const interim = interimOf(cur);
    updateState({ kind: "stopping", interim });
    clearStopTimer();
    stopTimerRef.current = window.setTimeout(() => {
      stopTimerRef.current = null;
      if (runIdRef.current !== runId) return;
      runIdRef.current += 1;
      const activeSession = sessionRef.current;
      sessionRef.current = null;
      const remaining = interimOf(stateRef.current).trim();
      if (remaining) {
        committedAnyRef.current = true;
        onCommitRef.current(remaining);
      }
      userAbortedRef.current = true;
      try {
        activeSession?.abort();
      } catch {
        // Ignore abort errors on fallback settle.
      }
      setAnnouncement("Dictation stopped");
      updateState({ kind: "idle" });
    }, STOP_FALLBACK_MS);
    try {
      sessionRef.current?.stop();
    } catch {
      // Fallback timer handles settling when stop() throws.
    }
  }, [clearStopTimer, updateState]);

  const cancel = useCallback(() => {
    const cur = stateRef.current;
    const wasActive = isActiveState(cur);
    runIdRef.current += 1;
    clearStopTimer();
    clearNoSpeechTimer();
    userAbortedRef.current = true;
    const activeSession = sessionRef.current;
    sessionRef.current = null;
    try {
      activeSession?.abort();
    } catch {
      // Ignore abort errors on already-ended recognition.
    }
    if (wasActive) {
      setAnnouncement("Dictation cancelled");
      updateState({ kind: "idle" });
    } else if (cur.kind === "error") {
      updateState({ kind: "idle" });
    }
  }, [clearNoSpeechTimer, clearStopTimer, updateState]);

  const finish = useCallback((): string => {
    const cur = stateRef.current;
    const pending = interimOf(cur).trim();
    const wasActive = isActiveState(cur);
    runIdRef.current += 1;
    clearStopTimer();
    clearNoSpeechTimer();
    userAbortedRef.current = true;
    const activeSession = sessionRef.current;
    sessionRef.current = null;
    try {
      activeSession?.abort();
    } catch {
      // Ignore abort errors on submit flush.
    }
    if (wasActive) {
      setAnnouncement("Dictation stopped");
      updateState({ kind: "idle" });
    }
    return pending;
  }, [clearNoSpeechTimer, clearStopTimer, updateState]);

  const toggle = useCallback(() => {
    const cur = stateRef.current;
    if (cur.kind === "starting" || cur.kind === "listening") {
      stop();
    } else if (cur.kind === "idle" || cur.kind === "error") {
      start();
    }
  }, [start, stop]);

  const dismissError = useCallback(() => {
    clearNoSpeechTimer();
    if (stateRef.current.kind === "error") {
      updateState({ kind: "idle" });
    }
  }, [clearNoSpeechTimer, updateState]);

  const active = isActiveState(state);

  // Flush captured interim safely if the composer becomes disabled while active.
  const prevEnabledRef = useRef(enabled);
  useEffect(() => {
    const wasEnabled = prevEnabledRef.current;
    prevEnabledRef.current = enabled;
    if (wasEnabled && !enabled && isActiveState(stateRef.current)) {
      stop();
    }
  }, [enabled, stop]);

  // Stop when the tab hides so iOS/Safari does not leave the mic wedged.
  useEffect(() => {
    if (!active) return;
    const onVisibility = () => {
      if (document.hidden) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [active, stop]);

  // Capture-phase Escape cancels dictation before focus traps or sheet shortcuts close dialogs.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, cancel]);

  // Abort any live session and clear timers on unmount.
  useEffect(
    () => () => {
      runIdRef.current += 1;
      clearStopTimer();
      clearNoSpeechTimer();
      userAbortedRef.current = true;
      const activeSession = sessionRef.current;
      sessionRef.current = null;
      try {
        activeSession?.abort();
      } catch {
        // Ignore abort errors on unmount.
      }
    },
    [clearNoSpeechTimer, clearStopTimer],
  );

  return {
    state,
    supported,
    active,
    interim: interimOf(state),
    announcement,
    start,
    stop,
    toggle,
    cancel,
    finish,
    dismissError,
  };
}

function MicIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.75" y="2" width="4.5" height="7.25" rx="2.25" />
      <path d="M3.25 7.5a4.75 4.75 0 0 0 9.5 0" />
      <path d="M8 12.25V14.5M5.75 14.5h4.5" />
    </svg>
  );
}

function StopMicIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
      <path d="M3 3l6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** Microphone toggle button for a composer. Renders nothing when speech input is unsupported. */
export function DictateButton({
  dictation,
  disabled,
  className,
}: {
  dictation: DictationHandle;
  disabled?: boolean;
  className?: string;
}) {
  if (!dictation.supported) return null;
  const busy = dictation.state.kind === "starting" || dictation.state.kind === "stopping";
  return (
    <button
      type="button"
      className={`icon-btn dict-btn${className ? ` ${className}` : ""}`}
      aria-pressed={dictation.active}
      aria-label={dictation.active ? "Stop dictation" : "Dictate message"}
      aria-busy={busy || undefined}
      disabled={disabled}
      data-dictate={dictation.state.kind}
      onMouseDown={(e) => e.preventDefault()}
      onClick={dictation.toggle}
    >
      {dictation.active ? <StopMicIcon /> : <MicIcon />}
    </button>
  );
}

/** Live interim transcript bar or error banner, plus a coarse screen-reader status region. */
export function DictationTray({ dictation, className }: { dictation: DictationHandle; className?: string }) {
  const { state, announcement } = dictation;
  const statusNode = (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {announcement}
    </span>
  );

  switch (state.kind) {
    case "starting":
    case "listening":
    case "stopping": {
      const liveText = dictation.interim || (state.kind === "stopping" ? "Finishing…" : "Listening…");
      return (
        <>
          <div className={`dict-tray${className ? ` ${className}` : ""}`} data-dictation-tray={state.kind}>
            <span className="dict-dot" aria-hidden="true" />
            <span className={`dict-text${dictation.interim ? "" : " dict-text--placeholder"}`} aria-live="off">
              {liveText}
            </span>
            <button type="button" className="icon-btn dict-x" onClick={dictation.cancel} aria-label="Cancel dictation">
              <CloseIcon />
            </button>
          </div>
          {statusNode}
        </>
      );
    }
    case "error":
      return (
        <>
          <div
            className={`dict-tray dict-tray--err${className ? ` ${className}` : ""}`}
            data-dictation-tray="error"
            data-dictation-error={state.code}
          >
            <span className="dict-msg" role="alert">
              {state.message}
            </span>
            <button
              type="button"
              className="icon-btn dict-x"
              onClick={dictation.dismissError}
              aria-label="Dismiss voice input error"
            >
              <CloseIcon />
            </button>
          </div>
          {statusNode}
        </>
      );
    case "idle":
    case "unsupported":
      return statusNode;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}
