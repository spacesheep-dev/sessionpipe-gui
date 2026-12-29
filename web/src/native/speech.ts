// SPDX-License-Identifier: Apache-2.0
// Native Tauri speech-to-text boundary adapter (apps/crates/sp-speech).
// Detects the native shell's "speech" capability without importing shell.ts (which pulls
// native chrome CSS), validates channel payloads at the IPC boundary, and translates
// cumulative native utterances into SpeechResultEventLike events for extractSpeechDelta.
import type {
  SpeechAdapter,
  SpeechResultItem,
  SpeechSession,
  SpeechSessionCallbacks,
  SpeechStartOptions,
} from "../control/speech";
import type { Channel } from "./bridge";

export type NativeSpeechErrorCode =
  | "not-allowed"
  | "audio-capture"
  | "no-speech"
  | "network"
  | "language-not-supported"
  | "unsupported"
  | "unknown";

export type NativeSpeechEvent =
  | { readonly kind: "start" }
  | { readonly kind: "result"; readonly text: string; readonly isFinal: boolean }
  | { readonly kind: "error"; readonly code: NativeSpeechErrorCode }
  | { readonly kind: "end" };

export interface NativeSpeechBridge {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  channel<T>(onMessage: (message: T) => void): Channel;
}

export interface NativeSpeechAdapterOptions {
  readonly win?: unknown;
  readonly bridge?: NativeSpeechBridge;
}

type SessionState =
  | { readonly kind: "starting"; readonly pending: "none" | "stop" }
  | { readonly kind: "running"; readonly runId: number; readonly stopping: boolean }
  | { readonly kind: "aborted-before-start" }
  | { readonly kind: "closed" };

interface ActiveNativeSlot {
  preempt(): void;
}

const KNOWN_ERROR_CODES: readonly NativeSpeechErrorCode[] = [
  "not-allowed",
  "audio-capture",
  "no-speech",
  "network",
  "language-not-supported",
  "unsupported",
  "unknown",
];

let activeNativeSlot: ActiveNativeSlot | null = null;
let loadedBridge: NativeSpeechBridge | null = null;
let bridgePromise: Promise<NativeSpeechBridge> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function defaultWindow(): unknown {
  return typeof window !== "undefined" ? window : undefined;
}

function toNativeErrorCode(raw: string): NativeSpeechErrorCode {
  switch (raw) {
    case "not-allowed":
    case "audio-capture":
    case "no-speech":
    case "network":
    case "language-not-supported":
    case "unsupported":
    case "unknown":
      return raw;
    default:
      return "unknown";
  }
}

function matchErrorCodeInText(text: string): NativeSpeechErrorCode {
  const trimmed = text.trim();
  const exact = toNativeErrorCode(trimmed);
  if (exact !== "unknown") return exact;
  for (const code of KNOWN_ERROR_CODES) {
    if (code !== "unknown" && trimmed.includes(code)) return code;
  }
  return "unknown";
}

function parseInvokeErrorCode(err: unknown): NativeSpeechErrorCode {
  if (typeof err === "string") return matchErrorCodeInText(err);
  if (isRecord(err)) {
    if (typeof err.code === "string" && err.code.length > 0) {
      return toNativeErrorCode(err.code);
    }
    if (typeof err.message === "string" && err.message.length > 0) {
      return matchErrorCodeInText(err.message);
    }
  }
  return "unknown";
}

/** Dynamically loads bridge.ts so browsers never fetch native IPC code. */
function loadDefaultBridge(): Promise<NativeSpeechBridge> {
  if (loadedBridge) return Promise.resolve(loadedBridge);
  bridgePromise ??= import("./bridge").then(
    (mod) => {
      loadedBridge = { invoke: mod.invoke, channel: mod.channel };
      return loadedBridge;
    },
    (err) => {
      bridgePromise = null;
      throw err;
    },
  );
  return bridgePromise;
}

/** True when `win` is inside a v1 native shell advertising "speech" with Tauri IPC ready. */
export function hasNativeSpeech(win: unknown = defaultWindow()): boolean {
  if (!isRecord(win)) return false;
  const shell = win.sessionpipeShell;
  if (!isRecord(shell) || shell.v !== 1 || !Array.isArray(shell.features)) return false;
  if (!shell.features.includes("speech")) return false;
  const internals = win.__TAURI_INTERNALS__;
  if (!isRecord(internals)) return false;
  return typeof internals.invoke === "function" && typeof internals.transformCallback === "function";
}

/** Validates an untrusted channel message from `plugin:speech|start`. */
export function parseNativeSpeechEvent(raw: unknown): NativeSpeechEvent | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") return null;
  switch (raw.kind) {
    case "start":
      return { kind: "start" };
    case "end":
      return { kind: "end" };
    case "result":
      if (typeof raw.text !== "string" || typeof raw.isFinal !== "boolean") return null;
      return { kind: "result", text: raw.text, isFinal: raw.isFinal };
    case "error":
      if (typeof raw.code !== "string" || raw.code.length === 0) return null;
      return { kind: "error", code: toNativeErrorCode(raw.code) };
    default:
      return null;
  }
}

