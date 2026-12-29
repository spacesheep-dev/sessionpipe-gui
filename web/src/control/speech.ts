// SPDX-License-Identifier: Apache-2.0
// Pure speech-to-text helpers and the Web Speech API boundary adapter.
// All untyped browser objects are validated at this boundary so the React hook
// and UI only consume typed, discriminated state.

export type DictationErrorCode =
  | "not-allowed"
  | "audio-capture"
  | "network"
  | "no-speech"
  | "language-not-supported"
  | "unknown";

export type DictationState =
  | { readonly kind: "unsupported" }
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "listening"; readonly interim: string; readonly committedAny: boolean }
  | { readonly kind: "stopping"; readonly interim: string }
  | {
      readonly kind: "error";
      readonly code: DictationErrorCode;
      readonly message: string;
      readonly recoverable: boolean;
    };

export interface SpeechResultItem {
  readonly isFinal: boolean;
  readonly transcript: string;
}

export interface SpeechResultEventLike {
  readonly resultIndex: number;
  readonly results: readonly SpeechResultItem[];
}

export interface SpeechSessionCallbacks {
  onStart(): void;
  onResult(event: SpeechResultEventLike): void;
  onError(error: string): void;
  onEnd(): void;
}

export interface SpeechSession {
  stop(): void;
  abort(): void;
}

export interface SpeechStartOptions {
  readonly lang: string;
  readonly continuous: boolean;
  readonly interimResults: boolean;
}

export interface SpeechAdapter {
  start(opts: SpeechStartOptions, cb: SpeechSessionCallbacks): SpeechSession;
}

export interface SpeechCursor {
  readonly committedIndex: number;
  readonly lastFinalNormalized: string;
}

export const INITIAL_SPEECH_CURSOR: SpeechCursor = {
  committedIndex: 0,
  lastFinalNormalized: "",
};

export interface SpeechDelta {
  readonly finals: readonly string[];
  readonly interim: string;
  readonly nextCursor: SpeechCursor;
}

export interface MappedSpeechError {
  readonly code: DictationErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
}

interface BrowserRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type UnknownCtor = new () => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isConstructor(value: unknown): value is UnknownCtor {
  return typeof value === "function";
}

function isBrowserRecognition(value: unknown): value is BrowserRecognition {
  return (
    isRecord(value) &&
    typeof value.start === "function" &&
    typeof value.stop === "function" &&
    typeof value.abort === "function"
  );
}

function resolveRecognitionCtor(win: unknown): UnknownCtor | null {
  if (!isRecord(win)) return null;
  if (win.isSecureContext === false) return null;
  if (isConstructor(win.SpeechRecognition)) return win.SpeechRecognition;
  if (isConstructor(win.webkitSpeechRecognition)) return win.webkitSpeechRecognition;
  return null;
}

function parseResultEvent(event: unknown): SpeechResultEventLike | null {
  if (!isRecord(event)) return null;
  const rawResults = event.results;
  if (!isRecord(rawResults) || typeof rawResults.length !== "number" || rawResults.length < 0) {
    return null;
  }
  const resultIndex =
    typeof event.resultIndex === "number" && Number.isFinite(event.resultIndex) && event.resultIndex >= 0
      ? Math.floor(event.resultIndex)
      : 0;
  const items: SpeechResultItem[] = [];
  for (let i = 0; i < rawResults.length; i++) {
    const rawItem = rawResults[String(i)];
    if (!isRecord(rawItem)) {
      items.push({ isFinal: false, transcript: "" });
      continue;
    }
    const isFinal = rawItem.isFinal === true;
    const alt0 = rawItem["0"];
    const transcript =
      isRecord(alt0) && typeof alt0.transcript === "string"
        ? alt0.transcript
        : typeof rawItem.transcript === "string"
          ? rawItem.transcript
          : "";
    items.push({ isFinal, transcript });
  }
  return { resultIndex, results: items };
}

function parseErrorCode(event: unknown): string {
  if (isRecord(event) && typeof event.error === "string") return event.error;
  return "unknown";
}

function defaultWindow(): unknown {
  return typeof window !== "undefined" ? window : undefined;
}

/** True when `win` is in a secure context and exposes SpeechRecognition or webkitSpeechRecognition. */
export function detectSpeechSupport(win: unknown = defaultWindow()): boolean {
  return resolveRecognitionCtor(win) !== null;
}

interface ActiveSlot {
  preempt(): void;
}

let activeBrowserSlot: ActiveSlot | null = null;

