// SPDX-License-Identifier: Apache-2.0
import "./test-env";
import { describe, expect, it, vi } from "vitest";
import { followInsets, keepLooking, LOOK_MS, parseShell, safePath, useLocalReceiver } from "./shell";

vi.mock("../lib/router", () => ({ navigate: vi.fn(), back: vi.fn() }));
// The navigate event's way in (it reads the router and the panel when it loads).
vi.mock("../lib/split", () => ({ openAsked: vi.fn() }));
const invoke = vi.fn();
vi.mock("./bridge", () => ({ invoke: (...a: unknown[]) => invoke(...a), listen: vi.fn(), channel: vi.fn() }));

const ok = {
  v: 1,
  platform: "macos",
  appVersion: "0.3.0",
  features: ["tray", "vibrancy", "teleport"],
  receiver: { id: "abcdefghij", name: "This Mac", origin: "http://127.0.0.1:7815", local: true },
  rxBase: "rx://localhost/abcdefghij",
};

describe("parseShell", () => {
  it("reads a v1 flag and drops unknown features", () => {
    expect(parseShell(ok)).toEqual({ ...ok, features: ["tray", "vibrancy"] });
  });
  it("absent or malformed is no shell", () => {
    for (const raw of [undefined, null, "macos", 1, [], {}, { platform: "macos" }]) expect(parseShell(raw)).toBeNull();
    expect(parseShell({ ...ok, platform: "beos" })).toBeNull();
  });
  it("another version is no shell", () => {
    expect(parseShell({ ...ok, v: 2 })).toBeNull();
    expect(parseShell({ ...ok, v: "1" })).toBeNull();
  });
  it("no receiver: receiver and rxBase are null", () => {
    expect(parseShell({ ...ok, receiver: null, rxBase: null })).toMatchObject({ receiver: null, rxBase: null });
    // A base without a receiver is meaningless.
    expect(parseShell({ ...ok, receiver: null })).toMatchObject({ receiver: null, rxBase: null });
    expect(parseShell({ ...ok, receiver: { name: "x" } })).toMatchObject({ receiver: null });
  });
  it("a spacesheep account is a receiver with a kind, its email and its state; a receiver has none of them", () => {
    const acct = { id: "a".repeat(52), name: "me@example.com", origin: "https://spacesheep.dev", local: false };
    const flag = { ...ok, platform: "ios", features: ["signer", "account", "account-needs"] };
    expect(
      parseShell({ ...flag, receiver: { ...acct, kind: "spacesheep", email: "me@example.com", state: "ok" } }),
    ).toMatchObject({
      features: ["signer", "account", "account-needs"],
      receiver: { ...acct, kind: "spacesheep", email: "me@example.com", state: "ok" },
    });
    // A receiver's row is what it was, field for field: a kind it does not have is not made up,
    // and one this page does not know is not passed on.
    expect(parseShell(ok)?.receiver).toEqual(ok.receiver);
    expect(parseShell({ ...flag, receiver: { ...acct, kind: "other", email: "x@example.com" } })?.receiver).toEqual(
      acct,
    );
  });
  it("knows the Android app", () => {
    expect(parseShell({ v: 1, platform: "android" })?.platform).toBe("android");
  });
  it("knows the phones' haptics", () => {
    expect(parseShell({ v: 1, platform: "ios", features: ["haptics", "rumble"] })?.features).toEqual(["haptics"]);
  });
  it("knows the phones' scanner", () => {
    expect(parseShell({ v: 1, platform: "android", features: ["scanner", "camera"] })?.features).toEqual(["scanner"]);
  });
  it("knows native speech", () => {
    expect(parseShell({ v: 1, platform: "macos", features: ["speech", "voice"] })?.features).toEqual(["speech"]);
  });
  it("tolerates missing optional fields", () => {
    expect(parseShell({ v: 1, platform: "ios" })).toEqual({
      v: 1,
      platform: "ios",
      appVersion: "",
      features: [],
      receiver: null,
      rxBase: null,
    });
    expect(parseShell({ ...ok, receiver: { id: "r1", origin: "http://x" } })?.receiver).toEqual({
      id: "r1",
      name: "r1",
      origin: "http://x",
      local: false,
    });
  });
});

describe("safePath", () => {
  it("accepts in-app paths only", () => {
    expect(safePath("/inbox")).toBe("/inbox");
    expect(safePath("/s/claude/abc?agent=x")).toBe("/s/claude/abc?agent=x");
    for (const bad of ["//evil.example/x", "https://x", "inbox", "/a\\b", "/a\nb", "", 3, null])
      expect(safePath(bad)).toBeNull();
  });
});

