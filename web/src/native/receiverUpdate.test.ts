// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { failureWords, type LocalUpdate, serviceRow } from "./receiverUpdate";

const local = (o: Partial<LocalUpdate> = {}): LocalUpdate => ({
  origin: "http://127.0.0.1:7373",
  running: "0.8.3",
  app: "0.8.4",
  state: "click",
  busy: false,
  ...o,
});
const idle = { busy: false, progress: null, failed: null };

describe("failureWords", () => {
  it("says what to do in one sentence, with the line to fold away", () => {
    expect(failureWords({ kind: "download", line: "couldn't download sessionpipe" })).toEqual({
      sentence: "Couldn't update it. Press Update again.",
      detail: "couldn't download sessionpipe",
    });
    expect(failureWords({ kind: "notRunning", line: "0.8.4 isn't running", log: "~/service.log" })).toEqual({
      sentence: "The update didn't finish and the service isn't running. Press Update again.",
      detail: "~/service.log",
    });
  });

  it("one started by hand, which the update can't replace: said so, never up to date", () => {
    for (const line of [
      "already running 0.8.3 on http://127.0.0.1:7373 (not the background service)",
      "already running 0.8.3 on http://127.0.0.1:7373 (not the background service; still loading)",
      "sessionpipe 0.8.3 still answers here after the update to 0.8.4",
    ])
      expect(failureWords({ kind: "failed", line })).toEqual({
        sentence:
          "A sessionpipe started by hand is running here, so the update can't replace it. Quit it, then press Update.",
        detail: line,
      });
    expect(
      serviceRow(
        local({ state: "failed", why: "sessionpipe 0.8.3 still answers here after the update to 0.8.4" }),
        idle,
      ),
    ).toMatchObject({
      kind: "failed",
      running: "0.8.3",
      sentence:
        "A sessionpipe started by hand is running here, so the update can't replace it. Quit it, then press Update.",
    });
  });

  it("a port another program holds reads as the welcome says it, with no --port", () => {
    const line = "port 7374 is in use by Docker (pid 812), and so is every port from 7375 to 7400";
    expect(failureWords({ kind: "failed", line })).toEqual({
      sentence: "sessionpipe needs port 7374, but Docker has it. Quit Docker, then try again.",
      detail: line,
    });
    expect(failureWords({ kind: "failed", line: "port 7373 is in use by another program (try --port)" })).toEqual({
      sentence: "sessionpipe needs port 7373, but another program has it. Quit that program, then try again.",
      detail: "port 7373 is in use by another program",
    });
  });
});

describe("serviceRow", () => {
  it("behind (a click) and failed at launch: shown, with what to do", () => {
    expect(serviceRow(local(), idle)).toEqual({ kind: "behind", running: "0.8.3", app: "0.8.4" });
    expect(serviceRow(local({ state: "failed", why: "npx exited 1" }), idle)).toEqual({
      kind: "failed",
      running: "0.8.3",
      sentence: "Couldn't update it. Press Update again.",
      detail: "npx exited 1",
    });
  });

  it("working: the progress line, and a run that failed: its words", () => {
    expect(serviceRow(local(), { ...idle, busy: true, progress: "Looking for Node…" })).toEqual({
      kind: "working",
      running: "0.8.3",
      progress: "Looking for Node…",
    });
    expect(serviceRow(local(), { ...idle, busy: true })?.kind).toBe("working");
    expect(
      serviceRow(local(), { ...idle, failed: { kind: "notRunning", line: "x", log: "~/service.log" } }),
    ).toMatchObject({ kind: "failed", sentence: expect.stringContaining("isn't running"), detail: "~/service.log" });
  });

  it("a failed run that knows no version: the receiver's own, else the one the row last said", () => {
    const failed = local({ state: "failed", running: "", why: "not running" });
    const ran = { ...idle, failed: { kind: "download", line: "couldn't download" } } as const;
    expect(serviceRow(failed, ran, { live: "0.8.3", shown: true })).toMatchObject({ kind: "failed", running: "0.8.3" });
    expect(serviceRow(failed, ran, { seen: "0.8.3", shown: true })).toMatchObject({ kind: "failed", running: "0.8.3" });
    expect(serviceRow(failed, idle, { seen: "0.8.3" })).toMatchObject({ kind: "failed", running: "0.8.3" });
    expect(serviceRow(failed, { ...idle, busy: true }, { seen: "0.8.3" })).toMatchObject({
      kind: "working",
      running: "0.8.3",
    });
    // Nothing known at all: no version, never an empty one.
    expect(serviceRow(failed, idle)).toMatchObject({ kind: "failed", running: "" });
    // Brought current, its version not read yet: the app's, never the one it was behind at.
    expect(serviceRow(local({ state: "updated", running: "" }), idle, { shown: true, seen: "0.8.3" })).toEqual({
      kind: "done",
      running: "0.8.4",
    });
  });

  it("says nothing where there is nothing to do", () => {
    expect(serviceRow(null, idle)).toBeNull();
    for (const state of ["current", "updated", "unchanged"] as const)
      expect(serviceRow(local({ state }), idle)).toBeNull();
    // An install running for another reason (the welcome's start) is not this row's.
    expect(serviceRow(local({ state: "current", busy: true }), { ...idle, busy: true })).toBeNull();
    // Updated from a terminal since launch: this window's receiver answers the app's version.
    expect(serviceRow(local(), idle, { live: "0.8.4" })).toBeNull();
    expect(serviceRow(local(), idle, { live: "0.8.3" })?.kind).toBe("behind");
  });

  it("once shown, a service brought current says its new version until the window closes", () => {
    expect(serviceRow(local({ state: "current", running: "0.8.4" }), idle, { shown: true })).toEqual({
      kind: "done",
      running: "0.8.4",
    });
    // Updated, its version not read yet: the app's.
    expect(serviceRow(local({ state: "updated", running: "" }), idle, { shown: true })).toEqual({
      kind: "done",
      running: "0.8.4",
    });
    expect(serviceRow(local(), idle, { shown: true, live: "0.8.4" })).toEqual({ kind: "done", running: "0.8.4" });
    expect(serviceRow(local({ state: "unchanged" }), idle, { shown: true })).toBeNull();
  });
});
