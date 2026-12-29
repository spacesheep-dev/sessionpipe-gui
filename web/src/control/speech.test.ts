// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import {
  createBrowserSpeechAdapter,
  detectSpeechSupport,
  extractSpeechDelta,
  INITIAL_SPEECH_CURSOR,
  mapSpeechError,
  mergeTranscript,
  type SpeechResultEventLike,
} from "./speech";

class FakeRecognition {
  static instances: FakeRecognition[] = [];
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  started = 0;
  stopped = 0;
  aborted = 0;

  constructor() {
    FakeRecognition.instances.push(this);
  }

  start() {
    this.started += 1;
  }

  stop() {
    this.stopped += 1;
  }

  abort() {
    this.aborted += 1;
  }
}

describe("detectSpeechSupport", () => {
  it("returns false for missing or non-object windows", () => {
    expect(detectSpeechSupport(undefined)).toBe(false);
    expect(detectSpeechSupport(null)).toBe(false);
    expect(detectSpeechSupport({})).toBe(false);
  });

  it("detects standard and webkit constructors in secure contexts", () => {
    expect(detectSpeechSupport({ isSecureContext: true, SpeechRecognition: FakeRecognition })).toBe(true);
    expect(detectSpeechSupport({ isSecureContext: true, webkitSpeechRecognition: FakeRecognition })).toBe(true);
    expect(detectSpeechSupport({ webkitSpeechRecognition: FakeRecognition })).toBe(true);
  });

  it("rejects insecure contexts and non-function globals", () => {
    expect(detectSpeechSupport({ isSecureContext: false, SpeechRecognition: FakeRecognition })).toBe(false);
    expect(detectSpeechSupport({ isSecureContext: true, SpeechRecognition: "not-a-ctor" })).toBe(false);
  });
});

describe("extractSpeechDelta", () => {
  it("keeps interim text without advancing committedIndex", () => {
    const event: SpeechResultEventLike = {
      resultIndex: 0,
      results: [{ isFinal: false, transcript: "  check the logs " }],
    };
    const delta = extractSpeechDelta(event, INITIAL_SPEECH_CURSOR);
    expect(delta.finals).toEqual([]);
    expect(delta.interim).toBe("check the logs");
    expect(delta.nextCursor).toEqual(INITIAL_SPEECH_CURSOR);
  });

  it("commits new finals and joins remaining interims", () => {
    const event: SpeechResultEventLike = {
      resultIndex: 0,
      results: [
        { isFinal: true, transcript: "Fix the bug" },
        { isFinal: false, transcript: "in auth" },
        { isFinal: false, transcript: "right now" },
      ],
    };
    const delta = extractSpeechDelta(event, INITIAL_SPEECH_CURSOR);
    expect(delta.finals).toEqual(["Fix the bug"]);
    expect(delta.interim).toBe("in auth right now");
    expect(delta.nextCursor).toEqual({ committedIndex: 1, lastFinalNormalized: "fix the bug" });
  });

  it("never re-commits indices below cursor.committedIndex when resultIndex resets to 0", () => {
    const first = extractSpeechDelta(
      {
        resultIndex: 0,
        results: [{ isFinal: true, transcript: "First sentence." }],
      },
      INITIAL_SPEECH_CURSOR,
    );
    const replay = extractSpeechDelta(
      {
        resultIndex: 0,
        results: [
          { isFinal: true, transcript: "First sentence." },
          { isFinal: true, transcript: "Second sentence." },
        ],
      },
      first.nextCursor,
    );
    expect(replay.finals).toEqual(["Second sentence."]);
    expect(replay.nextCursor).toEqual({ committedIndex: 2, lastFinalNormalized: "second sentence." });
  });

  it("drops duplicate consecutive final segments across whitespace and casing differences", () => {
    const first = extractSpeechDelta(
      {
        resultIndex: 0,
        results: [{ isFinal: true, transcript: "hello world" }],
      },
      INITIAL_SPEECH_CURSOR,
    );
    const dup = extractSpeechDelta(
      {
        resultIndex: 1,
        results: [
          { isFinal: true, transcript: "hello world" },
          { isFinal: true, transcript: "  Hello   World  " },
        ],
      },
      first.nextCursor,
    );
    expect(dup.finals).toEqual([]);
    expect(dup.nextCursor).toEqual({ committedIndex: 2, lastFinalNormalized: "hello world" });

    const next = extractSpeechDelta(
      {
        resultIndex: 2,
        results: [
          { isFinal: true, transcript: "hello world" },
          { isFinal: true, transcript: "  Hello   World  " },
          { isFinal: true, transcript: "next line" },
        ],
      },
      dup.nextCursor,
    );
    expect(next.finals).toEqual(["next line"]);
    expect(next.nextCursor).toEqual({ committedIndex: 3, lastFinalNormalized: "next line" });
  });

  it("skips empty final segments without clearing lastFinalNormalized", () => {
    const first = extractSpeechDelta(
      {
        resultIndex: 0,
        results: [{ isFinal: true, transcript: "keep" }],
      },
      INITIAL_SPEECH_CURSOR,
    );
    const blank = extractSpeechDelta(
      {
        resultIndex: 1,
        results: [
          { isFinal: true, transcript: "keep" },
          { isFinal: true, transcript: "   " },
        ],
      },
      first.nextCursor,
    );
    expect(blank.finals).toEqual([]);
    expect(blank.nextCursor).toEqual({ committedIndex: 2, lastFinalNormalized: "keep" });
  });
});

