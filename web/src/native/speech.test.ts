// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import { extractSpeechDelta, INITIAL_SPEECH_CURSOR, type SpeechResultEventLike } from "../control/speech";
import type { Channel } from "./bridge";
import { createNativeSpeechAdapter, hasNativeSpeech, type NativeSpeechBridge, parseNativeSpeechEvent } from "./speech";

interface FakeCall {
  readonly cmd: string;
  readonly args: Record<string, unknown>;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeBridge(opts?: { onStart?: (args: Record<string, unknown>, callIndex: number) => Promise<number> }) {
  const calls: FakeCall[] = [];
  const channels = new Map<number, (message: unknown) => void>();
  let nextChannelId = 1;
  let nextRunId = 100;
  let startCount = 0;

  const bridge: NativeSpeechBridge = {
    channel<T>(onMessage: (message: T) => void): Channel {
      const id = nextChannelId++;
      channels.set(id, (msg) => onMessage(msg as T));
      const ipc = () => `__CHANNEL__:${id}`;
      return { id, toIPC: ipc, toJSON: ipc };
    },
    invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
      calls.push({ cmd, args });
      if (cmd === "plugin:speech|start") {
        const index = startCount++;
        const promise = opts?.onStart ? opts.onStart(args, index) : Promise.resolve(nextRunId++);
        return promise as Promise<T>;
      }
      return Promise.resolve(undefined as T);
    },
  };

