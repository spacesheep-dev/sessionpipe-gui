// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHello } from "./parse.js";
import { MemoryControl } from "./remote.js";
import {
  ControlState,
  EXPIRES_MAX_MS,
  type MessageRow,
  NO_JOB_CODE,
  ONLINE_WINDOW_MS,
  type PoolCommand,
  REMOTE_GRACE_MS,
  REMOTE_JUST_SENT_MS,
  toActivity,
} from "./state.js";

// Machines paired on a spacesheep account (docs/rfcs/08): rows from the relay's list,
// sends carried there settled by the relay's job status.
describe("remote machines in the control state", () => {
  let dir: string;
  let state: ControlState;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "spgui-remote-"));
    state = new ControlState(path.join(dir, "control"));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const remote = { via: "spacesheep" as const, origin: "https://spacesheep.dev", rpId: "spacesheep.dev" };
  const listed = (over: Record<string, unknown> = {}) => ({
    id: "m_0123456789abcdefghij",
    name: "lab-mac",
    online: true,
    last_seen: Date.now(),
    folders: ["/home/me"],
    mode: "safe",
    agents: ["claude-code"],
    cli_version: "sessionpipe 0.13.0",
    modes: ["waiter"],
    passkey_ids: ["k1", "k2"],
    files: true,
    prompt_files: true,
    key_types: ["passkey", "device"],
    ask: true,
    handoff: true,
    ...over,
  });

  it("keeps the relay's machines as rows, with their keys as ids, online as the relay says, and never on disk", () => {
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    expect(m.remote).toMatchObject({
      via: "spacesheep",
      origin: "https://spacesheep.dev",
      rpId: "spacesheep.dev",
      online: true,
    });
    expect(m.keys.map((k) => k.id)).toEqual(["k1", "k2"]);
    expect(m.keyTypes).toEqual(["passkey", "device"]);
    expect(m.ask).toBe(true);
    expect(m.handoff).toBe(true);
    const c = state.machineControl(m);
    expect(c.online).toBe(true);
    expect(c.remote).toEqual({ via: "spacesheep", origin: "https://spacesheep.dev", rpId: "spacesheep.dev" });
    // What the computer's hello said it takes, as spacesheep lists it: a file goes there.
    expect(c.files).toBe(true);
    expect(c.promptFiles).toBe(true);
    // A computer whose sessionpipe takes none, or a spacesheep that does not say: none.
    state.upsertRemoteMachines([listed({ files: undefined, prompt_files: false })], remote);
    const older = state.machineControl(state.machine("m_0123456789abcdefghij")!);
    expect([older.files, older.promptFiles]).toEqual([undefined, undefined]);
    // Offline there, offline here; gone there, gone here. Never written to machines.json.
    state.upsertRemoteMachines([listed({ online: false, passkey_ids: ["k1"] })], remote);
    expect(state.machineControl(state.machine("m_0123456789abcdefghij")!).online).toBe(false);
    expect(state.machine("m_0123456789abcdefghij")!.keys.map((k) => k.id)).toEqual(["k1"]);
    const again = new ControlState(path.join(dir, "control"));
    expect(again.machine("m_0123456789abcdefghij")).toBeUndefined();
    state.upsertRemoteMachines([], remote);
    expect(state.machine("m_0123456789abcdefghij")).toBeUndefined();
  });

  it("offers no `~/…` folder for a machine reached through spacesheep, on a receiver or a page", () => {
    // spacesheep checks a start's folder against the computer's absolute folders: a `~/…`
    // one is refused there, so the sheet is told to offer absolute folders only.
    const start = { "claude-code": { permissions: ["read", "safe"], permission: "safe" } };
    state.takesTilde = true;
    state.upsertRemoteMachines([listed({ start })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    expect(m.start).toBeDefined();
    expect(state.machineControl(m).tilde).toBeUndefined();
    // The same receiver still offers one to a machine paired with it.
    const local = state.createMachine(
      "m_localrow000000000002",
      parseHello({
        name: "mac-mini",
        harnesses: ["claude-code"],
        modes: ["waiter"],
        version: "0.13.0",
        start: { "claude-code": { permissions: ["read", "safe"], permission: "safe" } },
      })!,
    );
    expect(local.start).toBeDefined();
    expect(state.machineControl(local).tilde).toBe(true);
    const page = new MemoryControl();
    page.remote.upsertRemoteMachines([listed({ start })], remote);
    const pm = page.machine("m_0123456789abcdefghij")!;
    expect(pm.start).toBeDefined();
    expect(page.machineControl(pm).tilde).toBeUndefined();
    expect([...page.machines().values()][0]!.tilde).toBeUndefined();
  });

  const account = { origin: "https://spacesheep.dev", email: "me@example.com" };
  const startCmd = (machine: string, session = "claude-code:abc") => ({
    v: 1 as const,
    t: "sessionpipe.control" as const,
    machine,
    kind: "start" as const,
    session,
    text: "hi",
    cwd: "/home/me",
    nonce: `n-${session}`,
    iat: Date.now(),
  });

  it("a send carried there settles by the relay's job status", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = {
      v: 1 as const,
      t: "sessionpipe.control" as const,
      machine: m.id,
      kind: "prompt" as const,
      session: "claude-code:abc",
      text: "hi",
      nonce: "n",
      iat: Date.now(),
    };
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd), csig: "s" }, cmd, { via: "ui" }, 41);
    expect(row.remoteJob).toBe(41);
    expect(row.outcome).toBeUndefined();
    expect(state.pendingRemoteJobsFrom()).toBe(41);
    expect(state.applyRemoteJobs([{ id: 41, status: "queued", note: null, done_at: null, created_at: 1 }])).toBe(0);
    expect(state.applyRemoteJobs([{ id: 41, status: "running", note: null, done_at: null, created_at: 1 }])).toBe(1);
    expect(state.activityById(row.id)?.outcome).toBe("taken");
    expect(
      state.applyRemoteJobs([
        { id: 41, status: "refused", note: "That session's folder isn't allowed.", done_at: Date.now(), created_at: 1 },
      ]),
    ).toBe(1);
    const a = state.activityById(row.id)!;
    expect(a.outcome).toBe("refused");
    expect(a.detail).toBe("That session's folder isn't allowed.");
    expect(state.pendingRemoteJobsFrom()).toBeNull();
    // Settled is settled.
    expect(state.applyRemoteJobs([{ id: 41, status: "done", note: null, done_at: Date.now(), created_at: 1 }])).toBe(0);
    const row2 = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 42);
    expect(state.applyRemoteJobs([{ id: 42, status: "done", note: null, done_at: Date.now(), created_at: 1 }])).toBe(1);
    expect(state.activityById(row2.id)?.outcome).toBe("delivered");
  });

  it("a send waiting there outlives a restart: kept on disk, matched again by the account", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 7);
    expect(row.remoteAccount).toBe("https://spacesheep.dev me@example.com");
    state.close();
    // The machine is never saved, its queue is: the start is on the page before the list is read.
    const again = new ControlState(path.join(dir, "control"));
    expect(again.machine(m.id)).toBeUndefined();
    expect(again.activityById(row.id)?.kind).toBe("start");
    again.setRemoteAccount(account);
    expect(again.pendingRemoteJobsFrom()).toBe(7);
    again.upsertRemoteMachines([listed({ online: false })], remote);
    expect(again.machine(m.id)).toBeDefined();
    expect(again.applyRemoteJobs([{ id: 7, status: "done", note: null, done_at: Date.now(), created_at: 1 }])).toBe(1);
    expect(again.activityById(row.id)?.outcome).toBe("delivered");
    again.close();
  });

  it("a row of this account whose machine left the list waits for spacesheep's word", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 8);
    state.upsertRemoteMachines([], remote);
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    expect(state.pendingRemoteJobsFrom()).toBe(8);
    state.applyRemoteJobs([
      { id: 8, status: "refused", note: "the machine was removed", done_at: Date.now(), created_at: 1 },
    ]);
    expect(state.activityById(row.id)).toMatchObject({ outcome: "refused", detail: "the machine was removed" });
  });

  it("another account's sends can't be followed: settled as untracked when that other account connects", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 9);
    state.close();
    const other = new ControlState(path.join(dir, "control"));
    other.setRemoteAccount({ origin: "https://spacesheep.dev", email: "someone@example.com" });
    expect(other.activityById(row.id)).toMatchObject({ outcome: "failed", code: "untracked" });
    expect(other.activityById(row.id)?.unfollowed).toBeUndefined();
    expect(other.pendingRemoteJobsFrom()).toBeNull();
    // Job 9 on that account is another job: it changes nothing here.
    expect(other.applyRemoteJobs([{ id: 9, status: "done", note: null, done_at: Date.now(), created_at: 1 }])).toBe(0);
    other.close();
  });

  it("disconnected, a waiting send stays waiting, not followed; the same account reconnecting settles it", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 10);
    const seen: Array<string | undefined> = [];
    state.onMessage = (r) => seen.push(r.unfollowed ? "unfollowed" : r.outcome);
    state.dropRemoteMachines("spacesheep");
    state.setRemoteAccount(null);
    expect(state.activityById(row.id)).toMatchObject({ unfollowed: "disconnected" });
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    expect(state.pendingRemoteJobsFrom()).toBeNull();
    // A restart while disconnected keeps it so.
    state.close();
    const again = new ControlState(path.join(dir, "control"));
    again.setRemoteAccount(null);
    expect(again.activityById(row.id)).toMatchObject({ unfollowed: "disconnected" });
    again.onMessage = (r) => seen.push(r.unfollowed ? "unfollowed" : (r.outcome ?? "followed"));
    again.setRemoteAccount(account);
    expect(again.activityById(row.id)?.unfollowed).toBeUndefined();
    expect(again.pendingRemoteJobsFrom()).toBe(10);
    again.applyRemoteJobs([{ id: 10, status: "running", note: null, done_at: null, created_at: 1 }]);
    expect(again.activityById(row.id)?.outcome).toBe("taken");
    expect(seen).toEqual(["unfollowed", "followed", "taken"]);
    again.close();
  });

  it("a row from before rows named their account is matched by its machine on the first list", () => {
    const m = "m_0123456789abcdefghij";
    const gone = "m_abcdefghij0123456789";
    const row = (id: string, machineId: string, job: number) => ({
      id,
      machineId,
      remoteJob: job,
      cmd: "{}",
      at: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      kind: "start",
      session: "claude-code:abc",
      via: "ui",
    });
    mkdirSync(path.join(dir, "control", "queue"), { recursive: true });
    writeFileSync(
      path.join(dir, "control", "queue", `${m}.json`),
      JSON.stringify({ v: 1, messages: [row("01A", m, 3)] }),
    );
    writeFileSync(
      path.join(dir, "control", "queue", `${gone}.json`),
      JSON.stringify({ v: 1, messages: [row("01B", gone, 4)] }),
    );
    const s = new ControlState(path.join(dir, "control"));
    s.setRemoteAccount(account);
    expect(s.activityById("01A")?.outcome).toBeUndefined();
    expect(s.activityById("01B")?.outcome).toBeUndefined();
    s.upsertRemoteMachines([listed()], remote);
    expect(s.pendingRemoteJobsFrom()).toBe(3);
    expect(s.activityById("01B")).toMatchObject({ outcome: "failed", code: "untracked" });
    s.close();
  });

  it("only spacesheep's word settles its send: no expiry of this receiver's own", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 11);
    // spacesheep's day, not the receiver's hour.
    expect(Date.parse(row.expiresAt) - Date.parse(row.at)).toBe(EXPIRES_MAX_MS);
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    state.sweep();
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    // Past its day, with spacesheep still saying queued: still spacesheep's to say...
    vi.setSystemTime(Date.parse(row.at) + EXPIRES_MAX_MS + 60_000);
    state.sweep();
    expect(
      state.applyRemoteJobs(
        [{ id: 11, status: "queued", note: null, done_at: null, created_at: Date.parse(row.at) }],
        11,
      ),
    ).toBe(0);
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    // ...and it said so after a GUI that was off: done while away is done.
    const later = state.enqueueRemote(
      m,
      { cmd: JSON.stringify(startCmd(m.id, "claude-code:x")) },
      startCmd(m.id, "claude-code:x"),
      { via: "ui" },
      12,
    );
    vi.setSystemTime(Date.parse(later.at) + EXPIRES_MAX_MS + REMOTE_GRACE_MS + 60_000);
    expect(
      state.applyRemoteJobs(
        [
          { id: 11, status: "queued", note: null, done_at: null, created_at: Date.parse(row.at) },
          {
            id: 12,
            status: "done",
            note: null,
            done_at: Date.parse(later.at) + 60_000,
            created_at: Date.parse(later.at),
          },
        ],
        Number.POSITIVE_INFINITY,
      ),
    ).toBe(2);
    expect(state.activityById(later.id)).toMatchObject({
      outcome: "delivered",
      ackedAt: new Date(Date.parse(later.at) + 60_000).toISOString(),
    });
    // Once spacesheep can no longer hand it out (its day and the grace), queued there is expired here.
    expect(state.activityById(row.id)).toMatchObject({
      outcome: "expired",
      detail: "expired before the machine took it",
    });
  });

  it("a send spacesheep no longer lists is expired only past its day, and only where the read reached", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 500);
    expect(state.applyRemoteJobs([], Number.POSITIVE_INFINITY)).toBe(0);
    vi.setSystemTime(Date.parse(row.at) + EXPIRES_MAX_MS + REMOTE_GRACE_MS + 1000);
    // The read stopped short of job 500 (its pages ended at 400): nothing is known of it.
    expect(state.applyRemoteJobs([], 400)).toBe(0);
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    expect(state.applyRemoteJobs([], Number.POSITIVE_INFINITY)).toBe(1);
    expect(state.activityById(row.id)?.outcome).toBe("expired");
  });

  it("copies spacesheep's code onto the row, and guesses none where it sends none", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const send = (job: number) => {
      const cmd = startCmd(m.id, `claude-code:s${job}`);
      return state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, job);
    };
    const rows = [20, 21, 22, 23, 24, 25].map(send);
    const note = (s: string) => ({ note: s, done_at: Date.now(), created_at: 1 });
    state.applyRemoteJobs([
      { id: 20, status: "refused", code: "folder", ...note("That session's folder isn't allowed.") },
      { id: 21, status: "refused", code: "cancelled", ...note("called off by its owner before the machine took it") },
      { id: 22, status: "failed", code: "expired", ...note("expired before the machine took it") },
      { id: 23, status: "failed", code: "model", ...note("no such model") },
      // An older spacesheep: no code, and none is read off the note.
      { id: 24, status: "refused", ...note("called off by its owner before the machine took it") },
      { id: 25, status: "refused", code: "Not A Code!", ...note("x") },
    ]);
    const a = rows.map((r) => state.activityById(r.id)!);
    expect(a[0]).toMatchObject({ outcome: "refused", code: "folder" });
    expect(a[1]).toMatchObject({ outcome: "refused", code: "cancelled" });
    expect(a[2]).toMatchObject({ outcome: "expired", detail: "expired before the machine took it" });
    expect(a[2]!.code).toBeUndefined();
    expect(a[3]).toMatchObject({ outcome: "failed", code: "model", detail: "no such model" });
    expect(a[4]).toMatchObject({ outcome: "refused", detail: "called off by its owner before the machine took it" });
    expect(a[4]!.code).toBeUndefined();
    expect(a[5]!.code).toBeUndefined();
  });

  it("a start the computer took and never finished ends past spacesheep's day as unconfirmed, and is read no more", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 30);
    const born = Date.parse(row.at);
    const running = { id: 30, status: "running", note: null, done_at: null, created_at: born };
    state.applyRemoteJobs([running], Number.POSITIVE_INFINITY, born + 60_000);
    expect(state.activityById(row.id)?.outcome).toBe("taken");
    // Within the day: still taken.
    state.applyRemoteJobs([running], Number.POSITIVE_INFINITY, born + EXPIRES_MAX_MS);
    expect(state.activityById(row.id)?.outcome).toBe("taken");
    // Past it, by spacesheep's clock: unconfirmed, final, no longer pending.
    state.applyRemoteJobs([running], Number.POSITIVE_INFINITY, born + EXPIRES_MAX_MS + REMOTE_GRACE_MS + 1);
    const a = state.activityById(row.id)!;
    expect(a.outcome).toBe("unconfirmed");
    expect(a.detail).toBeUndefined();
    expect(state.pendingRemoteJobs()).toEqual([]);
  });

  it("ages a job by spacesheep's clock and its created_at: a clock here that jumps a day ends nothing", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 31);
    const born = Date.parse(row.at);
    const queued = { id: 31, status: "queued", note: null, done_at: null, created_at: born };
    // This machine's clock jumps 26 h; spacesheep says it is an hour later.
    vi.setSystemTime(born + 26 * 3600_000);
    expect(state.applyRemoteJobs([queued], Number.POSITIVE_INFINITY, born + 3600_000)).toBe(0);
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    // spacesheep's clock past the day: expired.
    expect(state.applyRemoteJobs([queued], Number.POSITIVE_INFINITY, born + EXPIRES_MAX_MS + REMOTE_GRACE_MS + 1)).toBe(
      1,
    );
    expect(state.activityById(row.id)?.outcome).toBe("expired");
  });

  it("says how soon the jobs are worth reading, and asks for a read at once when one is", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let kicks = 0;
    state.onRemoteKick = () => kicks++;
    expect(state.remoteJobsCadence()).toBe("none");
    state.setRemoteAccount(account);
    expect(kicks).toBe(1);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 40);
    // Right after a send: read now, and fast for a minute.
    expect(kicks).toBe(2);
    expect(state.remoteJobsCadence()).toBe("fast");
    // Then, waiting for a computer shown offline: slow.
    vi.setSystemTime(Date.parse(row.at) + 61_000);
    expect(state.remoteJobsCadence()).toBe("slow");
    // Events for another session change nothing; for its session, read now.
    state.remoteEventsSeen(["claude-code:someone-else"]);
    expect(kicks).toBe(2);
    state.remoteEventsSeen(["claude-code:abc"]);
    expect(kicks).toBe(3);
    // Its computer comes online: read now, and fast while it is.
    state.upsertRemoteMachines([listed({ online: false })], remote);
    expect(kicks).toBe(3);
    state.upsertRemoteMachines([listed({ online: true })], remote);
    expect(kicks).toBe(4);
    expect(state.remoteJobsCadence()).toBe("fast");
    state.upsertRemoteMachines([listed({ online: false })], remote);
    expect(state.remoteJobsCadence()).toBe("slow");
    // Taken: fast. Settled: nothing to read.
    state.applyRemoteJobs([{ id: 40, status: "running", note: null, done_at: null, created_at: Date.parse(row.at) }]);
    expect(state.remoteJobsCadence()).toBe("fast");
    state.applyRemoteJobs([
      { id: 40, status: "done", note: null, done_at: Date.now(), created_at: Date.parse(row.at) },
    ]);
    expect(state.remoteJobsCadence()).toBe("none");
  });

  it("the pace is asked at a time: the receiver's state hands its `now` on, and a page's control takes one", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 40);
    const sent = Date.parse(row.at);
    // Just sent, to a computer shown offline: fast for a minute, slow after, by the time asked at.
    expect(state.remoteJobsCadence(sent + 1000)).toBe("fast");
    expect(state.remoteJobsCadence(sent + REMOTE_JUST_SENT_MS + 1000)).toBe("slow");
    expect(state.remoteJobsCadence()).toBe("fast");
    const page = new MemoryControl();
    page.remote.setRemoteAccount(account);
    page.remote.upsertRemoteMachines([listed({ online: false })], remote);
    const pm = page.machine("m_0123456789abcdefghij")!;
    const prow = page.remote.enqueueRemote(pm, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 40);
    expect(page.remote.remoteJobsCadence(Date.parse(prow.at) + 1000)).toBe("fast");
    expect(page.remote.remoteJobsCadence(Date.parse(prow.at) + REMOTE_JUST_SENT_MS + 1000)).toBe("slow");
  });

  it("a list from spacesheep that changed a row looks at who is online: a machine paired here whose poll lapsed is told then", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const local = state.createMachine(
      "m_localrow000000000001",
      parseHello({ name: "mac-mini", harnesses: ["claude-code"], modes: ["waiter"], version: "0.13.0" })!,
    );
    // It polls: online, and the state has looked.
    await state.poll(local, 0);
    let told = 0;
    state.onMachines = () => told++;
    // Its poll lapses, and nobody has looked since.
    vi.setSystemTime(Date.now() + ONLINE_WINDOW_MS + 1000);
    // The account's list brings a new row: the look is taken with it, so the lapse is told
    // there and then, beside the list itself.
    state.upsertRemoteMachines([listed()], remote);
    expect(told).toBe(2);
    // The look was taken: the sweep has nothing left to tell.
    told = 0;
    state.sweep();
    expect(told).toBe(0);
    // A list that changes no row is told once, as every list is, with no look.
    await state.poll(local, 0);
    vi.setSystemTime(Date.now() + ONLINE_WINDOW_MS + 1000);
    told = 0;
    state.upsertRemoteMachines([listed()], remote);
    expect(told).toBe(1);
    state.sweep();
    expect(told).toBe(2);
  });

  it("with no time from spacesheep, ages a job by the row's own time on this clock, not spacesheep's created_at", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 50);
    const born = Date.parse(row.at);
    // spacesheep's clock runs 26 h behind this one: its created_at is "old" by this clock.
    const queued = { id: 50, status: "queued", note: null, done_at: null, created_at: born - 26 * 3600_000 };
    expect(state.applyRemoteJobs([queued], Number.POSITIVE_INFINITY)).toBe(0);
    expect(state.activityById(row.id)?.outcome).toBeUndefined();
    vi.setSystemTime(born + EXPIRES_MAX_MS + REMOTE_GRACE_MS + 1);
    expect(state.applyRemoteJobs([queued], Number.POSITIVE_INFINITY)).toBe(1);
    expect(state.activityById(row.id)?.outcome).toBe("expired");
  });

  it("while spacesheep refuses the key, a waiting send says it is not followed; a new connect follows it again", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ online: false })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 60);
    expect(state.activityById(row.id)?.unfollowed).toBeUndefined();
    state.setRemoteRevoked(true);
    expect(state.activityById(row.id)?.unfollowed).toBe("revoked");
    // Disconnect, then: disconnected says more than revoked.
    state.setRemoteAccount(null);
    expect(state.activityById(row.id)?.unfollowed).toBe("disconnected");
    state.setRemoteAccount(account);
    expect(state.activityById(row.id)?.unfollowed).toBeUndefined();
    expect(state.pendingRemoteJobs()).toEqual([60]);
  });

  it("a row untracked by another account waits again when its own account connects, and settles by its list", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 70);
    state.setRemoteAccount({ origin: "https://spacesheep.dev", email: "someone@example.com" });
    expect(state.activityById(row.id)).toMatchObject({ outcome: "failed", code: "untracked" });
    state.setRemoteAccount(account);
    const back = state.activityById(row.id)!;
    expect(back.outcome).toBeUndefined();
    expect(back.code).toBeUndefined();
    expect(state.pendingRemoteJobs()).toEqual([70]);
    state.applyRemoteJobs([{ id: 70, status: "done", note: null, done_at: Date.now(), created_at: Date.now() }]);
    expect(state.activityById(row.id)?.outcome).toBe("delivered");
  });

  it("an unconfirmed row is read once more on events for its session or its account connecting, and a settled job settles it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let kicks = 0;
    state.onRemoteKick = () => kicks++;
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 71);
    const born = Date.parse(row.at);
    const running = { id: 71, status: "running", note: null, done_at: null, created_at: born };
    state.applyRemoteJobs([running], Number.POSITIVE_INFINITY, born + EXPIRES_MAX_MS + REMOTE_GRACE_MS + 1);
    expect(state.activityById(row.id)?.outcome).toBe("unconfirmed");
    expect(state.pendingRemoteJobs()).toEqual([]);
    // Still running there: a read changes nothing, and it is not read again.
    const before = kicks;
    state.remoteEventsSeen(["claude-code:abc"]);
    expect(kicks).toBe(before + 1);
    expect(state.pendingRemoteJobs()).toEqual([71]);
    state.applyRemoteJobs([running], Number.POSITIVE_INFINITY);
    expect(state.activityById(row.id)?.outcome).toBe("unconfirmed");
    expect(state.pendingRemoteJobs()).toEqual([]);
    // The account connects again: read once more; this time it is done there.
    state.setRemoteAccount(account);
    expect(state.pendingRemoteJobs()).toEqual([71]);
    state.applyRemoteJobs([{ id: 71, status: "done", note: null, done_at: born + 60_000, created_at: born }]);
    expect(state.activityById(row.id)?.outcome).toBe("delivered");
    // Only these two: a delivered row is never reopened.
    state.applyRemoteJobs([{ id: 71, status: "failed", note: "x", done_at: born, created_at: born }]);
    expect(state.activityById(row.id)?.outcome).toBe("delivered");
  });

  it("tells whoever listens when the relay's machines change, a listener set after the state was built too", () => {
    let told = 0;
    state.onMachines = () => told++;
    state.upsertRemoteMachines([listed()], remote);
    expect(told).toBeGreaterThan(0);
    const before = told;
    // Another listener takes over from the first: the slice calls whichever is there now.
    let other = 0;
    state.onMachines = () => other++;
    state.upsertRemoteMachines([listed({ online: false })], remote);
    expect(other).toBeGreaterThan(0);
    expect(told).toBe(before);
  });

  it("holds a start's files for as long as the start can still be taken", () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const T = Date.now();
    const HOUR = 3_600_000;
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    // Uploaded now: held for a day by itself.
    const held = state.files.put(Buffer.from("notes for the agent"), "text/plain");
    const other = state.files.put(Buffer.from("a file no start names"), "text/plain");
    // Six hours on, a start that names the first is queued for a day more.
    vi.setSystemTime(T + 6 * HOUR);
    const cmd = {
      ...startCmd(m.id),
      files: [{ name: "notes.txt", type: "text/plain", size: held.size, sha256: held.sha256 }],
    };
    const row = state.enqueue(m, { cmd: JSON.stringify(cmd), csig: "s" }, cmd, {
      via: "ui",
      expiresInMs: EXPIRES_MAX_MS,
    });
    expect(row.files?.map((f) => f.sha256)).toEqual([held.sha256]);
    expect(Date.parse(row.expiresAt)).toBe(T + 30 * HOUR);
    // Past the upload's own day the named file is still there, until the start's end; the
    // other went with its day.
    expect(state.files.has(held.sha256, T + 29 * HOUR)).toBe(true);
    expect(state.files.has(held.sha256, T + 30 * HOUR + 1)).toBe(false);
    expect(state.files.has(other.sha256, T + 23 * HOUR)).toBe(true);
    expect(state.files.has(other.sha256, T + 25 * HOUR)).toBe(false);
  });

  it("a queue is trimmed where it is held, not only where it is written: what settled a week ago is gone from the activity", () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const send = (job: number) => {
      const cmd = startCmd(m.id);
      return state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, job);
    };
    const first = send(81);
    vi.setSystemTime(Date.now() + 5);
    const second = send(82);
    state.applyRemoteJobs([{ id: 81, status: "done", note: null, done_at: Date.now(), created_at: Date.now() }]);
    expect(state.activity().map((a) => a.id)).toEqual([second.id, first.id]);
    // Eight days on the queue is saved again (a new send): the settled row is dropped from
    // the state itself, as from its file; the one that waits stays.
    vi.setSystemTime(Date.now() + 8 * 86_400_000);
    const third = send(83);
    expect(state.activity().map((a) => a.id)).toEqual([third.id, second.id]);
    expect(state.activityById(first.id)).toBeUndefined();
    // A state opened on the same folder reads the same.
    const again = new ControlState(path.join(dir, "control"));
    expect(again.activity().map((a) => a.id)).toEqual([third.id, second.id]);
    again.close();
  });

  it("a job's note is outside text: handed on as one plain line, whole up to what a daemon may send, kept as it came", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 91);
    // A right-to-left override, a line break, markup, and more than any daemon sends.
    const note = `The folder\u202E isn't allowed.\n<b>second line</b> ${"x".repeat(700)}`;
    state.applyRemoteJobs([{ id: 91, status: "refused", note, done_at: Date.now(), created_at: 1 }]);
    const shown = state.activityById(row.id)!.detail!;
    expect(shown.startsWith("The folder isn't allowed. <b>second line</b> xxx")).toBe(true);
    expect(shown).not.toMatch(/[\u202E\n]/u);
    // Cut at the daemon's own 500, and nothing put where it was cut.
    expect(Array.from(shown)).toHaveLength(500);
    expect(shown.endsWith("xxx")).toBe(true);
    // The same through the list, and the row itself is as spacesheep wrote it.
    expect(state.activity()[0]!.detail).toBe(shown);
    expect(state.message(m.id, row.id)!.detail).toBe(note);
    // A computer's own reason, as long as its daemon may make it, is shown whole.
    const long = `${"The folder is not one this computer starts in. ".repeat(10)}Ask its owner.`.padEnd(500, "!");
    expect(long).toHaveLength(500);
    const whole = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 93);
    state.applyRemoteJobs([{ id: 93, status: "refused", note: long, done_at: Date.now(), created_at: 1 }]);
    expect(state.activityById(whole.id)!.detail).toBe(long);
    // A note that is nothing but what cannot be seen is no detail at all.
    const quiet = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 92);
    state.applyRemoteJobs([{ id: 92, status: "failed", note: "\u200B\u202E", done_at: Date.now(), created_at: 1 }]);
    expect(state.activityById(quiet.id)).toMatchObject({ outcome: "failed" });
    expect(state.activityById(quiet.id)!.detail).toBeUndefined();
  });

  it("the sign-in link of a pooled account comes through a job's note whole", () => {
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed({ pool: { on: true, harness: "claude-code", accounts: [] } })], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    // The link as the core's sign-in builds it (450 characters), after the pending id: what a
    // daemon acks a `login.begin` with, and what spacesheep keeps as the job's note.
    const u = new URL("https://claude.com/cai/oauth/authorize");
    u.searchParams.append("code", "true");
    u.searchParams.append("client_id", "00000000-0000-4000-8000-000000000000");
    u.searchParams.append("response_type", "code");
    u.searchParams.append("redirect_uri", "https://platform.claude.com/oauth/code/callback");
    u.searchParams.append(
      "scope",
      "user:inference user:profile org:create_api_key user:sessions:claude_code user:mcp_servers user:file_upload",
    );
    u.searchParams.append("code_challenge", "c".repeat(43));
    u.searchParams.append("code_challenge_method", "S256");
    u.searchParams.append("state", "s".repeat(43));
    const note = `0a1b2c3d ${u}`;
    expect(note.length).toBeGreaterThan(450);
    const cmd: PoolCommand = {
      v: 1,
      t: "sessionpipe.control",
      machine: m.id,
      kind: "pool",
      session: "sessionpipe:pool",
      pool_action: "login.begin",
      nonce: "n-login",
      iat: 1,
    };
    const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 41);
    state.applyRemoteJobs([{ id: 41, status: "done", note, done_at: Date.now(), created_at: 1 }]);
    expect(state.activityById(row.id)).toMatchObject({ outcome: "delivered", detail: note });
    expect(state.activity()[0]!.detail).toBe(note);
  });

  it("parses wire snake_case pool windows and limited_by from spacesheep's machine list", () => {
    state.setRemoteAccount(account);
    const rawPool = {
      on: true,
      harness: "claude-code",
      accounts: [
        {
          id: "acc-1",
          email: "dev@example.com",
          enabled: true,
          status: "limited",
          current: false,
          limited_by: "seven_day",
          windows: [
            { id: "seven_day", used_percent: 25, resets_at: "2026-12-01T12:00:00Z", window_minutes: 10_080 },
            { id: "seven_day_fable", used_percent: 10 },
          ],
        },
      ],
    };
    state.upsertRemoteMachines([listed({ pool: rawPool as never })], remote);
    const pool = state.machine("m_0123456789abcdefghij")!.pool!;
    expect(pool.accounts).toEqual([
      {
        id: "acc-1",
        email: "dev@example.com",
        enabled: true,
        status: "limited",
        current: false,
        limitedBy: "seven_day",
        windows: [
          { id: "seven_day", usedPercent: 25, resetsAt: "2026-12-01T12:00:00.000Z", windowMinutes: 10_080 },
          { id: "seven_day_fable", usedPercent: 10 },
        ],
      },
    ]);
  });

  it("a row of this receiver's own machine says its detail as the machine acked it, cleaned by no one", () => {
    // What is cleaned is spacesheep's note alone: a row with no job of spacesheep's is as it was.
    const detail = `first line\nsecond\u202E line ${"x".repeat(700)}`;
    const own = {
      id: "01J0000000000000000000000A",
      machineId: "m_0123456789abcdefghij",
      kind: "prompt",
      session: "claude-code:abc",
      at: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:10:00.000Z",
      outcome: "failed",
      detail,
    } as MessageRow;
    expect(toActivity(own).detail).toBe(detail);
    expect(toActivity({ ...own, remoteJob: 7 }).detail).not.toBe(detail);
  });

  it("a send spacesheep took without naming its job is said as it is: sent, and no word of how it went", () => {
    let kicks = 0;
    const told: string[] = [];
    state.onRemoteKick = () => kicks++;
    state.onMessage = (row) => told.push(`${row.remoteJob} ${row.outcome ?? "waiting"}`);
    state.setRemoteAccount(account);
    state.upsertRemoteMachines([listed()], remote);
    const m = state.machine("m_0123456789abcdefghij")!;
    const cmd = startCmd(m.id);
    kicks = 0;
    for (const job of [Number.NaN, 0, -3, 1.5, Number.POSITIVE_INFINITY]) {
      const row = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, job);
      expect(row, String(job)).toMatchObject({ remoteJob: 0, outcome: "unconfirmed", code: NO_JOB_CODE });
      // The page is told which unconfirmed this is, and nothing of a computer having taken it.
      const shown = state.activityById(row.id)!;
      expect(shown, String(job)).toMatchObject({ outcome: "unconfirmed", code: "no_job" });
      expect(shown.takenAt, String(job)).toBeUndefined();
    }
    // Nothing of them is read for: no job id to ask after, no kick, and none on a reconnect.
    expect(state.pendingRemoteJobs()).toEqual([]);
    expect(kicks).toBe(0);
    state.setRemoteAccount(account);
    state.remoteEventsSeen(["claude-code:abc"]);
    expect(state.pendingRemoteJobs()).toEqual([]);
    expect(told.filter((t) => t === "0 unconfirmed")).toHaveLength(5);
    // And a job that was named is followed as ever.
    const named = state.enqueueRemote(m, { cmd: JSON.stringify(cmd) }, cmd, { via: "ui" }, 7);
    expect(named.outcome).toBeUndefined();
    expect(state.pendingRemoteJobs()).toEqual([7]);
    // A state opened on the same folder reads none of it as waiting.
    const again = new ControlState(path.join(dir, "control"));
    again.setRemoteAccount(account);
    expect(again.pendingRemoteJobs()).toEqual([7]);
    again.close();
  });
});