/** Wraps the browser's Web Speech API constructor, ensuring only one active session at a time. */
export function createBrowserSpeechAdapter(win: unknown = defaultWindow()): SpeechAdapter | null {
  const Ctor = resolveRecognitionCtor(win);
  if (!Ctor) return null;

  return {
    start(opts, cb) {
      if (activeBrowserSlot) {
        const previous = activeBrowserSlot;
        activeBrowserSlot = null;
        previous.preempt();
      }

      const instance = new Ctor();
      if (!isBrowserRecognition(instance)) {
        throw new Error("SpeechRecognition instance is missing start/stop/abort");
      }

      instance.lang = opts.lang;
      instance.continuous = opts.continuous;
      instance.interimResults = opts.interimResults;
      instance.maxAlternatives = 1;

      let ended = false;
      const detach = () => {
        instance.onstart = null;
        instance.onresult = null;
        instance.onerror = null;
        instance.onend = null;
      };

      const slot: ActiveSlot = {
        preempt() {
          if (ended) return;
          ended = true;
          detach();
          try {
            instance.abort();
          } catch {
            // Browser may throw if the recognition was never started.
          }
          cb.onEnd();
        },
      };

      instance.onstart = () => {
        if (ended) return;
        cb.onStart();
      };

      instance.onresult = (rawEvent: unknown) => {
        if (ended) return;
        const parsed = parseResultEvent(rawEvent);
        if (parsed) cb.onResult(parsed);
      };

      instance.onerror = (rawEvent: unknown) => {
        if (ended) return;
        cb.onError(parseErrorCode(rawEvent));
      };

      instance.onend = () => {
        if (ended) return;
        ended = true;
        if (activeBrowserSlot === slot) activeBrowserSlot = null;
        detach();
        cb.onEnd();
      };

      activeBrowserSlot = slot;
      try {
        // Must run synchronously inside the click handler so iOS Safari keeps user-gesture attribution.
        instance.start();
      } catch (err) {
        ended = true;
        if (activeBrowserSlot === slot) activeBrowserSlot = null;
        detach();
        throw err;
      }

      return {
        stop() {
          if (ended) return;
          try {
            instance.stop();
          } catch {
            // Ignore InvalidStateError if already stopping/ended.
          }
        },
        abort() {
          if (ended) return;
          ended = true;
          if (activeBrowserSlot === slot) activeBrowserSlot = null;
          detach();
          try {
            instance.abort();
          } catch {
            // Ignore InvalidStateError if already ended.
          }
        },
      };
    },
  };
}

function normalizeSegment(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Extracts newly finalized segments and current interim text without re-committing prior indices. */
export function extractSpeechDelta(event: SpeechResultEventLike, cursor: SpeechCursor): SpeechDelta {
  const start = Math.max(event.resultIndex, cursor.committedIndex);
  let committedIndex = cursor.committedIndex;
  let lastFinalNormalized = cursor.lastFinalNormalized;
  const finals: string[] = [];

  for (let i = start; i < event.results.length; i++) {
    const item = event.results[i];
    if (!item?.isFinal) break;
    committedIndex = i + 1;
    const trimmed = item.transcript.trim();
    if (!trimmed) continue;
    const normalized = normalizeSegment(trimmed);
    if (normalized === lastFinalNormalized) continue;
    finals.push(trimmed);
    lastFinalNormalized = normalized;
  }

  const interimParts: string[] = [];
  for (let i = committedIndex; i < event.results.length; i++) {
    const item = event.results[i];
    if (!item || item.isFinal) continue;
    const trimmed = item.transcript.trim();
    if (trimmed) interimParts.push(trimmed);
  }

  return {
    finals,
    interim: interimParts.join(" ").trim(),
    nextCursor: { committedIndex, lastFinalNormalized },
  };
}

const TRAILING_OPEN = /[\s([{"'\u201c]$/u;
const LEADING_CLOSE = /^[.,!?;:)\]}]/u;
const TRAILING_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;
const LEADING_CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Appends a dictated chunk onto an existing draft with spacing appropriate for punctuation and CJK. */
export function mergeTranscript(draft: string, chunk: string, opts?: { readonly maxLength?: number }): string {
  const clean = chunk.trim();
  if (!clean) return draft;

  let merged: string;
  if (draft.length === 0) {
    merged = clean;
  } else if (
    TRAILING_OPEN.test(draft) ||
    LEADING_CLOSE.test(clean) ||
    (TRAILING_CJK.test(draft) && LEADING_CJK.test(clean))
  ) {
    merged = `${draft}${clean}`;
  } else {
    merged = `${draft} ${clean}`;
  }

  if (opts?.maxLength !== undefined && merged.length > opts.maxLength) {
    return merged.slice(0, Math.max(0, opts.maxLength));
  }
  return merged;
}

/** Maps a raw Web Speech API error code into user-facing copy, or null when the event should settle quietly. */
export function mapSpeechError(
  rawError: string,
  opts: { readonly committedAny: boolean; readonly userAborted: boolean },
): MappedSpeechError | null {
  if (rawError === "aborted" && opts.userAborted) return null;
  if (rawError === "no-speech" && opts.committedAny) return null;

  switch (rawError) {
    case "not-allowed":
    case "service-not-allowed":
      return {
        code: "not-allowed",
        message: "Microphone access is blocked. Allow it in your browser settings.",
        recoverable: false,
      };
    case "audio-capture":
      return {
        code: "audio-capture",
        message: "No microphone found.",
        recoverable: false,
      };
    case "network":
      return {
        code: "network",
        message: "Voice input couldn't reach the browser's speech service.",
        recoverable: true,
      };
    case "no-speech":
      return {
        code: "no-speech",
        message: "No speech heard.",
        recoverable: true,
      };
    case "language-not-supported":
      return {
        code: "language-not-supported",
        message: "Voice input isn't available for this language.",
        recoverable: false,
      };
    default:
      return {
        code: "unknown",
        message: "Voice input stopped unexpectedly.",
        recoverable: true,
      };
  }
}