describe("mergeTranscript", () => {
  it("leaves draft untouched for empty or whitespace chunks", () => {
    expect(mergeTranscript("existing", "")).toBe("existing");
    expect(mergeTranscript("existing", "   \n\t ")).toBe("existing");
  });

  it("trims chunk into an empty draft", () => {
    expect(mergeTranscript("", "  hello world  ")).toBe("hello world");
  });

  it("inserts a single space between ordinary words", () => {
    expect(mergeTranscript("hello", "world")).toBe("hello world");
  });

  it("concatenates directly after trailing whitespace or opening brackets and quotes", () => {
    expect(mergeTranscript("hello ", "world")).toBe("hello world");
    expect(mergeTranscript("line 1\n", "line 2")).toBe("line 1\nline 2");
    expect(mergeTranscript("(", "inside")).toBe("(inside");
    expect(mergeTranscript("[", "item")).toBe("[item");
    expect(mergeTranscript("{", "key")).toBe("{key");
    expect(mergeTranscript('"', "quoted")).toBe('"quoted');
    expect(mergeTranscript("'", "quoted")).toBe("'quoted");
    expect(mergeTranscript("\u201c", "smart")).toBe("\u201csmart");
  });

  it("concatenates directly before closing punctuation", () => {
    expect(mergeTranscript("hello", ", world")).toBe("hello, world");
    expect(mergeTranscript("done", ".")).toBe("done.");
    expect(mergeTranscript("really", "?! ")).toBe("really?!");
    expect(mergeTranscript("(inside", ")")).toBe("(inside)");
    expect(mergeTranscript("list", ": one")).toBe("list: one");
  });

  it("concatenates adjacent CJK characters without inserting a space", () => {
    expect(mergeTranscript("今日は", "いい天気")).toBe("今日はいい天気");
    expect(mergeTranscript("测试", "结果")).toBe("测试结果");
    expect(mergeTranscript("Check", "ログ")).toBe("Check ログ");
  });

  it("clamps merged text to opts.maxLength when provided", () => {
    expect(mergeTranscript("hello", "world", { maxLength: 8 })).toBe("hello wo");
    expect(mergeTranscript("", "abcdef", { maxLength: 4 })).toBe("abcd");
  });
});