describe("useLocalReceiver", () => {
  it("selects a receiver already running on this machine instead of the welcome", async () => {
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "rx_discover" ? { local: { id: "abcdefghij" } } : undefined,
    );
    expect(await useLocalReceiver()).toBe(true);
    expect(invoke.mock.calls).toEqual([["rx_discover"], ["rx_select", { id: "abcdefghij" }]]);
  });
  it("none found, or the shell can't say: the welcome", async () => {
    invoke.mockReset();
    invoke.mockResolvedValueOnce({ local: null });
    expect(await useLocalReceiver()).toBe(false);
    invoke.mockRejectedValueOnce(new Error("no shell"));
    expect(await useLocalReceiver()).toBe(false);
    expect(invoke.mock.calls.every(([cmd]) => cmd === "rx_discover")).toBe(true);
  });
});

describe("keepLooking: the welcome while this machine's service is still coming up", () => {
  it("selects the receiver the first time it answers, then stops looking", async () => {
    vi.useFakeTimers();
    invoke.mockReset();
    let looks = 0;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "rx_discover") return undefined;
      looks += 1;
      return { local: looks >= 3 ? { id: "abcdefghij" } : null };
    });
    try {
      const stop = keepLooking();
      await vi.advanceTimersByTimeAsync(LOOK_MS * 3);
      expect(invoke.mock.calls.filter(([c]) => c === "rx_select")).toEqual([["rx_select", { id: "abcdefghij" }]]);
      await vi.advanceTimersByTimeAsync(LOOK_MS * 5);
      expect(looks).toBe(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps looking past the two minutes a start waits, and stops when asked", async () => {
    vi.useFakeTimers();
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) => (cmd === "rx_discover" ? { local: null } : undefined));
    try {
      const stop = keepLooking();
      await vi.advanceTimersByTimeAsync(130_000);
      const looks = invoke.mock.calls.length;
      expect(looks).toBeGreaterThanOrEqual(60);
      expect(invoke.mock.calls.every(([c]) => c === "rx_discover")).toBe(true);
      stop();
      await vi.advanceTimersByTimeAsync(LOOK_MS * 5);
      expect(invoke.mock.calls.length).toBe(looks);
    } finally {
      vi.useRealTimers();
    }
  });
  it("a shell that can't say is asked again, not given up on", async () => {
    vi.useFakeTimers();
    invoke.mockReset();
    invoke.mockRejectedValueOnce(new Error("no shell"));
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "rx_discover" ? { local: { id: "abcdefghij" } } : undefined,
    );
    try {
      const stop = keepLooking();
      await vi.advanceTimersByTimeAsync(LOOK_MS * 2);
      expect(invoke.mock.calls.map(([c]) => c)).toEqual(["rx_discover", "rx_discover", "rx_select"]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("start, on a Mac whose receiver is already running", () => {
  it("hands the window over; should it stay, the welcome takes over from the first frame", async () => {
    vi.useFakeTimers();
    const g = globalThis as { sessionpipeShell?: unknown };
    g.sessionpipeShell = { ...ok, receiver: null, rxBase: null };
    const showWelcome = vi.fn();
    vi.resetModules();
    vi.doMock("./Welcome", () => ({ showWelcome }));
    invoke.mockReset();
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "rx_discover" ? { local: { id: "abcdefghij" } } : undefined,
    );
    try {
      const shell = await import("./shell");
      expect(await shell.start()).toBe(true);
      expect(invoke.mock.calls.map(([c]) => c)).toEqual(["rx_discover", "rx_select"]);
      // The shell replaces the window well within the hand-over time: nothing shows.
      await vi.advanceTimersByTimeAsync(shell.HANDOFF_MS - 100);
      expect(showWelcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(showWelcome).toHaveBeenCalledOnce();
    } finally {
      delete g.sessionpipeShell;
      vi.doUnmock("./Welcome");
      vi.useRealTimers();
    }
  });
});

describe("followInsets", () => {
  it("puts the shell's insets in --safe-* and follows changes", () => {
    let sides = "24 0 48 0";
    const props = new Map<string, string>();
    const s = {
      setProperty: (k: string, v: string) => props.set(k, v),
      getPropertyValue: (k: string) => props.get(k) ?? "",
    };
    vi.stubGlobal("document", { documentElement: { style: s } });
    (globalThis as { spInsets?: unknown }).spInsets = { get: () => sides };
    followInsets();
    expect([s.getPropertyValue("--safe-top"), s.getPropertyValue("--safe-bottom")]).toEqual(["24px", "48px"]);
    sides = "24 0 0 0";
    dispatchEvent(new Event("sp-insets"));
    expect(s.getPropertyValue("--safe-bottom")).toBe("0px");
    sides = "nonsense";
    dispatchEvent(new Event("sp-insets"));
    expect(s.getPropertyValue("--safe-bottom")).toBe("0px");
    delete (globalThis as { spInsets?: unknown }).spInsets;
    vi.unstubAllGlobals();
  });
});
