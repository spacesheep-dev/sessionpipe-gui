// SPDX-License-Identifier: Apache-2.0
// The pairing child after a cancel: its exit (and anything it still prints) belongs to an
// attempt the person already stopped, so it must not show up as an error or touch the
// state of a newer attempt.
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { Pairer, type SpawnFn } from "./pairer.js";

const opts = { cwd: process.cwd(), env: process.env };

/** A child that never exits on its own: `exit` and the output are fired by the test. */
function fakeChild(): ChildProcess & { killed: boolean; signals: string[] } {
  const c = new EventEmitter() as ChildProcess & { killed: boolean; signals: string[] };
  Object.assign(c, { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, signals: [] });
  c.kill = (sig?: NodeJS.Signals | number) => {
    c.signals.push(String(sig));
    c.killed = true;
    return true;
  };
  return c;
}

describe("Pairer", () => {
  it("a cancelled child's exit leaves no error behind", async () => {
    let child: ChildProcess | undefined;
    const real: SpawnFn = (file, args, o) => {
      child = spawn(file, args, o);
      return child;
    };
    const p = new Pairer(real);
    const script = [
      'console.log("Open http://localhost:7373/pair?code=abcDEF and enter: 123 456");',
      "setInterval(() => {}, 1000);",
    ].join("\n");
    expect(p.start(process.execPath, ["-e", script], opts)).toBe(true);
    try {
      for (let i = 0; i < 250 && !p.state().code; i++) await new Promise((r) => setTimeout(r, 20));
      expect(p.state()).toMatchObject({ active: true, code: "abcDEF", check: "123456" });
      const exited = new Promise((r) => child?.once("exit", r));
      expect(p.cancel()).toBe(true);
      await exited;
      expect(p.state().active).toBe(false);
      expect(p.state().exitCode).toBeNull();
      expect(p.state().error).toBeUndefined();
    } finally {
      // Never leave the idling child behind, even when an assertion above fails.
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("an old child's late exit or output does not touch the next attempt", () => {
    const kids: ReturnType<typeof fakeChild>[] = [];
    const p = new Pairer(() => {
      const c = fakeChild();
      kids.push(c);
      return c;
    });
    expect(p.start("sessionpipe", ["control", "pair"], opts)).toBe(true);
    expect(p.cancel()).toBe(true);
    expect(p.start("sessionpipe", ["control", "pair"], opts)).toBe(true);
    const [first, second] = kids as [ReturnType<typeof fakeChild>, ReturnType<typeof fakeChild>];
    expect(first.signals).toEqual(["SIGTERM"]);
    second.stdout?.emit("data", "Open http://localhost:7373/pair?code=second and enter: 111 222\n");
    // The first child goes late: a last line, an error, then its exit.
    first.stdout?.emit("data", "error: the first one\nOpen http://localhost:7373/pair?code=first and enter: 999 999\n");
    first.emit("error", new Error("the first one failed"));
    first.emit("exit", null, "SIGTERM");
    expect(p.state()).toMatchObject({ active: true, code: "second", check: "111222" });
    expect(p.state().error).toBeUndefined();
    // Still one child at a time, and the one running is the one a cancel (or shutdown) stops.
    expect(p.start("sessionpipe", ["control", "pair"], opts)).toBe(false);
    expect(kids).toHaveLength(2);
    p.close();
    expect(second.signals).toEqual(["SIGTERM"]);
    expect(p.state().active).toBe(false);
  });

  it("the running child's own exit still reports what went wrong", () => {
    const kids: ReturnType<typeof fakeChild>[] = [];
    const p = new Pairer(() => {
      const c = fakeChild();
      kids.push(c);
      return c;
    });
    p.start("sessionpipe", ["control", "pair"], opts);
    const c = kids[0] as ReturnType<typeof fakeChild>;
    c.stderr?.emit("data", "could not reach the receiver\n");
    c.emit("exit", 1, null);
    expect(p.state()).toMatchObject({ active: false, exitCode: 1, error: "could not reach the receiver" });
    p.start("sessionpipe", ["control", "pair"], opts);
    const d = kids[1] as ReturnType<typeof fakeChild>;
    d.emit("exit", null, "SIGKILL");
    expect(p.state()).toMatchObject({ active: false, exitCode: null, error: "the pairing command was stopped" });
    // Output can land after the exit event; the last attempt's own lines still count.
    p.start("sessionpipe", ["control", "pair"], opts);
    const e = kids[2] as ReturnType<typeof fakeChild>;
    e.emit("exit", 1, null);
    e.stdout?.emit("data", "! the link ran out\n");
    expect(p.state()).toMatchObject({ active: false, exitCode: 1, error: "! the link ran out" });
  });
});