describe("mapSpeechError", () => {
  it("returns null for user-initiated aborts and no-speech after prior commits", () => {
    expect(mapSpeechError("aborted", { committedAny: false, userAborted: true })).toBeNull();
    expect(mapSpeechError("no-speech", { committedAny: true, userAborted: false })).toBeNull();
  });

  it("maps known speech errors to clear messages and recoverability", () => {
    expect(mapSpeechError("not-allowed", { committedAny: false, userAborted: false })).toEqual({
      code: "not-allowed",
      message: "Microphone access is blocked. Allow it in your browser settings.",
      recoverable: false,
    });
    expect(mapSpeechError("service-not-allowed", { committedAny: false, userAborted: false })).toEqual({
      code: "not-allowed",
      message: "Microphone access is blocked. Allow it in your browser settings.",
      recoverable: false,
    });
    expect(mapSpeechError("audio-capture", { committedAny: false, userAborted: false })).toEqual({
      code: "audio-capture",
      message: "No microphone found.",
      recoverable: false,
    });
    expect(mapSpeechError("network", { committedAny: false, userAborted: false })).toEqual({
      code: "network",
      message: "Voice input couldn't reach the browser's speech service.",
      recoverable: true,
    });
    expect(mapSpeechError("no-speech", { committedAny: false, userAborted: false })).toEqual({
      code: "no-speech",
      message: "No speech heard.",
      recoverable: true,
    });
    expect(mapSpeechError("language-not-supported", { committedAny: false, userAborted: false })).toEqual({
      code: "language-not-supported",
      message: "Voice input isn't available for this language.",
      recoverable: false,
    });
  });

  it("falls back to unknown for unexpected errors and non-user aborts", () => {
    expect(mapSpeechError("aborted", { committedAny: false, userAborted: false })).toEqual({
      code: "unknown",
      message: "Voice input stopped unexpectedly.",
      recoverable: true,
    });
    expect(mapSpeechError("bad-grammar", { committedAny: false, userAborted: false })).toEqual({
      code: "unknown",
      message: "Voice input stopped unexpectedly.",
      recoverable: true,
    });
  });
});

describe("createBrowserSpeechAdapter", () => {
  it("returns null when unsupported or insecure", () => {
    expect(createBrowserSpeechAdapter({})).toBeNull();
    expect(createBrowserSpeechAdapter({ isSecureContext: false, SpeechRecognition: FakeRecognition })).toBeNull();
  });

  it("falls back to webkitSpeechRecognition, configures recognition, and parses browser events", () => {
    FakeRecognition.instances = [];
    const adapter = createBrowserSpeechAdapter({ isSecureContext: true, webkitSpeechRecognition: FakeRecognition });
    expect(adapter).not.toBeNull();

    const onStart = vi.fn();
    const onResult = vi.fn();
    const onError = vi.fn();
    const onEnd = vi.fn();

    const session = adapter!.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart, onResult, onError, onEnd },
    );

    const rec = FakeRecognition.instances[0]!;
    expect(rec.lang).toBe("en-US");
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);
    expect(rec.maxAlternatives).toBe(1);
    expect(rec.started).toBe(1);

    rec.onstart?.();
    expect(onStart).toHaveBeenCalledTimes(1);

    rec.onresult?.({
      resultIndex: 0,
      results: {
        length: 2,
        0: { isFinal: true, 0: { transcript: "deploy" } },
        1: { isFinal: false, 0: { transcript: "now" } },
      },
    });
    expect(onResult).toHaveBeenCalledWith({
      resultIndex: 0,
      results: [
        { isFinal: true, transcript: "deploy" },
        { isFinal: false, transcript: "now" },
      ],
    });

    rec.onerror?.({ error: "network" });
    expect(onError).toHaveBeenCalledWith("network");

    session.stop();
    expect(rec.stopped).toBe(1);

    rec.onend?.();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("aborts a previously active browser session when a second session starts", () => {
    FakeRecognition.instances = [];
    const adapter = createBrowserSpeechAdapter({ isSecureContext: true, SpeechRecognition: FakeRecognition })!;

    const firstEnd = vi.fn();
    const firstError = vi.fn();
    adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: vi.fn(), onResult: vi.fn(), onError: firstError, onEnd: firstEnd },
    );

    const secondStart = vi.fn();
    const second = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: secondStart, onResult: vi.fn(), onError: vi.fn(), onEnd: vi.fn() },
    );

    expect(FakeRecognition.instances).toHaveLength(2);
    expect(FakeRecognition.instances[0]!.aborted).toBe(1);
    expect(firstEnd).toHaveBeenCalledTimes(1);
    expect(firstError).not.toHaveBeenCalled();

    FakeRecognition.instances[1]!.onstart?.();
    expect(secondStart).toHaveBeenCalledTimes(1);

    second.abort();
    expect(FakeRecognition.instances[1]!.aborted).toBe(1);
    // Late events after abort must be ignored.
    FakeRecognition.instances[1]!.onstart?.();
    expect(secondStart).toHaveBeenCalledTimes(1);
  });
});