  return {
    bridge,
    calls,
    emit(channelId: number, payload: unknown) {
      channels.get(channelId)?.(payload);
    },
    channelIdOfStart(startCallIndex = 0): number {
      const startCalls = calls.filter((c) => c.cmd === "plugin:speech|start");
      const ch = startCalls[startCallIndex]?.args.onEvent as Channel | undefined;
      if (!ch) throw new Error(`missing start call ${startCallIndex}`);
      return ch.id;
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

describe("hasNativeSpeech", () => {
  const validWin = {
    sessionpipeShell: { v: 1, platform: "macos", appVersion: "0.4.1", features: ["tray", "speech"] },
    __TAURI_INTERNALS__: {
      invoke: () => Promise.resolve(),
      transformCallback: () => 1,
    },
  };

  it("returns true for a v1 shell with speech feature and Tauri internals", () => {
    expect(hasNativeSpeech(validWin)).toBe(true);
  });

  it("returns false when speech feature or shell metadata is missing or malformed", () => {
    expect(hasNativeSpeech(undefined)).toBe(false);
    expect(hasNativeSpeech(null)).toBe(false);
    expect(hasNativeSpeech("window")).toBe(false);
    expect(hasNativeSpeech({})).toBe(false);
    expect(
      hasNativeSpeech({
        ...validWin,
        sessionpipeShell: { v: 1, features: ["tray", "signer"] },
      }),
    ).toBe(false);
    expect(
      hasNativeSpeech({
        ...validWin,
        sessionpipeShell: { v: 2, features: ["speech"] },
      }),
    ).toBe(false);
    expect(
      hasNativeSpeech({
        ...validWin,
        sessionpipeShell: { v: 1, features: "speech" },
      }),
    ).toBe(false);
  });

  it("returns false when __TAURI_INTERNALS__ is missing required IPC functions", () => {
    expect(hasNativeSpeech({ sessionpipeShell: validWin.sessionpipeShell })).toBe(false);
    expect(
      hasNativeSpeech({
        sessionpipeShell: validWin.sessionpipeShell,
        __TAURI_INTERNALS__: { invoke: () => Promise.resolve() },
      }),
    ).toBe(false);
    expect(
      hasNativeSpeech({
        sessionpipeShell: validWin.sessionpipeShell,
        __TAURI_INTERNALS__: { transformCallback: () => 1 },
      }),
    ).toBe(false);
  });
});

describe("parseNativeSpeechEvent", () => {
  it("parses all four valid event variants", () => {
    expect(parseNativeSpeechEvent({ kind: "start" })).toEqual({ kind: "start" });
    expect(parseNativeSpeechEvent({ kind: "result", text: "hello", isFinal: false })).toEqual({
      kind: "result",
      text: "hello",
      isFinal: false,
    });
    expect(parseNativeSpeechEvent({ kind: "result", text: "hello world", isFinal: true })).toEqual({
      kind: "result",
      text: "hello world",
      isFinal: true,
    });
    expect(parseNativeSpeechEvent({ kind: "end" })).toEqual({ kind: "end" });
  });

  it("parses known error codes and normalizes unrecognized non-empty error strings to unknown", () => {
    for (const code of [
      "not-allowed",
      "audio-capture",
      "no-speech",
      "network",
      "language-not-supported",
      "unsupported",
      "unknown",
    ] as const) {
      expect(parseNativeSpeechEvent({ kind: "error", code })).toEqual({ kind: "error", code });
    }
    expect(parseNativeSpeechEvent({ kind: "error", code: "some-future-code" })).toEqual({
      kind: "error",
      code: "unknown",
    });
    expect(parseNativeSpeechEvent({ kind: "error", code: "toString" })).toEqual({
      kind: "error",
      code: "unknown",
    });
  });

  it("rejects malformed payloads", () => {
    const bad = [
      null,
      undefined,
      "start",
      42,
      {},
      { kind: "unknown-kind" },
      { kind: "result", text: 123, isFinal: false },
      { kind: "result", text: "hi" },
      { kind: "result", text: "hi", isFinal: "yes" },
      { kind: "error" },
      { kind: "error", code: "" },
      { kind: "error", code: 500 },
    ];
    for (const raw of bad) {
      expect(parseNativeSpeechEvent(raw)).toBeNull();
    }
  });
});

describe("createNativeSpeechAdapter", () => {
  it("returns null when native speech is absent and no bridge is provided", () => {
    expect(createNativeSpeechAdapter({ win: {} })).toBeNull();
  });

  it("streams start, cumulative partials, finals (verified with extractSpeechDelta), stop, and end", async () => {
    const fake = createFakeBridge();
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge });
    expect(adapter).not.toBeNull();

    const onStart = vi.fn();
    const onError = vi.fn();
    const onEnd = vi.fn();
    const events: SpeechResultEventLike[] = [];
    let cursor = INITIAL_SPEECH_CURSOR;
    const deltas: ReturnType<typeof extractSpeechDelta>[] = [];

    const session = adapter!.start(
      { lang: "en-US", continuous: true, interimResults: true },
      {
        onStart,
        onResult(ev) {
          events.push(ev);
          const delta = extractSpeechDelta(ev, cursor);
          cursor = delta.nextCursor;
          deltas.push(delta);
        },
        onError,
        onEnd,
      },
    );

    await flushMicrotasks();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.cmd).toBe("plugin:speech|start");
    expect(fake.calls[0]?.args.lang).toBe("en-US");
    const chId = fake.channelIdOfStart(0);

    fake.emit(chId, { kind: "start" });
    expect(onStart).toHaveBeenCalledTimes(1);

    // Malformed payloads are ignored cleanly.
    fake.emit(chId, { kind: "bogus" });
    fake.emit(chId, null);

    // Utterance 1: cumulative partials then final.
    fake.emit(chId, { kind: "result", text: "check", isFinal: false });
    fake.emit(chId, { kind: "result", text: "check the logs", isFinal: false });
    fake.emit(chId, { kind: "result", text: "check the logs", isFinal: true });

    // Utterance 2 in same session: partial then final.
    fake.emit(chId, { kind: "result", text: "for errors", isFinal: false });
    fake.emit(chId, { kind: "result", text: "for errors", isFinal: true });

    expect(deltas.map((d) => ({ finals: d.finals, interim: d.interim }))).toEqual([
      { finals: [], interim: "check" },
      { finals: [], interim: "check the logs" },
      { finals: ["check the logs"], interim: "" },
      { finals: [], interim: "for errors" },
      { finals: ["for errors"], interim: "" },
    ]);
    expect(events[0]?.resultIndex).toBe(0);
    expect(events[2]?.resultIndex).toBe(0);
    expect(events[3]?.resultIndex).toBe(1);
    expect(events[4]?.resultIndex).toBe(1);

    // stop() invokes plugin:speech|stop once (idempotent on repeat calls).
    session.stop();
    session.stop();
    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|stop")).toEqual([
      { cmd: "plugin:speech|stop", args: { runId: 100 } },
    ]);

    fake.emit(chId, { kind: "end" });
    fake.emit(chId, { kind: "end" });
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // Events after end are ignored.
    fake.emit(chId, { kind: "result", text: "ghost", isFinal: true });
    expect(deltas).toHaveLength(5);
  });

  it("invokes plugin:speech|abort with runId and ignores late channel events", async () => {
    const fake = createFakeBridge();
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;
    const onStart = vi.fn();
    const onResult = vi.fn();
    const onError = vi.fn();
    const onEnd = vi.fn();

    const session = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart, onResult, onError, onEnd },
    );
    await flushMicrotasks();
    const chId = fake.channelIdOfStart(0);

    fake.emit(chId, { kind: "start" });
    expect(onStart).toHaveBeenCalledTimes(1);

    session.abort();
    session.abort();
    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|abort")).toEqual([
      { cmd: "plugin:speech|abort", args: { runId: 100 } },
    ]);

    // Late events after abort must be dropped.
    fake.emit(chId, { kind: "result", text: "late", isFinal: true });
    fake.emit(chId, { kind: "error", code: "network" });
    fake.emit(chId, { kind: "end" });
    expect(onResult).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("forwards plugin:speech|stop once runId resolves when stop() is called before start settles", async () => {
    const startDef = deferred<number>();
    const fake = createFakeBridge({ onStart: () => startDef.promise });
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;
    const onEnd = vi.fn();
    const onResult = vi.fn();

    const session = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: vi.fn(), onResult, onError: vi.fn(), onEnd },
    );
    const chId = fake.channelIdOfStart(0);

    session.stop();
    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|stop")).toEqual([]);

    startDef.resolve(42);
    await flushMicrotasks();

    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|stop")).toEqual([
      { cmd: "plugin:speech|stop", args: { runId: 42 } },
    ]);

    // Trailing final result and end still arrive after pending stop.
    fake.emit(chId, { kind: "result", text: "finished", isFinal: true });
    fake.emit(chId, { kind: "end" });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("drops channel events immediately and forwards plugin:speech|abort when abort() races before start resolves", async () => {
    const startDef = deferred<number>();
    const fake = createFakeBridge({ onStart: () => startDef.promise });
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;
    const onStart = vi.fn();
    const onResult = vi.fn();
    const onError = vi.fn();
    const onEnd = vi.fn();

    const session = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart, onResult, onError, onEnd },
    );
    const chId = fake.channelIdOfStart(0);

    // stop() then abort() before start resolves: abort must win over stop.
    session.stop();
    session.abort();

    // Events arriving before start resolves are dropped immediately.
    fake.emit(chId, { kind: "start" });
    fake.emit(chId, { kind: "result", text: "dropped", isFinal: true });
    fake.emit(chId, { kind: "end" });
    expect(onStart).not.toHaveBeenCalled();
    expect(onResult).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();

    startDef.resolve(77);
    await flushMicrotasks();

    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|stop")).toEqual([]);
    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|abort")).toEqual([
      { cmd: "plugin:speech|abort", args: { runId: 77 } },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports mapped error and ends cleanly when plugin:speech|start rejects", async () => {
    const cases: Array<{ rejection: unknown; expectedCode: string }> = [
      { rejection: "not-allowed", expectedCode: "not-allowed" },
      { rejection: { code: "audio-capture", message: "No mic" }, expectedCode: "audio-capture" },
      { rejection: new Error("unsupported: macOS version too old"), expectedCode: "unsupported" },
      { rejection: new Error("unexpected failure"), expectedCode: "unknown" },
    ];

    for (const c of cases) {
      const fake = createFakeBridge({ onStart: () => Promise.reject(c.rejection) });
      const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;
      const onError = vi.fn();
      const onEnd = vi.fn();

      adapter.start(
        { lang: "en-US", continuous: true, interimResults: true },
        { onStart: vi.fn(), onResult: vi.fn(), onError, onEnd },
      );
      await flushMicrotasks();

      expect(onError).toHaveBeenCalledWith(c.expectedCode);
      expect(onEnd).toHaveBeenCalledTimes(1);
    }
  });

  it("does not emit onError or onEnd when plugin:speech|start rejects after abort()", async () => {
    const startDef = deferred<number>();
    const fake = createFakeBridge({ onStart: () => startDef.promise });
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;
    const onError = vi.fn();
    const onEnd = vi.fn();

    const session = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: vi.fn(), onResult: vi.fn(), onError, onEnd },
    );
    session.abort();
    startDef.reject("not-allowed");
    await flushMicrotasks();

    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("preempts an active native session when a second session starts", async () => {
    const fake = createFakeBridge();
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;

    const firstResult = vi.fn();
    const firstError = vi.fn();
    const firstEnd = vi.fn();
    adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: vi.fn(), onResult: firstResult, onError: firstError, onEnd: firstEnd },
    );
    await flushMicrotasks();
    const firstCh = fake.channelIdOfStart(0);

    const secondStart = vi.fn();
    const secondEnd = vi.fn();
    const second = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: secondStart, onResult: vi.fn(), onError: vi.fn(), onEnd: secondEnd },
    );
    await flushMicrotasks();
    const secondCh = fake.channelIdOfStart(1);

    expect(firstEnd).toHaveBeenCalledTimes(1);
    expect(firstError).not.toHaveBeenCalled();
    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|abort")).toEqual([
      { cmd: "plugin:speech|abort", args: { runId: 100 } },
    ]);

    // Late events from the preempted first session are dropped.
    fake.emit(firstCh, { kind: "result", text: "stale", isFinal: true });
    fake.emit(firstCh, { kind: "end" });
    expect(firstResult).not.toHaveBeenCalled();
    expect(firstEnd).toHaveBeenCalledTimes(1);

    // Second session works normally.
    fake.emit(secondCh, { kind: "start" });
    expect(secondStart).toHaveBeenCalledTimes(1);
    second.abort();
  });

  it("preempts a still-starting session and aborts its runId once resolved", async () => {
    const firstDef = deferred<number>();
    const secondDef = deferred<number>();
    const fake = createFakeBridge({
      onStart: (_args, idx) => (idx === 0 ? firstDef.promise : secondDef.promise),
    });
    const adapter = createNativeSpeechAdapter({ bridge: fake.bridge })!;

    const firstEnd = vi.fn();
    adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: vi.fn(), onResult: vi.fn(), onError: vi.fn(), onEnd: firstEnd },
    );

    const second = adapter.start(
      { lang: "en-US", continuous: true, interimResults: true },
      { onStart: vi.fn(), onResult: vi.fn(), onError: vi.fn(), onEnd: vi.fn() },
    );
    expect(firstEnd).toHaveBeenCalledTimes(1);

    firstDef.resolve(11);
    secondDef.resolve(22);
    await flushMicrotasks();

    expect(fake.calls.filter((c) => c.cmd === "plugin:speech|abort")).toEqual([
      { cmd: "plugin:speech|abort", args: { runId: 11 } },
    ]);
    second.abort();
  });
});