/** Creates a SpeechAdapter backed by Tauri's `plugin:speech`, or null outside native shells. */
export function createNativeSpeechAdapter(opts?: NativeSpeechAdapterOptions): SpeechAdapter | null {
  const explicitBridge = opts?.bridge;
  if (!explicitBridge && !hasNativeSpeech(opts?.win)) return null;

  // Warm the dynamic bridge chunk so start() usually runs synchronously on click.
  if (!explicitBridge) {
    void loadDefaultBridge().catch(() => {});
  }

  return {
    start(startOpts: SpeechStartOptions, cb: SpeechSessionCallbacks): SpeechSession {
      if (activeNativeSlot) {
        const previous = activeNativeSlot;
        activeNativeSlot = null;
        previous.preempt();
      }

      let state: SessionState = { kind: "starting", pending: "none" };
      let activeBridge: NativeSpeechBridge | null = explicitBridge ?? loadedBridge;
      const finals: SpeechResultItem[] = [];

      const clearSlot = () => {
        if (activeNativeSlot === slot) activeNativeSlot = null;
      };

      const failStart = (err: unknown) => {
        if (state.kind !== "starting") return;
        state = { kind: "closed" };
        clearSlot();
        cb.onError(parseInvokeErrorCode(err));
        cb.onEnd();
      };

      const handleEvent = (raw: unknown) => {
        if (state.kind === "aborted-before-start" || state.kind === "closed") return;
        const ev = parseNativeSpeechEvent(raw);
        if (!ev) return;

        switch (ev.kind) {
          case "start":
            cb.onStart();
            return;
          case "result": {
            if (ev.isFinal) {
              const resultIndex = finals.length;
              finals.push({ isFinal: true, transcript: ev.text });
              cb.onResult({ resultIndex, results: [...finals] });
            } else {
              const resultIndex = finals.length;
              cb.onResult({
                resultIndex,
                results: [...finals, { isFinal: false, transcript: ev.text }],
              });
            }
            return;
          }
          case "error":
            cb.onError(ev.code);
            return;
          case "end":
            state = { kind: "closed" };
            clearSlot();
            cb.onEnd();
            return;
          default: {
            const _exhaustive: never = ev;
            return _exhaustive;
          }
        }
      };

      const abortSession = (notifyEnd: boolean) => {
        switch (state.kind) {
          case "starting":
            state = { kind: "aborted-before-start" };
            clearSlot();
            if (notifyEnd) cb.onEnd();
            return;
          case "running": {
            const { runId } = state;
            state = { kind: "closed" };
            clearSlot();
            void activeBridge?.invoke<void>("plugin:speech|abort", { runId }).catch(() => {});
            if (notifyEnd) cb.onEnd();
            return;
          }
          case "aborted-before-start":
          case "closed":
            return;
          default: {
            const _exhaustive: never = state;
            return _exhaustive;
          }
        }
      };

      const slot: ActiveNativeSlot = {
        preempt() {
          abortSession(true);
        },
      };
      activeNativeSlot = slot;

      const startWithBridge = (bridge: NativeSpeechBridge) => {
        if (state.kind !== "starting") return;
        activeBridge = bridge;
        let startPromise: Promise<number>;
        try {
          const onEvent = bridge.channel<unknown>(handleEvent);
          startPromise = bridge.invoke<number>("plugin:speech|start", {
            lang: startOpts.lang,
            onEvent,
          });
        } catch (err) {
          failStart(err);
          return;
        }

        void startPromise.then(
          (runId) => {
            const validId = typeof runId === "number" && Number.isFinite(runId);
            switch (state.kind) {
              case "starting": {
                if (!validId) {
                  failStart("unknown");
                  return;
                }
                const wantsStop = state.pending === "stop";
                state = { kind: "running", runId, stopping: wantsStop };
                if (wantsStop) {
                  void bridge.invoke<void>("plugin:speech|stop", { runId }).catch(() => {});
                }
                return;
              }
              case "aborted-before-start":
                state = { kind: "closed" };
                if (validId) {
                  void bridge.invoke<void>("plugin:speech|abort", { runId }).catch(() => {});
                }
                return;
              case "running":
              case "closed":
                return;
              default: {
                const _exhaustive: never = state;
                return _exhaustive;
              }
            }
          },
          (err: unknown) => {
            switch (state.kind) {
              case "starting":
                failStart(err);
                return;
              case "aborted-before-start":
                state = { kind: "closed" };
                return;
              case "running":
              case "closed":
                return;
              default: {
                const _exhaustive: never = state;
                return _exhaustive;
              }
            }
          },
        );
      };

      if (activeBridge) {
        startWithBridge(activeBridge);
      } else {
        void loadDefaultBridge().then(
          (bridge) => {
            if (state.kind === "aborted-before-start") {
              state = { kind: "closed" };
              return;
            }
            startWithBridge(bridge);
          },
          (err: unknown) => {
            if (state.kind === "aborted-before-start") {
              state = { kind: "closed" };
              return;
            }
            failStart(err);
          },
        );
      }

      return {
        stop() {
          switch (state.kind) {
            case "starting":
              state = { kind: "starting", pending: "stop" };
              return;
            case "running":
              if (state.stopping) return;
              state = { kind: "running", runId: state.runId, stopping: true };
              void activeBridge?.invoke<void>("plugin:speech|stop", { runId: state.runId }).catch(() => {});
              return;
            case "aborted-before-start":
            case "closed":
              return;
            default: {
              const _exhaustive: never = state;
              return _exhaustive;
            }
          }
        },
        abort() {
          abortSession(false);
        },
      };
    },
  };
}
