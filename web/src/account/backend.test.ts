// SPDX-License-Identifier: Apache-2.0
// The page's own backend on a spacesheep account, whole, with no receiver anywhere: the
// hub stood in (test/account/hub.ts: the contract's commands, documents, event and five
// doors with their refusals) over a spacesheep stood in (test/account/fake-spacesheep.ts).
// What a page asks goes in as the page asks it (the Transport, apiFetch's paths), and what
// reaches spacesheep is read at the far end.
import type { ControlActivity, Snapshot, StreamMessage } from "@shared/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileSha256 } from "../../../server/control/remote";
import { RELAY_BUDGET } from "../../../server/sources/relay";
import { type FakeAnswer, type FakeRequest, FakeSpacesheep } from "../../../test/account/fake-spacesheep";
import { HubStandIn } from "../../../test/account/hub";
import { Session } from "../../../test/events";
import {
  type AccountBackend,
  type AccountNotice,
  GONE_AGAIN_MS,
  NEEDS_A_SESSION,
  NEEDS_ATTENTIONS,
  NEEDS_SESSIONS,
  needsOf,
  startAccountBackend,
} from "./backend";
import { FIRST_ASKING_OVER_MS, LOOK_PAGES } from "./doors";
import { NOT_HERE } from "./routes";
import { type AccountShell, accountShell, type ShellCalls } from "./shell";
import { type KeptCache, keptCache } from "./testCache";

const M1 = "m_0123456789abcdefghij";
const machine = (over: Record<string, unknown> = {}) => ({
  id: M1,
  name: "lab-mac",
  online: true,
  last_seen: Date.now(),
  folders: ["/home/me"],
  mode: "safe",
  agents: ["claude-code"],
  cli_version: "sessionpipe 0.14.2",
  modes: ["waiter"],
  passkey_ids: ["k1"],
  key_types: ["passkey", "device"],
  ...over,
});

/** A hub over a spacesheep, an account connected on it, and a page's backend on that. */
function rig(o: { features?: string[]; cache?: KeptCache; noStorage?: boolean } = {}) {
  /** The databases the backend deleted by name (a cache of its own is handed in). */
  const deletedDbs: string[] = [];
  const idb = o.cache
    ? ({ deleteDatabase: (name: string) => void deletedDbs.push(name) } as unknown as IDBFactory)
    : null;
  const ss = new FakeSpacesheep();
  ss.machines = [machine()];
  const hub = new HubStandIn({
    upstream: { origin: "https://spacesheep.test", ask: (req) => ss.handle(req) },
    ...(o.features ? { features: o.features } : {}),
  });
  hub.rxBase = (id) => `https://rx.test/${id}`;
  hub.add("me@example.com", ss.key);
  const asked: string[] = [];
  /** Each file's request to the hub's files door: the signal it went with, and its name header. */
  const fileAsks: { signal: AbortSignal | null; name: string | null }[] = [];
  /** What becomes of the next sends between the page and spacesheep, first in first out:
   *  `lost`: the hub's time ran out and spacesheep never had it; `unheard`: spacesheep took
   *  it and its answer never came back in the hub's time; `dropped`: the app's own
   *  protocol failed the request after spacesheep took it. */
  const sendFaults: ("lost" | "unheard" | "dropped")[] = [];
  /** While set, the answer to a send that reached spacesheep is held back until it resolves. */
  const hold: { until: Promise<void> | null } = { until: null };
  const timedOut = (): Response =>
    new Response(JSON.stringify({ hub: true, reason: "timeout", error: "spacesheep did not answer in time." }), {
      status: 504,
      headers: { "content-type": "application/json", "x-sessionpipe-hub": "timeout" },
    });
  const fetchDoors = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const id = u.pathname.split("/")[1]!;
    const path = u.pathname.slice(id.length + 1) + u.search;
    asked.push(`${init?.method ?? "GET"} ${path.split("?")[0]}`);
    const fault = init?.method === "POST" && path.endsWith("/jobs") ? sendFaults.shift() : undefined;
    if (fault === "lost") return timedOut();
    if (fault) {
      await hub.door(id, { method: "POST", path, body: String(init?.body) });
      if (fault === "dropped") throw new TypeError("Load failed");
      return timedOut();
    }
    // A file's bytes come as bytes, with the two headers the files door reads.
    const bytes = init?.body instanceof Uint8Array ? init.body : null;
    const h = new Headers(init?.headers);
    if (bytes) fileAsks.push({ signal: init?.signal ?? null, name: h.get("x-file-name") });
    const a: FakeAnswer = await hub.door(id, {
      method: init?.method ?? "GET",
      path,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
      ...(bytes
        ? {
            bytes,
            headers: {
              "content-type": h.get("content-type") ?? "",
              ...(h.has("x-file-name") ? { "x-file-name": h.get("x-file-name")! } : {}),
            },
          }
        : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    // A send's answer is on its way back, and takes its time.
    if (init?.method === "POST" && hold.until) await hold.until;
    return new Response(a.status === 204 ? null : a.body, { status: a.status, headers: a.headers });
  }) as typeof fetch;
  /** Documents the hub cannot read: each name fails this many times more (an `io` error). */
  const failGet = new Map<string, number>();
  /** Every document write asked of the hub, by name. */
  const sets: string[] = [];
  const calls: ShellCalls = {
    status: () => hub.invoke("acct_status") as never,
    disconnect: (id) => hub.invoke("acct_disconnect", { id }).catch((e) => Promise.reject(e.toJSON())) as never,
    deviceAsk: (id) => hub.invoke("acct_device_ask", { id }).catch((e) => Promise.reject(e.toJSON())) as never,
    docGet: (id, name) => {
      const left = failGet.get(name) ?? 0;
      if (left > 0) {
        failGet.set(name, left - 1);
        return Promise.reject({ code: "io", message: "The document could not be read." });
      }
      return hub.invoke("acct_doc_get", { id, name });
    },
    docSet: (id, name, value) => {
      sets.push(name);
      return hub.invoke("acct_doc_set", { id, name, value }) as never;
    },
    docDelete: (id, name) => hub.invoke("acct_doc_delete", { id, name }) as never,
    onAccount: async (fn) => hub.on((event, payload) => event === "account" && fn(payload as never)),
    needs: (id, sessions) => hub.invoke("acct_needs", { id, sessions }),
  };
  const notices: AccountNotice[] = [];
  /** The page's own storage, as the backend used it: "forget <sessions>", "wipe <id> [<sessions>]". */
  const local: string[] = [];
  /** What it holds, across launches (a wipe empties it). */
  const stored = new Map<string, string>();
  /** Each time the backend said the account is gone: the hub's answer, or null. */
  const gone: unknown[] = [];
  let backend: AccountBackend | null = null;
  const start = async (): Promise<AccountBackend> => {
    const shell = accountShell(hub.contract()) as AccountShell;
    backend = await startAccountBackend({
      shell,
      calls,
      fetch: fetchDoors,
      idb,
      ...(o.cache ? { cache: o.cache } : {}),
      local: {
        forget: (sessions) => void local.push(`forget ${sessions.join(",")}`),
        wipe: (id, sessions, w) => {
          local.push(`wipe ${id} [${sessions.join(",")}]${w.conveniences ? " and the conveniences" : ""}`);
          for (const k of [...stored.keys()]) if (k.endsWith(`.${id}`)) stored.delete(k);
        },
        read: (key) => stored.get(key) ?? null,
        write: (key, value) => {
          if (o.noStorage) return false;
          stored.set(key, value);
          return true;
        },
      },
      onGone: (d) => void gone.push(d),
      notice: (n) => notices.push(n),
    });
    return backend;
  };
  return {
    ss,
    hub,
    asked,
    fileAsks,
    notices,
    calls,
    failGet,
    sets,
    local,
    stored,
    deletedDbs,
    gone,
    sendFaults,
    hold,
    start,
    stop: () => backend?.stop(),
  };
}

/** The frames a page gets from a stream it opened. */
function listen(b: AccountBackend) {
  const frames: StreamMessage[] = [];
  const off = b.transport.openStream({ onMessage: (m) => frames.push(m), onOpen: () => {}, onError: () => {} });
  const last = <K extends StreamMessage["kind"]>(kind: K) =>
    [...frames].reverse().find((m): m is Extract<StreamMessage, { kind: K }> => m.kind === kind);
  return { frames, off, last };
}

let nonces = 0;
/** A signed send, each with a nonce of its own (spacesheep takes a command once). */
const signed = (session: string, text = "hello") => ({
  machineId: M1,
  cmd: JSON.stringify({
    v: 1,
    t: "sessionpipe.control",
    machine: M1,
    kind: "prompt",
    session,
    text,
    nonce: `n-${++nonces}`,
    iat: Date.now(),
  }),
  csig: "sig",
  grant: { str: "g", cred: "k1", sig: "s" },
  from: session,
});
const post = (b: AccountBackend, path: string, body: unknown) =>
  b.answer(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("a page's own backend on a spacesheep account", () => {
  let r: ReturnType<typeof rig>;
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    r = rig();
  });
  afterEach(() => {
    r.stop();
    vi.useRealTimers();
  });

  it("shows the board from the relay, a session's page, the feed and the machines, and then what happens live", async () => {
    const s = new Session("s-1");
    // The session ran on the paired computer: its events name it.
    const on = { tier: 2 as const, session: { machine: "lab-mac" } };
    r.ss.push([
      s.ev("session.started", { source: "startup" }, on),
      s.ev("turn.started", { turn_id: "t1" }, on),
      s.ev("turn.transcript", { turn: 1, user: "fix the flaky login test", assistant: "done" }, on),
    ]);
    const b = await r.start();
    const page = listen(b);
    await tick(400);
    const snap = page.last("snapshot")!.snapshot;
    expect(snap.sessions.map((x) => x.id)).toEqual(["s-1"]);
    expect(snap.sessions[0]!.source).toBe("spacesheep");
    expect(
      snap.machines.map((m) => [m.name, m.control?.machineId, m.control?.online, m.control?.remote?.rpId]),
    ).toEqual([["lab-mac", M1, true, "spacesheep.test"]]);
    expect(snap.labels).toMatchObject({ rev: 0 });
    expect(snap.marks?.since).toBeTruthy();
    expect(snap.limits).toEqual([]);
    const detail = await b.transport.session("claude-code", "s-1", { tail: true, limit: 50 });
    expect(detail.events.map((e) => e.type)).toEqual(["session.started", "turn.started", "turn.transcript"]);
    expect((await b.transport.feed({ limit: 10 })).events).toHaveLength(3);
    await expect(b.transport.session("claude-code", "nope", {})).rejects.toMatchObject({ status: 404 });
    const info = await b.transport.info();
    expect(info.sources.spacesheep).toMatchObject({
      origin: "https://spacesheep.test",
      email: "me@example.com",
      state: "ok",
      cursor: 3,
    });
    expect(info.control).toMatchObject({ rpId: "spacesheep.test", machines: 1, keyTypes: ["passkey", "device"] });

    // Live: one event, one frame; no board is sent again for it.
    const boards = page.frames.filter((m) => m.kind === "snapshot").length;
    r.ss.push([s.ev("tool.started", { tool: "Bash", call_id: "c1" }, on)]);
    await tick(6000);
    expect(page.last("event")?.event.type).toBe("tool.started");
    expect(page.frames.filter((m) => m.kind === "snapshot")).toHaveLength(boards);
    expect(b.view()).toMatchObject({
      state: "ok",
      catching: false,
      cache: "memory",
      relay: { state: "ok", cursor: 4 },
    });
    // Only the doors were asked of the hub, and only the three that read.
    expect([...new Set(r.asked)].sort()).toEqual([
      "GET /api/sessionpipe/v1/relay",
      "GET /api/sessionpipe/v1/relay/machines",
    ]);
    page.off();
  });

  it("reads a long history as one board, drawn once it is in, not a frame an event", async () => {
    const all = Array.from({ length: 5 }, (_, i) => new Session(`s-${i}`)).flatMap((s) =>
      Array.from({ length: 260 }, (_, n) =>
        s.ev(n ? "tool.started" : "session.started", { call_id: `c${n}` }, { tier: 2 }),
      ),
    );
    r.ss.push(all);
    const b = await r.start();
    const page = listen(b);
    await tick(300);
    expect(b.view()).toMatchObject({ catching: false, store: { events: 1300, sessions: 5 } });
    expect(page.frames.filter((m) => m.kind === "event")).toEqual([]);
    expect(page.frames.filter((m) => m.kind === "snapshot")).toHaveLength(1);
    expect(page.last("snapshot")!.snapshot.sessions).toHaveLength(5);
    expect(b.view().firstBoardMs).not.toBeNull();
    page.off();
  });

  describe("history of more than one page", () => {
    /** A question asked in the first of three pages and answered in the third: read from
     *  part of the history, the session needs the person; with all of it, nobody does. */
    const answeredLater = () => {
      const asked = new Session("s-asked");
      const busy = new Session("s-busy");
      return [
        asked.ev("session.started", {}, { tier: 2 }),
        asked.ev("turn.started", { turn_id: "t1" }, { tier: 2 }),
        asked.ev(
          "attention.needed",
          { attention_id: "a1", kind: "permission", tool: "Bash", message: "Bash rm -rf build" },
          { tier: 2 },
        ),
        busy.ev("session.started", {}, { tier: 2 }),
        ...Array.from({ length: 1000 }, (_, i) => busy.ev("tool.started", { call_id: `c${i}` }, { tier: 2 })),
        asked.ev("attention.cleared", { attention_id: "a1" }, { tier: 2 }),
        asked.ev("turn.ended", { turn_id: "t1" }, { tier: 2 }),
      ];
    };
    /** The relay's reads: at spacesheep's limit while `limited` (a second's wait); past the
     *  first one answered, held until `release`, or failed while `failing`. */
    const gate = () => {
      const g = { release: () => {}, failing: false, limited: false };
      let reads = 0;
      const held = new Promise<void>((y) => {
        g.release = y;
      });
      const handle = r.ss.handle.bind(r.ss);
      r.ss.handle = async (req: FakeRequest) => {
        if (!req.path.startsWith("/api/sessionpipe/v1/relay?")) return handle(req);
        if (g.limited)
          return {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "1" },
            body: JSON.stringify({ error: "Too many requests.", code: "rate_limited" }),
          };
        if (reads++ === 0) return handle(req);
        if (g.failing) return { status: 503, headers: {}, body: "" };
        await held;
        return handle(req);
      };
      return g;
    };
    const boards = (frames: StreamMessage[]) =>
      frames.filter((m): m is Extract<StreamMessage, { kind: "snapshot" }> => m.kind === "snapshot");

    it("is one board, drawn once it is in, and the hub's first list is of that board", async () => {
      r.ss.push(answeredLater());
      const g = gate();
      const b = await r.start();
      const page = listen(b);
      await tick(3000);
      // A page in and more to come: behind, nothing drawn, nothing handed to the hub.
      expect(b.view()).toMatchObject({ catching: true, behind: true, store: { sessions: 2 } });
      expect(page.frames.filter((m) => m.kind === "snapshot" || m.kind === "event")).toEqual([]);
      expect(r.hub.needs).toEqual([]);
      g.release();
      await tick(3000);
      expect(b.view()).toMatchObject({ catching: false, behind: false, store: { sessions: 2 } });
      expect(b.view().caughtUpMs).not.toBeNull();
      const [only, ...more] = boards(page.frames);
      expect(more).toEqual([]);
      expect(only!.snapshot.sessions.find((s) => s.id === "s-asked")?.state).toBe("idle");
      // The hub's starting point is the board with history in: nobody needs the person.
      expect(r.hub.needs).toEqual([{ id: expect.any(String), sessions: [] }]);
      page.off();
    });

    it("stalls part-way: nothing is drawn, the page is told why, and history still comes as one board", async () => {
      r.ss.push(answeredLater());
      const g = gate();
      g.failing = true;
      const b = await r.start();
      const told: string[] = [];
      const off = b.transport.openStream({
        onOpen: () => told.push("open"),
        onMessage: (m) => m.kind === "snapshot" && told.push("snapshot"),
        onError: () => told.push("down"),
        onWait: () => told.push("wait"),
      });
      await tick(3000);
      expect(b.view()).toMatchObject({ relay: { state: "offline" }, catching: true });
      expect(told).toEqual(["open", "down"]);
      // Read again: no longer down, and still nothing drawn until the last page.
      g.failing = false;
      g.release();
      await tick(30_000);
      expect(b.view()).toMatchObject({ relay: { state: "ok" }, catching: false, behind: false });
      expect(told).toEqual(["open", "down", "wait", "snapshot"]);
      expect(r.hub.needs).toEqual([{ id: expect.any(String), sessions: [] }]);
      off();
    });

    it("the first read at spacesheep's limit, then a long history: the empty board, held while the rest is read", async () => {
      r.ss.push(answeredLater());
      const g = gate();
      g.limited = true;
      const b = await r.start();
      const told: string[] = [];
      const off = b.transport.openStream({
        onOpen: () => told.push("open"),
        onMessage: (m) => m.kind === "snapshot" && told.push(`board of ${m.snapshot.sessions.length}`),
        onError: () => told.push("down"),
        onWait: () => told.push("wait"),
      });
      await tick(400);
      // Nothing was read: the board is what is here (none), and the page says the limit.
      expect(b.view()).toMatchObject({ relay: { state: "limited" }, catching: true, behind: false });
      expect(told).toEqual(["open", "board of 0", "wait"]);
      // The limit lifts into history of three pages: behind (the page shows its loading
      // rows over that empty board, pages/Board.tsx), and nothing is drawn or handed on.
      g.limited = false;
      await tick(3000);
      expect(b.view()).toMatchObject({ relay: { state: "ok" }, catching: true, behind: true });
      expect(b.view().behindSince).toEqual(expect.any(Number));
      expect(told).toEqual(["open", "board of 0", "wait", "wait"]);
      expect(r.hub.needs).toEqual([]);
      g.release();
      await tick(3000);
      expect(b.view()).toMatchObject({ catching: false, behind: false, behindSince: null });
      expect(told).toEqual(["open", "board of 0", "wait", "wait", "board of 2"]);
      expect(r.hub.needs).toEqual([{ id: expect.any(String), sessions: [] }]);
      off();
    });

    it("a key refused part-way: what is here is drawn, and none of it is handed to the hub", async () => {
      r.ss.push(answeredLater());
      const g = gate();
      const b = await r.start();
      const page = listen(b);
      await tick(3000);
      expect(b.view()).toMatchObject({ behind: true });
      r.ss.revoked = true;
      g.release();
      await tick(3000);
      expect(b.view()).toMatchObject({ relay: { state: "unauthorized" }, catching: false, behind: false });
      // Part of the history: the question is still open in it.
      const [only, ...more] = boards(page.frames);
      expect(more).toEqual([]);
      expect(only!.snapshot.sessions.find((s) => s.id === "s-asked")?.state).toBe("needs_you");
      expect(r.hub.needs).toEqual([]);
      page.off();
    });

    it("a list about to be handed on as history comes again is not: the board that ends it is", async () => {
      const asked = new Session("s-asked");
      const busy = new Session("s-busy");
      r.ss.push([
        asked.ev("session.started", {}, { tier: 2 }),
        asked.ev("turn.started", { turn_id: "t1" }, { tier: 2 }),
      ]);
      const b = await r.start();
      await tick(3000);
      expect(r.hub.needs.map((x) => x.sessions)).toEqual([[]]);
      // A question comes on its own, live (its list is said shortly), and a backlog right
      // behind it that ends by answering it.
      r.ss.push([
        asked.ev(
          "attention.needed",
          { attention_id: "a1", kind: "permission", tool: "Bash", message: "Bash rm -rf build" },
          { tier: 2 },
        ),
      ]);
      const backlog = [
        busy.ev("session.started", {}, { tier: 2 }),
        ...Array.from({ length: 1000 }, (_, i) => busy.ev("tool.started", { call_id: `c${i}` }, { tier: 2 })),
        asked.ev("attention.cleared", { attention_id: "a1" }, { tier: 2 }),
      ];
      let release = () => {};
      const held = new Promise<void>((y) => {
        release = y;
      });
      let reads = 0;
      const handle = r.ss.handle.bind(r.ss);
      r.ss.handle = async (req: FakeRequest) => {
        if (!req.path.startsWith("/api/sessionpipe/v1/relay?")) return handle(req);
        if (reads++ === 0) r.ss.push(backlog);
        else await held;
        return handle(req);
      };
      await tick(30_000);
      expect(b.view()).toMatchObject({ catching: true, behind: true });
      // The question was never handed on: the list it was in waited, and history came first.
      expect(r.hub.needs.map((x) => x.sessions)).toEqual([[]]);
      release();
      await tick(3000);
      expect(b.view()).toMatchObject({ catching: false, behind: false });
      expect(r.hub.needs.map((x) => x.sessions)).toEqual([[]]);
    });

    it("after a long time away: the kept board, held while the rest is read, then one board", async () => {
      const cache = keptCache();
      r = rig({ cache });
      const s = new Session("s-kept");
      r.ss.push([s.ev("session.started", {}, { tier: 2 }), s.ev("turn.started", { turn_id: "t1" }, { tier: 2 })]);
      let b = await r.start();
      await tick(400);
      await b.flushed();
      b.stop();
      const lists = r.hub.needs.length;
      r.ss.push(answeredLater());
      const g = gate();
      b = await r.start();
      const page = listen(b);
      await tick(3000);
      // The kept board is on the page at once; what was read since is not, nor handed on.
      expect(b.view()).toMatchObject({ restored: { events: 2 }, behind: true, store: { sessions: 3 } });
      expect(boards(page.frames).map((m) => m.snapshot.sessions.map((x) => x.id))).toEqual([["s-kept"]]);
      expect(r.hub.needs).toHaveLength(lists);
      // The app back in front (a stream opened again): the page keeps the board it has.
      const told: string[] = [];
      const again = b.transport.openStream({
        onOpen: () => told.push("open"),
        onMessage: (m) => m.kind === "snapshot" && told.push("snapshot"),
        onError: () => told.push("down"),
        onWait: () => told.push("wait"),
      });
      await tick(50);
      expect(told).toEqual(["open", "wait"]);
      g.release();
      await tick(3000);
      expect(b.view()).toMatchObject({ catching: false, behind: false });
      expect(boards(page.frames)).toHaveLength(2);
      expect(told).toEqual(["open", "wait", "snapshot"]);
      expect(r.hub.needs.slice(lists)).toEqual([{ id: expect.any(String), sessions: [] }]);
      again();
      page.off();
    });

    it("a launch with little to read is never behind: the kept board, then one quiet update", async () => {
      const cache = keptCache();
      r = rig({ cache });
      const s = new Session("s-kept");
      r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
      let b = await r.start();
      await tick(400);
      await b.flushed();
      b.stop();
      r.ss.push(Array.from({ length: 120 }, (_, i) => s.ev("tool.started", { call_id: `c${i}` }, { tier: 2 })));
      b = await r.start();
      const views: boolean[] = [];
      b.subscribe(() => views.push(b.view().behind));
      const page = listen(b);
      await tick(3000);
      expect(b.view()).toMatchObject({ catching: false, behind: false, store: { events: 121 } });
      expect(views).not.toContain(true);
      expect(boards(page.frames)).toHaveLength(2);
      page.off();
    });
  });

  it("sends a signed message through the jobs door with only what the door takes, and follows its job", async () => {
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    const page = listen(b);
    await tick(400);
    const res = await post(b, "/api/ui/control/send", signed("claude-code:s-1"));
    expect(res.status).toBe(201);
    const row = (await res.json()) as ControlActivity;
    expect(row).toMatchObject({
      kind: "prompt",
      machineId: M1,
      session: "claude-code:s-1",
      text: "hello",
      from: "claude-code:s-1",
    });
    // What spacesheep got: the signed bytes and the four names, nothing of the page's own.
    expect(Object.keys(r.ss.jobs[0]!.sent).sort()).toEqual(["cmd", "confirm", "csig", "grant"]);
    expect(r.hub.log.filter((l) => l.startsWith("POST"))).toEqual([`POST /api/machines/${M1}/jobs 202`]);
    r.ss.settle(1, "running");
    await tick(3100);
    expect(page.last("control")?.message).toMatchObject({ id: row.id, outcome: "taken" });
    r.ss.settle(1, "refused", { code: "folder", note: "That folder isn't allowed." });
    await tick(3100);
    expect(page.last("control")?.message).toMatchObject({
      outcome: "refused",
      code: "folder",
      detail: "That folder isn't allowed.",
    });
    const activity = (await (await b.answer("/api/ui/control/activity?limit=5")).json()) as {
      activity: ControlActivity[];
    };
    expect(activity.activity.map((a) => a.id)).toEqual([row.id]);
    page.off();
  });

  it("takes a picture through the files door: the entry a command names, spacesheep's hash held against the page's own", async () => {
    const b = await r.start();
    await tick(400);
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const own = await fileSha256(PNG);
    const up = async (name = "kiwi.png", type = "image/png") => {
      const res = await b.answer(`/api/ui/control/files?name=${encodeURIComponent(name)}&machine=${M1}`, {
        method: "POST",
        headers: { "content-type": type, accept: "application/json" },
        body: PNG.slice().buffer,
      });
      return [res.status, await res.json()];
    };
    // Once NOT_HERE: now the files door, with the bytes, the type and the name.
    expect(await up("Screenshot at 10.41 PM.png")).toEqual([
      201,
      { name: "Screenshot at 10.41 PM.png", type: "image/png", size: PNG.length, sha256: own },
    ]);
    expect(r.ss.files).toEqual([
      { sha256: own, size: PNG.length, type: "image/png", name: "Screenshot at 10.41 PM.png" },
    ]);
    expect(r.hub.log.filter((l) => l.startsWith("POST"))).toEqual(["POST /api/machines/files 200"]);
    expect(b.asked.get("POST /api/ui/control/files")).toBe(201);

    const answer = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
      r.ss.fileAnswer = {
        status,
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      };
    };
    // Another hash than the page's: not signed.
    answer(200, { sha256: "A".repeat(43), size: PNG.length, type: "image/png" });
    expect(await up()).toEqual([502, { reason: "not_whole", error: "The picture didn't arrive whole. Try again." }]);
    // spacesheep's refusals, in words.
    answer(401, { error: "Unknown or revoked API key.", code: "unauthorized" });
    expect(await up()).toEqual([
      502,
      { reason: "spacesheep_refused", error: "spacesheep.dev can't take pictures from here yet." },
    ]);
    answer(415, { error: "That file isn't the picture its type says.", code: "not_a_picture" });
    expect(await up()).toEqual([415, { reason: "not_an_image", error: "That file isn't a picture." }]);
    answer(429, { error: "rate_limited", retry_after: 125 }, { "retry-after": "125" });
    expect(await up()).toEqual([
      429,
      {
        reason: "rate_limited",
        error: "That's a lot of pictures in a short time. Try again in 3 minutes.",
        retry_after: 125,
      },
    ]);
    // A 401 there marks nothing: the relay reads on.
    expect(r.hub.log.some((l) => l.includes("unauthorized"))).toBe(false);
    // The hub of an app from before the files door.
    r.hub.filesDoor = false;
    expect(await up()).toEqual([
      501,
      { reason: "no_door", error: "This app can't send pictures yet. Update the app." },
    ]);
    // Never a body the page did not give, nor a type that is none.
    const none = await b.answer(`/api/ui/control/files?name=x.png&machine=${M1}`, { method: "POST" });
    expect(none.status).toBe(415);
    // A name a computer would refuse is refused here, as the receiver refuses it, before
    // anything goes to spacesheep or is signed.
    r.hub.filesDoor = true;
    const posts = r.hub.log.filter((l) => l.startsWith("POST")).length;
    for (const name of [".env", "", "a/b.png", "x".repeat(201), "tab\there.png"]) {
      const [status, body] = await up(name, "text/plain");
      expect([status, (body as { reason: string }).reason], JSON.stringify(name)).toEqual([400, "bad_name"]);
    }
    expect(r.hub.log.filter((l) => l.startsWith("POST")).length).toBe(posts);
  });

  it("hands a picture's stop on to the hub: one the page lets go of ends its request there", async () => {
    const b = await r.start();
    await tick(400);
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
    const up = (signal: AbortSignal) =>
      b.answer(`/api/ui/control/files?name=kiwi.png&machine=${M1}`, {
        method: "POST",
        headers: { "content-type": "image/png", accept: "application/json" },
        body: PNG.slice().buffer,
        signal,
      });
    const going = new AbortController();
    expect((await up(going.signal)).status).toBe(201);
    expect(r.fileAsks).toHaveLength(1);
    // The very stop the page holds: letting the picture go aborts the hub's request.
    expect(r.fileAsks[0]!.signal?.aborted).toBe(false);
    going.abort();
    expect(r.fileAsks[0]!.signal?.aborted).toBe(true);
    // One let go of before it went asks the hub nothing.
    const gone = new AbortController();
    gone.abort();
    expect((await up(gone.signal)).status).toBe(502);
    expect(r.fileAsks).toHaveLength(1);
  });

  it("takes a picture whose name is too long for the hub's header: it goes without one, under the page's name", async () => {
    const b = await r.start();
    await tick(400);
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
    // 196 characters and its extension: 200, as a name may be, and 1 764 bytes encoded.
    const name = `${"猫".repeat(196)}.png`;
    expect(name.length).toBe(200);
    expect(encodeURIComponent(name).length).toBeGreaterThan(1024);
    const res = await b.answer(`/api/ui/control/files?name=${encodeURIComponent(name)}&machine=${M1}`, {
      method: "POST",
      headers: { "content-type": "image/png", accept: "application/json" },
      body: PNG.slice().buffer,
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ name, type: "image/png", size: PNG.length, sha256: await fileSha256(PNG) });
    expect(r.fileAsks.at(-1)!.name).toBeNull();
    // A name that fits goes with it, as before.
    const short = `${"猫".repeat(100)}.png`;
    const ok = await b.answer(`/api/ui/control/files?name=${encodeURIComponent(short)}&machine=${M1}`, {
      method: "POST",
      headers: { "content-type": "image/png", accept: "application/json" },
      body: PNG.slice().buffer,
    });
    expect(ok.status).toBe(201);
    expect(r.fileAsks.at(-1)!.name).toBe(encodeURIComponent(short));
  });

  it("gives a refusal the shape the page reads: spacesheep's hold, the hub's own word, a machine that is not there", async () => {
    const b = await r.start();
    await tick(400);
    r.ss.sendAnswers.push(() => ({
      status: 409,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: "confirm",
        error: "Confirm with your passkey to send this: it is unusual.",
        why: "it is unusual",
      }),
    }));
    let res = await post(b, "/api/ui/control/send", signed("claude-code:s-1"));
    expect([res.status, await res.json()]).toEqual([
      422,
      {
        reason: "Confirm with your passkey to send this: it is unusual.",
        code: "confirm_required",
        detail: "it is unusual",
      },
    ]);
    // The confirm alone, with the number a person matched beside it, is what the door takes.
    const confirmed = {
      machineId: M1,
      cmd: signed("claude-code:s-1").cmd,
      confirm: { cred: "k1", sig: "s" },
      match: "0417",
    };
    res = await post(b, "/api/ui/control/send", confirmed);
    expect(res.status).toBe(201);
    expect(r.ss.jobs[0]!.sent).toMatchObject({ confirm: { cred: "k1" }, match: "0417", csig: null, grant: null });

    // The hub can make no connection to spacesheep: nothing of the command left the phone.
    // Not sent, in the hub's words, asked once, and nothing waits to be asked again.
    r.hub.down = true;
    const jobs = r.ss.jobs.length;
    const posts = r.asked.filter((x) => x.startsWith("POST ")).length;
    res = await post(b, "/api/ui/control/send", signed("claude-code:s-1"));
    expect([res.status, await res.json()]).toEqual([
      502,
      { reason: "spacesheep could not be reached.", code: "hub_not_sent" },
    ]);
    expect(r.asked.filter((x) => x.startsWith("POST ")).length - posts).toBe(1);
    expect(r.ss.jobs).toHaveLength(jobs);
    expect((await b.transport.controlActivity!(10)).filter((x) => x.unheard)).toEqual([]);
    r.hub.down = false;
    // A connection was made and the answer stopped on its way: nobody knows whether a job
    // was made. Asked again twice, then the hub's words under the code that says nobody
    // knows, never a 401 or a hold.
    r.hub.stopped = true;
    const unreached = post(b, "/api/ui/control/send", signed("claude-code:s-1"));
    await tick(7000);
    res = await unreached;
    const dark = (await res.json()) as ControlActivity;
    expect(res.status).toBe(201);
    expect(dark).toMatchObject({
      code: "hub_unknown",
      detail: "spacesheep could not be reached.",
      unheard: { state: "asking" },
    });
    expect(dark.outcome).toBeUndefined();
    r.hub.stopped = false;
    // Reached again, the same bytes are asked once more and taken: the row is a send like any other.
    await tick(9000);
    const lit = (await b.transport.controlActivity!(10)).find((a) => a.id === dark.id)!;
    expect(lit.unheard).toBeUndefined();
    expect(lit.code).toBeUndefined();
    // The hub's room is full twice, then it goes.
    r.hub.busy = 2;
    const sent = post(b, "/api/ui/control/send", signed("claude-code:s-1"));
    await tick(2500);
    expect((await sent).status).toBe(201);
    res = await post(b, "/api/ui/control/send", { ...signed("claude-code:s-1"), machineId: "m_nobodynobodynobody" });
    expect(res.status).toBe(404);
  });

  it("a revoked key is spacesheep's own 401 and nothing else: said at once, the waiting send marked, nothing read after", async () => {
    const b = await r.start();
    await tick(400);
    expect((await post(b, "/api/ui/control/send", signed("claude-code:s-1"))).status).toBe(201);
    r.ss.revoked = true;
    const res = await post(b, "/api/ui/control/send", signed("claude-code:s-1"));
    expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([502, "spacesheep_unauthorized"]);
    expect(b.view()).toMatchObject({ state: "unauthorized", relay: { state: "unauthorized" } });
    expect(b.transport.controlActivity && (await b.transport.controlActivity(5))[0]).toMatchObject({
      unfollowed: "revoked",
    });
    const before = r.asked.length;
    await tick(120_000);
    expect(r.asked.length).toBe(before);
  });

  it("keeps project stars and display moves in the account hub across launches", async () => {
    r.ss.push([new Session("s-1").ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    const page = listen(b);
    await tick(400);
    const patch = {
      starredProjects: { "repo:atlas/web": true },
      projectOverrides: { "claude-code:s-1": "repo:atlas/web" },
    };
    await b.transport.patchArrangement(patch);
    await b.flushed();
    page.off();
    b.stop();
    const again = await r.start();
    expect(await again.transport.arrangement()).toMatchObject({
      starredProjects: ["repo:atlas/web"],
      projectOverrides: patch.projectOverrides,
    });
    again.stop();
  });

  it("keeps the person's labels and marks and the sends still on their way in the hub's documents, and reads them back", async () => {
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    let b = await r.start();
    const page = listen(b);
    await tick(400);
    expect(
      await b.transport.patchLabels({ sessions: { "claude-code:s-1": "red" }, names: { red: "Urgent" } }),
    ).toMatchObject({ rev: 1 });
    expect(page.last("labels")?.labels.sessions).toEqual({ "claude-code:s-1": "red" });
    await expect(b.transport.patchLabels({ sessions: { "claude-code:unknown": "red" } })).rejects.toMatchObject({
      status: 404,
      message: "not_found",
    });
    const at = new Date(Date.now() + 1000).toISOString();
    expect((await b.transport.patchMarks({ read: { "claude-code:s-1": at } })).read).toEqual({ "claude-code:s-1": at });
    expect((await post(b, "/api/ui/control/send", signed("claude-code:s-1"))).status).toBe(201);
    await b.flushed();
    const account = [...r.hub.accounts.values()][0]!;
    expect([...account.docs.keys()].sort()).toEqual(["labels", "marks", "sends"]);
    // Nothing that signed the send is in what was kept.
    expect(account.docs.get("sends")).not.toMatch(/"csig"|"grant"|nonce/);
    page.off();
    b.stop();

    // The app is opened again: the same documents, and the send is followed to its end.
    b = await r.start();
    const again = listen(b);
    await tick(400);
    expect(again.last("snapshot")!.snapshot.labels?.sessions).toEqual({ "claude-code:s-1": "red" });
    expect(again.last("snapshot")!.snapshot.marks?.read).toEqual({ "claude-code:s-1": at });
    expect(again.frames.filter((m) => m.kind === "control")).toHaveLength(1);
    r.ss.settle(1, "done");
    await tick(3200);
    expect(again.last("control")?.message).toMatchObject({ outcome: "delivered" });
    again.off();
  });

  it("a session the account forgot is gone from what the phone keeps, and does not come back at the next start", async () => {
    const cache = keptCache();
    r = rig({ cache });
    const kept = new Session("s-kept");
    const gone = new Session("s-gone");
    r.ss.push([
      kept.ev("session.started", {}, { tier: 2 }),
      gone.ev("session.started", {}, { tier: 2 }),
      gone.ev("turn.transcript", { turn: 1, user: "the prompt nobody should keep", assistant: "ok" }, { tier: 2 }),
    ]);
    let b = await r.start();
    await tick(400);
    expect(b.view().store.sessions).toBe(2);
    expect(JSON.stringify(cache.events())).toContain("the prompt nobody should keep");
    // More of it arrives, and in the same page the account forgets the session.
    r.ss.push([
      gone.ev("turn.transcript", { turn: 2, user: "one more line of it", assistant: "ok" }, { tier: 2 }),
      gone.ev("session.forgotten", {}, { tier: 2 }),
      kept.ev("turn.started", { turn_id: "t1" }, { tier: 2 }),
    ]);
    await tick(30_000);
    expect(b.view().store.sessions).toBe(1);
    // Nothing of it is kept: not the page it came in on, not the one it left in.
    expect(cache.forgotten).toEqual([["claude-code:s-gone"]]);
    const text = JSON.stringify(cache.pages());
    expect(text).not.toContain("s-gone");
    expect(text).not.toContain("the prompt nobody should keep");
    expect(text).not.toContain("one more line of it");
    expect(cache.events().map((e) => e.session.id)).toEqual(["s-kept", "s-kept"]);
    // The next start reads what was kept: the session is not back, and stays away once the
    // relay (read on from the kept cursor, past the forget) has answered.
    b.stop();
    b = await r.start();
    const page = listen(b);
    await tick(400);
    expect(b.view()).toMatchObject({ restored: { events: 2 }, store: { sessions: 1 } });
    await tick(30_000);
    expect(b.view().store.sessions).toBe(1);
    expect(page.last("snapshot")!.snapshot.sessions.map((x) => x.id)).toEqual(["s-kept"]);
    page.off();
  });

  it("a session forgotten and then gone on with in one page keeps, here too, what came after the forget", async () => {
    const cache = keptCache();
    r = rig({ cache });
    const old = new Session("s-again");
    r.ss.push([
      old.ev("session.started", {}, { tier: 2 }),
      old.ev("turn.transcript", { turn: 1, user: "before the forget", assistant: "ok" }, { tier: 2 }),
    ]);
    let b = await r.start();
    await tick(400);
    // The forget, and the session going on after it (its outbox gone, so seq starts again at 0).
    const again = new Session("s-again");
    r.ss.push([
      old.ev("session.forgotten", {}, { tier: 2 }),
      again.ev("session.started", {}, { tier: 2 }),
      again.ev("turn.transcript", { turn: 1, user: "after the forget", assistant: "ok" }, { tier: 2 }),
    ]);
    await tick(30_000);
    expect(b.view().store.sessions).toBe(1);
    const text = JSON.stringify(cache.pages());
    expect(text).not.toContain("before the forget");
    expect(text).toContain("after the forget");
    b.stop();
    b = await r.start();
    await tick(400);
    expect(b.view()).toMatchObject({ restored: { events: 2 }, store: { sessions: 1 } });
  });

  describe("a document the hub could not read at the start", () => {
    const account = () => [...r.hub.accounts.values()][0]!;
    /** A launch that needs the documents' reads tried again: time is moved while it starts. */
    const startSlowly = async (): Promise<AccountBackend> => {
      const starting = r.start();
      await tick(1000);
      return starting;
    };
    const seed = async (): Promise<void> => {
      const one = new Session("s-1");
      const two = new Session("s-2");
      r.ss.push([one.ev("session.started", {}, { tier: 2 }), two.ev("session.started", {}, { tier: 2 })]);
      const b = await r.start();
      await tick(400);
      await b.transport.patchLabels({ sessions: { "claude-code:s-1": "red" }, names: { red: "Urgent" } });
      await b.transport.patchMarks({ read: { "claude-code:s-1": "2026-11-01T00:00:00.000Z" } });
      await b.flushed();
      b.stop();
    };

    it("once: the read is tried again and the document is there, kept on as ever", async () => {
      await seed();
      r.failGet.set("labels", 1);
      r.failGet.set("marks", 1);
      const b = await startSlowly();
      await tick(400);
      expect(r.notices.filter((n) => n.kind === "doc_unread")).toEqual([]);
      expect((await b.transport.labels()).names).toEqual({ red: "Urgent" });
      await b.transport.patchLabels({ sessions: { "claude-code:s-2": "blue" } });
      await b.flushed();
      const kept = account().docs.get("labels")!;
      expect(kept).toContain("claude-code:s-1");
      expect(kept).toContain("claude-code:s-2");
      expect(kept).toContain("Urgent");
    });

    it("every time: nothing is written over what the hub keeps, the person is told, and the next launch has it all", async () => {
      await seed();
      const before = { labels: account().docs.get("labels"), marks: account().docs.get("marks") };
      expect(before.labels).toContain("Urgent");
      r.failGet.set("labels", 9);
      r.failGet.set("marks", 9);
      r.sets.length = 0;
      let b = await startSlowly();
      await tick(400);
      expect(r.notices).toContainEqual({ kind: "doc_unread", names: ["labels", "marks"] });
      // The page works: a label set now shows now.
      await b.transport.patchLabels({ sessions: { "claude-code:s-2": "blue" }, names: { blue: "Later" } });
      await b.transport.patchMarks({ read: { "claude-code:s-2": "2026-11-02T00:00:00.000Z" } });
      expect((await b.transport.labels()).sessions).toEqual({ "claude-code:s-2": "blue" });
      await b.flushed();
      await tick(5000);
      // Not one write of either reached the hub: what it keeps is what it kept.
      expect(r.sets.filter((n) => n === "labels" || n === "marks")).toEqual([]);
      expect(account().docs.get("labels")).toBe(before.labels);
      expect(account().docs.get("marks")).toBe(before.marks);
      b.stop();
      // The next launch reads them: the label set before is there, with its name.
      r.failGet.clear();
      r.notices.length = 0;
      b = await r.start();
      await tick(400);
      expect(r.notices.filter((n) => n.kind === "doc_unread")).toEqual([]);
      expect(await b.transport.labels()).toMatchObject({
        sessions: { "claude-code:s-1": "red" },
        names: { red: "Urgent" },
      });
    });

    it("the sends too: the rows kept of earlier sends are not replaced by this launch's", async () => {
      const s = new Session("s-1");
      r.ss.push([s.ev("session.started", {}, { tier: 2, session: { machine: "lab-mac" } })]);
      let b = await r.start();
      await tick(400);
      expect((await post(b, "/api/ui/control/send", signed("claude-code:s-1", "the first"))).status).toBe(201);
      await b.flushed();
      const before = account().docs.get("sends")!;
      expect(before).toContain("the first");
      b.stop();
      r.failGet.set("sends", 9);
      b = await startSlowly();
      await tick(400);
      expect((await post(b, "/api/ui/control/send", signed("claude-code:s-1", "the second"))).status).toBe(201);
      await b.flushed();
      expect(account().docs.get("sends")).toBe(before);
      // Nothing a person keeps was unread: no notice for it.
      expect(r.notices.filter((n) => n.kind === "doc_unread")).toEqual([{ kind: "doc_unread", names: ["sends"] }]);
      // What was sent in that launch is kept beside the document, in the page's own storage...
      const beside = [...r.stored.entries()].find(([k]) => k.startsWith("sessionpipe-gui.account.sends."))!;
      expect(beside[1]).toContain("the second");
      expect(beside[1]).not.toContain("the first");
      // ...so the launch after it, with the document readable again, follows both sends.
      b.stop();
      r.failGet.delete("sends");
      b = await r.start();
      await tick(400);
      const rows = await b.transport.controlActivity!(10);
      expect(rows.map((a) => a.text).sort()).toEqual(["the first", "the second"]);
      r.ss.settle(r.ss.jobs.at(-1)!.id, "done");
      await tick(4000);
      expect((await b.transport.controlActivity!(10)).find((a) => a.text === "the second")).toMatchObject({
        outcome: "delivered",
      });
      // The document holds them all now, and nothing is kept beside it.
      await b.flushed();
      expect(account().docs.get("sends")).toContain("the second");
      expect(r.stored.get(beside[0])).toBe("");
    });
  });

  it("says so while spacesheep cannot be reached, reads at once when asked again, and is live when it answers", async () => {
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    /** What a page's stream is told, in order: "open", "snapshot", "down". */
    const told: string[] = [];
    const watch = () =>
      b.transport.openStream({
        onOpen: () => told.push("open"),
        onMessage: (m) => m.kind === "snapshot" && told.push("snapshot"),
        onError: () => told.push("down"),
      });
    let off = watch();
    await tick(400);
    expect(told).toEqual(["open", "snapshot"]);
    // spacesheep goes away: the open stream is told, once it shows.
    r.hub.down = true;
    r.ss.push([s.ev("turn.started", { turn_id: "t1" }, { tier: 2 })]);
    await tick(30_000);
    expect(b.view().relay.state).toBe("offline");
    expect(told.at(-1)).toBe("down");
    // "Retry" closes the stream and opens it again: the rows as they were, still down,
    // and the relay asked at once rather than at the end of the reader's pause.
    off();
    told.length = 0;
    const reads = () => r.asked.filter((a) => a === "GET /api/sessionpipe/v1/relay").length;
    const before = reads();
    off = watch();
    await tick(50);
    expect(told.slice(0, 3)).toEqual(["open", "snapshot", "down"]);
    expect(told.at(-1)).toBe("down");
    expect(told.filter((t) => t === "snapshot")).toHaveLength(1);
    // (A reader started anew reads, and on a failure once more before its pause begins.)
    const after = reads();
    expect(after).toBeGreaterThan(before);
    expect(after).toBeLessThanOrEqual(before + 2);
    // Asked again and again, it does not hammer: it starts anew every few seconds at most.
    for (let i = 0; i < 5; i++) {
      off();
      off = watch();
      await tick(50);
    }
    expect(reads()).toBe(after);
    // It answers: the stream that is open is handed a board, and that is live.
    r.hub.down = false;
    told.length = 0;
    await tick(60_000);
    expect(b.view().relay.state).toBe("ok");
    expect(told).toEqual(["snapshot"]);
    // A stream opened now is told nothing of a drop.
    off();
    told.length = 0;
    off = watch();
    await tick(50);
    expect(told).toEqual(["open", "snapshot"]);
    off();
  });

  it("whatever the relay says an account or a machine is called, the limits stay a document the hub takes", async () => {
    const s = new Session("s-1");
    const at = { tier: 2 as const, session: { machine: "lab-mac" } };
    const windows = [{ id: "five_hour", used_percent: 10 }];
    const events = [s.ev("session.started", {}, at)];
    // Forty reports under account ids of 40 KB each, then one under an ordinary id.
    for (let i = 0; i < 40; i++)
      events.push(s.ev("limits.observed", { account_id: `${"a".repeat(40_000)}${i}`, windows }, at));
    events.push(s.ev("limits.observed", { account_id: "me@example.com", windows }, at));
    r.ss.push(events);
    const b = await r.start();
    await tick(2000);
    await b.flushed();
    const list = ((await (await b.answer("/api/ui/limits")).json()) as { limits: { accountId?: string }[] }).limits;
    expect(list.map((e) => e.accountId)).toEqual(["me@example.com"]);
    // What the page shows is what is kept: one small document, written, not refused.
    const kept = [...r.hub.accounts.values()][0]!.docs.get("limits")!;
    expect(kept.length).toBeLessThan(2000);
    expect(kept).toContain("me@example.com");
  });

  describe("a send nobody heard the answer to", () => {
    const ready = async (): Promise<AccountBackend> => {
      const s = new Session("s-1");
      r.ss.push([s.ev("session.started", {}, { tier: 2, session: { machine: "lab-mac" } })]);
      const b = await r.start();
      await tick(400);
      return b;
    };
    /** A send, with time moved on while it works out what became of it. */
    const send = async (b: AccountBackend, body: unknown, ms = 10_000) => {
      const sending = post(b, "/api/ui/control/send", body);
      await tick(ms);
      const res = await sending;
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const sends = () => r.asked.filter((a) => a.startsWith("POST ")).length;

    it("spacesheep took it and the answer was lost: it is not said to be not sent, it is one job, and it is followed", async () => {
      const b = await ready();
      for (const fault of ["unheard", "dropped"] as const) {
        const jobs = r.ss.jobs.length;
        const before = sends();
        r.sendFaults.push(fault);
        const sent = await send(b, signed("claude-code:s-1", `once, ${fault}`));
        // Asked again with the same signed bytes, spacesheep said it had it: sent, once.
        expect(sent.status, fault).toBe(201);
        expect(sends() - before).toBe(2);
        expect(r.ss.jobs.length - jobs).toBe(1);
        const job = r.ss.jobs.at(-1)!.id;
        // The row is its job's: spacesheep's word settles it like any other.
        const row = (await b.transport.controlActivity!(10))[0]!;
        expect(row).toMatchObject({ text: `once, ${fault}`, session: "claude-code:s-1" });
        expect(row.outcome).toBeUndefined();
        r.ss.settle(job, "done");
        await tick(4000);
        expect((await b.transport.controlActivity!(10))[0]).toMatchObject({ outcome: "delivered" });
      }
    });

    it("spacesheep never had it: the second asking sends it, once", async () => {
      const b = await ready();
      r.sendFaults.push("lost");
      const sent = await send(b, signed("claude-code:s-1", "second time lucky"));
      expect(sent.status).toBe(201);
      expect(r.ss.jobs).toHaveLength(1);
      expect((await b.transport.controlActivity!(10))[0]!.outcome).toBeUndefined();
    });

    const refusal = (status: number, body: Record<string, unknown>) => () => ({
      status,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const rows = async (b: AccountBackend) => b.transport.controlActivity!(20);
    const keptDoc = () =>
      JSON.parse([...r.hub.accounts.values()][0]!.docs.get("sends") ?? "{}") as {
        unheard?: { row: { id: string }; state: string; body?: Record<string, unknown> }[];
      };

    it("still unheard after every try: a row that says it may have been sent, followed until it is known, and one job", async () => {
      const b = await ready();
      const s = listen(b);
      r.sendFaults.push("unheard", "lost", "lost");
      const sent = await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({
        text: "into the dark",
        session: "claude-code:s-1",
        code: "hub_unknown",
        detail: "spacesheep did not answer in time.",
        unheard: { state: "asking" },
      });
      expect(sent.body.outcome).toBeUndefined();
      expect(sends()).toBe(3);
      expect(r.ss.jobs).toHaveLength(1);
      // The page was told of the row, and it is kept with the bytes that were signed.
      expect(s.last("control")?.message).toMatchObject({ id: sent.body.id, unheard: { state: "asking" } });
      await b.flushed();
      expect(keptDoc().unheard).toMatchObject([{ row: { id: sent.body.id }, state: "asking", body: { csig: "sig" } }]);
      // Asked again a while on: spacesheep had it. The same row is that job's now, and is followed.
      await tick(9000);
      expect(sends()).toBe(4);
      expect(r.ss.jobs).toHaveLength(1);
      const row = (await rows(b))[0]!;
      expect(row).toMatchObject({ id: sent.body.id, text: "into the dark" });
      expect(row.unheard).toBeUndefined();
      expect(row.outcome).toBeUndefined();
      expect(await rows(b)).toHaveLength(1);
      await b.flushed();
      expect(keptDoc().unheard).toEqual([]);
      r.ss.settle(r.ss.jobs[0]!.id, "done");
      await tick(4000);
      expect((await rows(b))[0]).toMatchObject({ id: sent.body.id, outcome: "delivered" });
    });

    it("the two askings met at spacesheep (one taken, the other its error): never not sent, one job, followed", async () => {
      const b = await ready();
      // The first is taken and its answer lost; the second is answered with spacesheep's own error.
      r.sendFaults.push("unheard");
      r.ss.sendAnswers.push(() => null, refusal(500, { error: "Something went wrong.", code: "internal_error" }));
      const sent = await send(b, signed("claude-code:s-1", "twice at once"));
      expect(sent.status).toBe(201);
      expect(r.ss.jobs).toHaveLength(1);
      // The third asking heard that it was taken, and its job is the row's.
      expect(sent.body.unheard).toBeUndefined();
      expect(sent.body.outcome).toBeUndefined();
      r.ss.settle(r.ss.jobs[0]!.id, "done");
      await tick(4000);
      expect((await rows(b))[0]).toMatchObject({ id: sent.body.id, outcome: "delivered" });
    });

    it("too old by the second asking: not sent only when the jobs door lists nothing it could be", async () => {
      const old = refusal(400, { error: "That was signed too long ago.", code: "bad", refusal: "too_old" });
      const b = await ready();
      // Taken, the answer lost, and the phone put away: nobody can say which job it is.
      r.sendFaults.push("unheard");
      r.ss.sendAnswers.push(() => null, old);
      const taken = await send(b, signed("claude-code:s-1", "before the pocket"));
      expect(taken.status).toBe(201);
      expect(r.ss.jobs).toHaveLength(1);
      await tick(1000);
      let row = (await rows(b)).find((a) => a.id === taken.body.id)!;
      expect(row).toMatchObject({ outcome: "unconfirmed", code: "hub_unknown", unheard: { state: "unknown" } });
      // Never taken: the list holds nothing for it and nothing more can come. Not sent, in a send's own words.
      r.sendFaults.push("lost");
      r.ss.sendAnswers.push(old);
      const never = await send(b, signed("claude-code:s-9", "never left"));
      expect(never.status).toBe(201);
      await tick(1000);
      row = (await rows(b)).find((a) => a.id === never.body.id)!;
      expect(row).toMatchObject({
        outcome: "failed",
        code: "too_old",
        unheard: { state: "unsent", status: 422, reason: "That was signed too long ago." },
      });
      expect(r.ss.jobs).toHaveLength(1);
      // Neither holds its session's next send any more.
      expect((await send(b, signed("claude-code:s-9", "again"))).body.unheard).toBeUndefined();
      await b.flushed();
      expect(keptDoc().unheard!.map((u) => [u.state, u.body])).toEqual([
        ["unknown", undefined],
        ["unsent", undefined],
      ]);
    });

    it("`confirm` on the asking again, while the first asking made the job: never a hold, one job, and the row is that job's", async () => {
      const held = refusal(409, {
        error: "Confirm with your passkey to send this: it needs a second look.",
        code: "confirm",
        why: "it needs a second look",
      });
      const b = await ready();
      const s = listen(b);
      // The first asking is taken and its answer lost; every asking again is told `confirm`
      // (two verdicts for two askings that met at spacesheep).
      r.sendFaults.push("unheard");
      // Inside the half minute; after it spacesheep answers as it then would: it has the job.
      r.ss.sendAnswers.push(() => null, held, held, held, held);
      const sent = await send(b, signed("claude-code:s-1", "delete the old folder"), 7000);
      // Not a hold: a row that says it may have been sent, in the words of the lost answer.
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({
        code: "hub_unknown",
        detail: "spacesheep did not answer in time.",
        unheard: { state: "asking" },
      });
      expect(r.ss.jobs).toHaveLength(1);
      // Asked again inside the half minute: still unknown, nothing to confirm.
      await tick(24_000);
      expect((await rows(b))[0]).toMatchObject({ id: sent.body.id, unheard: { state: "asking" } });
      // Past it, spacesheep says it had it: the row is its job's.
      await tick(32_000);
      const row = (await rows(b))[0]!;
      expect(row.id).toBe(sent.body.id);
      expect(row.unheard).toBeUndefined();
      expect(row.outcome).toBeUndefined();
      expect(s.frames.some((f) => f.kind === "control" && f.message.code === "confirm_required")).toBe(false);
      expect(r.ss.jobs).toHaveLength(1);
      r.ss.settle(r.ss.jobs[0]!.id, "done");
      await tick(4000);
      expect((await rows(b))[0]).toMatchObject({ id: sent.body.id, outcome: "delivered" });
    });

    it("`confirm` on every asking, and spacesheep never had it: said as held at the minute the first asking is over, by one asking", async () => {
      const held = refusal(409, { error: "Confirm with your passkey to send this.", code: "confirm", why: "unusual" });
      const b = await ready();
      r.sendFaults.push("lost");
      r.ss.sendAnswers.push(held, held, held, held, held);
      const sent = await send(b, signed("claude-code:s-1", "delete the old folder"), 7000);
      expect(sent.body).toMatchObject({ unheard: { state: "asking" } });
      // A second short of the minute it is still unknown, and it has been asked five times
      // in all: as it was sent (three), and 8 and 15 seconds after.
      await tick(52_000);
      expect((await rows(b))[0]).toMatchObject({ unheard: { state: "asking" } });
      expect(sends()).toBe(5);
      // At the minute (FIRST_ASKING_OVER_MS after the send began) one more asking, and that is it.
      await tick(2000);
      expect(sends()).toBe(6);
      expect((await rows(b))[0]).toMatchObject({
        id: sent.body.id,
        outcome: "failed",
        code: "confirm_required",
        unheard: { state: "unsent", status: 422 },
      });
      expect(r.ss.jobs).toHaveLength(0);
      expect(FIRST_ASKING_OVER_MS).toBe(60_000);
    });

    it("a message spacesheep really held is never shown as sent by another device's job for the session", async () => {
      const held = refusal(409, { error: "Confirm with your passkey to send this.", code: "confirm", why: "unusual" });
      const b = await ready();
      // The first asking reaches spacesheep, which holds it (no job of ours), and that answer is lost.
      r.sendFaults.push("unheard");
      r.ss.sendAnswers.push(held, held, held);
      const sent = await send(b, signed("claude-code:s-1", "delete the old folder"), 7000);
      expect(sent.body).toMatchObject({ unheard: { state: "asking" } });
      expect(r.ss.jobs).toHaveLength(0);
      // Another device messages the same session meanwhile: a recent job for it, not ours.
      const other = signed("claude-code:s-1", "from the laptop");
      r.ss.sendAnswers.push(() => null);
      await r.hub.door([...r.hub.accounts.keys()][0]!, {
        method: "POST",
        path: `/api/machines/${M1}/jobs`,
        body: JSON.stringify({ cmd: other.cmd, csig: other.csig, grant: other.grant }),
      });
      expect(r.ss.jobs).toHaveLength(1);
      r.ss.sendAnswers.push(held, held, held);
      await tick(56_000);
      // Held, and known not sent: never "on its way", and not delivered when the other's job is.
      const mine = () => rows(b).then((all) => all.find((a) => a.id === sent.body.id)!);
      expect(await mine()).toMatchObject({
        outcome: "failed",
        code: "confirm_required",
        detail: "unusual",
        unheard: { state: "unsent", status: 422 },
      });
      r.ss.settle(1, "done");
      await tick(4000);
      expect((await mine()).outcome).toBe("failed");
      expect(r.ss.jobs).toHaveLength(1);
    });

    it("an account with more jobs than a look reads: one look, the row is settled as nobody-can-say, and the session's sends go again", async () => {
      const old = refusal(400, { error: "That was signed too long ago.", code: "bad", refusal: "too_old" });
      const b = await ready();
      // A phone that keeps no send row (its floor is 0), on an account with 3,500 jobs.
      const then = Date.now() - 90 * 86_400_000;
      for (let id = 1; id <= 3500; id++)
        r.ss.jobs.push({
          id,
          machine: M1,
          status: "done",
          note: null,
          created_at: then,
          done_at: then,
          sent: { cmd: "{}" },
          action: "message",
          source: "claude-code",
          session: `old-${id}`,
        } as never);
      (r.ss as unknown as { jobId: number }).jobId = 3500;
      r.sendFaults.push("lost", "lost", "lost");
      const sent = await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      expect(sent.body).toMatchObject({ unheard: { state: "asking" } });
      // By the next asking the bytes are too old: the jobs door has the last word, and it is
      // longer than a look reads.
      r.ss.sendAnswers.push(old);
      const reads = () => r.asked.filter((a) => a === "GET /api/sessionpipe/v1/relay/jobs").length;
      const before = reads();
      await tick(9000);
      expect((await rows(b)).find((a) => a.id === sent.body.id)).toMatchObject({
        outcome: "unconfirmed",
        code: "hub_unknown",
        unheard: { state: "unknown" },
      });
      const looked = reads() - before;
      expect(looked).toBeGreaterThan(0);
      expect(looked).toBeLessThanOrEqual(LOOK_PAGES);
      // Never again, however long the page stays open; and the session is not held.
      await tick(3 * 3_600_000);
      expect(reads() - before).toBe(looked);
      expect((await send(b, signed("claude-code:s-1", "and then"), 100)).body.unheard).toBeUndefined();
    });

    it("the computer leaves the account's list while the asking again is out: the send spacesheep has is still a row, followed, and in the document", async () => {
      const b = await ready();
      r.sendFaults.push("unheard", "lost", "lost");
      const sent = await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      expect(sent.body).toMatchObject({ unheard: { state: "asking" } });
      // The next asking reaches spacesheep (which says it had it), and its answer is slow.
      let release = (): void => {};
      r.hold.until = new Promise<void>((done) => {
        release = done;
      });
      await tick(9000);
      // Meanwhile the computer is taken off the account, and the list is read again.
      r.ss.machines = [];
      await tick(60_000);
      expect((await (await b.answer("/api/ui/control/machines")).json()) as { machines: unknown[] }).toEqual({
        machines: [],
      });
      r.hold.until = null;
      release();
      await tick(1000);
      // Sent, and not gone: the same row, a send like any other, with its job.
      const row = (await rows(b)).find((a) => a.id === sent.body.id)!;
      expect(row).toMatchObject({ text: "into the dark", machineId: M1 });
      expect(row.unheard).toBeUndefined();
      await b.flushed();
      const doc = JSON.parse([...r.hub.accounts.values()][0]!.docs.get("sends")!) as {
        queues: Record<string, { id: string; remoteJob?: number }[]>;
        unheard: unknown[];
      };
      expect(doc.unheard).toEqual([]);
      expect(doc.queues[M1]).toMatchObject([{ id: sent.body.id, remoteJob: 1 }]);
      // spacesheep's word on the job settles it, though the computer is not listed.
      r.ss.settle(1, "done");
      await tick(4000);
      expect((await rows(b)).find((a) => a.id === sent.body.id)).toMatchObject({ outcome: "delivered" });
    });

    it("the document is measured whole, and a send that could not be written down as unknown does not leave the phone", async () => {
      const b = await ready();
      const big = "w".repeat(70_000);
      // Unknown sends with long words, to other sessions, while no answer comes back, until
      // one more would not fit.
      r.hub.stopped = true;
      let n = 0;
      for (;;) {
        const before = sends();
        const out = await send(b, signed(`claude-code:big-${n}`, big), 7000);
        if (out.status !== 201) {
          // Not sent, in the words of why the others wait; nothing was asked of spacesheep for it.
          expect(out).toEqual({ status: 503, body: { reason: "spacesheep could not be reached." } });
          expect(sends() - before).toBeLessThanOrEqual(n);
          break;
        }
        expect(out.body).toMatchObject({ unheard: { state: "asking" } });
        n++;
        expect(n).toBeLessThan(10);
      }
      expect(n).toBeGreaterThan(1);
      await b.flushed();
      const kept = [...r.hub.accounts.values()][0]!.docs.get("sends")!;
      // Under what the hub takes, with every unknown send whole in it.
      expect(new TextEncoder().encode(kept).length).toBeLessThan(1024 * 1024);
      const doc = JSON.parse(kept) as { unheard: { state: string; row: { text: string }; body?: { cmd: string } }[] };
      expect(doc.unheard).toHaveLength(n);
      expect(doc.unheard.every((u) => u.state === "asking" && u.row.text === big && !!u.body)).toBe(true);
      // A short message to another session still goes.
      r.hub.stopped = false;
      const short = await send(b, signed("claude-code:s-2", "a short one"), 100);
      expect(short.status).toBe(201);
      expect(short.body.unheard).toBeUndefined();
    });

    it("another session's send heard in between does not hide the unknown send's own job", async () => {
      const b = await ready();
      r.sendFaults.push("unheard", "lost", "lost");
      const dark = await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      expect(dark.body).toMatchObject({ unheard: { state: "asking" } });
      // Job 2, heard: the newest job the page knows is now past the unknown send's own (job 1).
      const other = await send(b, signed("claude-code:s-2", "meanwhile"), 100);
      expect(other.body.unheard).toBeUndefined();
      expect(r.ss.jobs.map((j) => j.id)).toEqual([1, 2]);
      // Asked again: spacesheep had it. Its job is looked for from where its send began.
      await tick(9000);
      const row = (await rows(b)).find((a) => a.id === dark.body.id)!;
      expect(row.unheard).toBeUndefined();
      expect(row.outcome).toBeUndefined();
      r.ss.settle(1, "done");
      await tick(4000);
      expect((await rows(b)).find((a) => a.id === dark.body.id)).toMatchObject({ outcome: "delivered" });
    });

    it("too old after an asking nobody heard, with another send heard in between: never not sent while its job is there", async () => {
      const old = refusal(400, { error: "That was signed too long ago.", code: "bad", refusal: "too_old" });
      const b = await ready();
      r.sendFaults.push("unheard", "lost", "lost");
      const dark = await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      await send(b, signed("claude-code:s-2", "meanwhile"), 100);
      // Every asking from here on says the bytes are too old.
      r.ss.sendAnswers.push(old);
      await tick(9000);
      const row = (await rows(b)).find((a) => a.id === dark.body.id)!;
      expect(row).toMatchObject({ outcome: "unconfirmed", code: "hub_unknown", unheard: { state: "unknown" } });
      expect(r.ss.jobs).toHaveLength(2);
    });

    it("while it is unknown, the same send for that session is held with the same words, and nothing is asked for it", async () => {
      const b = await ready();
      r.sendFaults.push("unheard", "lost", "lost");
      await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      const before = sends();
      const again = await send(b, signed("claude-code:s-1", "into the dark"), 100);
      expect(again).toEqual({
        status: 504,
        body: { reason: "spacesheep did not answer in time.", code: "hub_unknown" },
      });
      expect(sends()).toBe(before);
      expect(r.ss.jobs).toHaveLength(1);
      // Another session's send is nobody's to hold.
      const other = await send(b, signed("claude-code:s-2", "elsewhere"), 100);
      expect(other.status).toBe(201);
      expect(other.body.unheard).toBeUndefined();
      // Known again (the next asking hears it was taken): the session sends as ever.
      await tick(9000);
      expect((await send(b, signed("claude-code:s-1", "and then"), 100)).body.unheard).toBeUndefined();
      expect(r.ss.jobs).toHaveLength(3);
    });

    it("across a launch: the row is still there, still unknown, and is asked for as soon as the machines are listed", async () => {
      const b = await ready();
      r.sendFaults.push("unheard", "lost", "lost");
      const sent = await send(b, signed("claude-code:s-1", "into the dark"), 7000);
      await b.flushed();
      r.stop();
      const before = sends();
      const again = await r.start();
      const s = listen(again);
      await tick(0);
      // Shown as it was kept, before anything is asked.
      expect(s.frames.find((f) => f.kind === "control")).toMatchObject({
        message: { id: sent.body.id, unheard: { state: "asking" } },
      });
      await tick(2000);
      const row = (await rows(again))[0]!;
      expect(row.id).toBe(sent.body.id);
      expect(row.unheard).toBeUndefined();
      // One asking did it, with the bytes that were kept; and it is still the one job.
      expect(sends() - before).toBe(1);
      expect(r.ss.jobs).toHaveLength(1);
      expect(await rows(again)).toHaveLength(1);
      r.ss.settle(r.ss.jobs[0]!.id, "done");
      await tick(4000);
      expect((await rows(again))[0]).toMatchObject({ outcome: "delivered" });
    });

    it("taken unheard, and the jobs list does not say which job it was: sent, with no word of how it went", async () => {
      const b = await ready();
      // Another send to the same session got in from elsewhere just before: two jobs fit.
      const { cmd, csig, grant } = signed("claude-code:s-1", "from the laptop");
      await r.hub.door([...r.hub.accounts.keys()][0]!, {
        method: "POST",
        path: `/api/machines/${M1}/jobs`,
        body: JSON.stringify({ cmd, csig, grant }),
      });
      r.sendFaults.push("unheard");
      const sent = await send(b, signed("claude-code:s-1", "from the phone"));
      expect(sent.status).toBe(201);
      expect(r.ss.jobs).toHaveLength(2);
      expect((await b.transport.controlActivity!(10))[0]).toMatchObject({
        text: "from the phone",
        outcome: "unconfirmed",
      });
    });

    it("a refusal the hub makes before any network is still not sent, and is not asked twice", async () => {
      const b = await ready();
      const real = r.hub.door.bind(r.hub);
      r.hub.door = (async (id: string, req: { method: string; path: string; body?: string }) =>
        real(id, req.method === "POST" ? { ...req, body: "[]" } : req)) as typeof r.hub.door;
      const before = sends();
      const sent = await send(b, signed("claude-code:s-1"), 100);
      expect(sent).toMatchObject({ status: 502, body: { code: "hub_bad_body" } });
      expect(sends() - before).toBe(1);
      expect(r.ss.jobs).toHaveLength(0);
    });

    it("spacesheep's own 'already sent', with nothing unheard before it, is its refusal as it is", async () => {
      const b = await ready();
      const body = signed("claude-code:s-1", "twice by hand");
      expect((await send(b, body, 100)).status).toBe(201);
      expect(await send(b, body, 100)).toEqual({
        status: 409,
        body: { reason: "That was already sent.", code: "replay" },
      });
      expect(r.ss.jobs).toHaveLength(1);
    });
  });

  describe("the reads spent of spacesheep's limit", () => {
    /** A relay as full as it gets: 50 000 events, a hundred reads to take it all. */
    const fill = (): void => {
      const all: ReturnType<Session["ev"]>[] = [];
      for (let i = 0; i < 100; i++) {
        const s = new Session(`s-${i}`);
        for (let n = 0; n < 500; n++)
          all.push(s.ev(n ? "tool.started" : "session.started", { call_id: `c${n}` }, { tier: 2 }));
      }
      r.ss.push(all);
    };
    const keptReads = (): number[] => {
      const text = [...r.stored.entries()].find(([k]) => k.startsWith("sessionpipe-gui.account.reads."))?.[1];
      return text ? (JSON.parse(text) as { reads: number[] }).reads : [];
    };

    it("are written down with every page, so a page killed in the middle of a backlog has lost none", async () => {
      fill();
      await r.start();
      // A moment in: no timer of the reader's has run, nothing was stopped or hidden.
      await tick(300);
      const spent = r.ss.relayReads;
      expect(spent).toBeGreaterThan(10);
      expect(keptReads().length).toBeGreaterThanOrEqual(spent - 1);
      // Killed here (never stopped): the next page starts from what was written.
    });

    it("are kept with nowhere to keep the sessions: opened four times in ten minutes, spacesheep's limit is never met", async () => {
      fill();
      const seen: string[] = [];
      for (let launch = 1; launch <= 4; launch++) {
        const b = await r.start();
        for (let i = 0; i < 12; i++) {
          await tick(5000);
          seen.push(b.view().relay.state);
        }
        b.stop();
        await tick(30_000);
      }
      // Six minutes in all, inside one of spacesheep's windows: it counted every read, and
      // never had to refuse one.
      expect(seen).not.toContain("limited");
      expect(r.ss.relayReads).toBeLessThanOrEqual(240);
      expect(r.ss.log.filter((l) => l.includes("/relay?")).length).toBe(r.ss.relayReads);
      expect(keptReads().length).toBeGreaterThan(150);
      expect(keptReads().length).toBe(r.ss.relayReads);
    }, 120_000);

    it("none are taken as spent for a key made a moment ago; a third of the budget is, for one that is older", async () => {
      const s = new Session("s-1");
      r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
      // The account as a connect left it just now: nobody read with its key before this page.
      let b = await r.start();
      await tick(400);
      expect(keptReads()).toHaveLength(1);
      b.stop();
      // The same phone with nothing kept (its storage was cleared) an hour after the
      // connect: a page before this one may have spent some.
      r.stored.clear();
      const account = [...r.hub.accounts.values()][0]!;
      account.connectedAt = new Date(Date.now() - 3_600_000).toISOString();
      b = await r.start();
      await tick(400);
      b.stop();
      expect(keptReads().length).toBeGreaterThanOrEqual(Math.floor(RELAY_BUDGET / 3) + 1);
    });

    it("where the page's own storage will not take them, they are kept beside the sessions as before", async () => {
      const cache = keptCache();
      r = rig({ cache, noStorage: true });
      const s = new Session("s-1");
      r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
      const b = await r.start();
      await tick(400);
      b.stop();
      expect(r.stored.size).toBe(0);
      expect((JSON.parse(cache.meta.get("reads")!) as { reads: number[] }).reads.length).toBeGreaterThan(0);
    });

    it("go with a disconnect: a new connect is a new key", async () => {
      const s = new Session("s-1");
      r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
      const b = await r.start();
      await tick(400);
      expect(keptReads().length).toBeGreaterThan(0);
      await b.disconnect();
      expect(keptReads()).toEqual([]);
    });
  });

  describe("a cold start whose first read fails", () => {
    type Snap = { sessions: { key: string; newsAt?: string }[]; marks: { since: string } };
    const unread = async (b: AccountBackend): Promise<string[]> => {
      const snap = (await (await b.answer("/api/ui/snapshot")).json()) as Snap;
      return snap.sessions.filter((x) => x.newsAt && x.newsAt > snap.marks.since).map((x) => x.key);
    };
    const history = (n: number) =>
      Array.from({ length: n }, (_, i) => new Session(`s-${i}`)).flatMap((s) => [
        s.ev("session.started", {}, { tier: 2 }),
        s.ev("turn.transcript", { turn: 1, user: "hello", assistant: "hi" }, { tier: 2 }),
      ]);

    it("spacesheep unreachable, then a short history: one board, no live frames, none of it unread", async () => {
      r.ss.push(history(2));
      r.hub.down = true;
      const b = await r.start();
      const page = listen(b);
      await tick(400);
      expect(b.view()).toMatchObject({ relay: { state: "offline" }, catching: true });
      // What is here is shown as it is (an empty board), not a page that waits for ever.
      expect(page.last("snapshot")!.snapshot.sessions).toEqual([]);
      r.hub.down = false;
      await tick(120_000);
      expect(b.view()).toMatchObject({ relay: { state: "ok" }, catching: false, store: { sessions: 2 } });
      expect(page.frames.filter((m) => m.kind === "event")).toEqual([]);
      expect(page.last("snapshot")!.snapshot.sessions).toHaveLength(2);
      expect(await unread(b)).toEqual([]);
      // What arrives from here on is news, and live.
      await tick(5);
      const again = new Session("s-0");
      r.ss.push([
        again.ev("turn.started", { turn_id: "t9" }, { tier: 2, seq: 7 }),
        again.ev("turn.transcript", { turn: 2, user: "again", assistant: "yes" }, { tier: 2, seq: 8 }),
        again.ev("turn.ended", { turn_id: "t9" }, { tier: 2, seq: 9 }),
      ]);
      await tick(30_000);
      expect(page.frames.some((m) => m.kind === "event")).toBe(true);
      expect(await unread(b)).toEqual(["claude-code:s-0"]);
      page.off();
    });

    it("spacesheep's limit first, then the history: none of it unread", async () => {
      r.ss.push(history(3));
      r.ss.limitedUntil = Date.now() + 30_000;
      const b = await r.start();
      const page = listen(b);
      // A stream that is open as the limit is met.
      const early: string[] = [];
      const offEarly = b.transport.openStream({
        onOpen: () => early.push("open"),
        onMessage: (m) => m.kind === "snapshot" && early.push("snapshot"),
        onError: () => early.push("down"),
        onWait: () => early.push("wait"),
      });
      await tick(400);
      expect(b.view()).toMatchObject({ relay: { state: "limited" }, catching: true });
      expect(early).toEqual(["open", "snapshot", "wait"]);
      offEarly();
      // Nothing is arriving: an open stream is told so (the page says neither "live" nor
      // "Reconnecting…": the limit has its own line), without the relay being asked.
      const told: string[] = [];
      const reads = () => r.asked.filter((a) => a === "GET /api/sessionpipe/v1/relay").length;
      const before = reads();
      const off = b.transport.openStream({
        onOpen: () => told.push("open"),
        onMessage: (m) => m.kind === "snapshot" && told.push("snapshot"),
        onError: () => told.push("down"),
        onWait: () => told.push("wait"),
      });
      await tick(50);
      // Not live, and not dropped either: nothing to retry.
      expect(told).toEqual(["open", "snapshot", "wait"]);
      expect(reads()).toBe(before);
      await tick(180_000);
      // Read again: a board says it is live.
      expect(told.at(-1)).toBe("snapshot");
      off();
      expect(b.view()).toMatchObject({ relay: { state: "ok" }, catching: false, store: { sessions: 3 } });
      expect(page.frames.filter((m) => m.kind === "event")).toEqual([]);
      expect(await unread(b)).toEqual([]);
      page.off();
    });

    it("a key refused before anything was read shows what is here and waits for nothing", async () => {
      r.ss.push(history(1));
      r.ss.revoked = true;
      const b = await r.start();
      const page = listen(b);
      await tick(400);
      expect(b.view()).toMatchObject({ state: "unauthorized", catching: false, store: { sessions: 0 } });
      expect(page.last("snapshot")!.snapshot.sessions).toEqual([]);
      page.off();
    });
  });

  it("a relay read from its start is history, none of it unread; what arrives after is news", async () => {
    const s = new Session("s-1");
    r.ss.push([
      s.ev("session.started", {}, { tier: 2 }),
      s.ev("turn.started", { turn_id: "t1" }, { tier: 2 }),
      s.ev("turn.transcript", { turn: 1, user: "hello", assistant: "hi" }, { tier: 2 }),
      s.ev("turn.ended", { turn_id: "t1" }, { tier: 2 }),
    ]);
    let b = await r.start();
    let page = listen(b);
    await tick(400);
    let snap = page.last("snapshot")!.snapshot;
    const news = snap.sessions[0]!.newsAt!;
    expect(news).toBeTruthy();
    // The session's news is not after what the marks say is read.
    expect(snap.marks!.since! >= news).toBe(true);
    // A new turn ends while the page is open: that is news.
    await tick(5);
    r.ss.push([
      s.ev("turn.started", { turn_id: "t2" }, { tier: 2 }),
      s.ev("turn.transcript", { turn: 2, user: "again", assistant: "yes" }, { tier: 2 }),
      s.ev("turn.ended", { turn_id: "t2" }, { tier: 2 }),
    ]);
    await tick(6000);
    const later = page.last("event")!.session.newsAt!;
    expect(later > snap.marks!.since!).toBe(true);
    // The person reads it; then the phone loses what it kept (here: nowhere to keep it) and
    // reads the relay from its start again. The read mark is the hub's, and nothing is unread.
    await b.transport.patchMarks({ read: { "claude-code:s-1": later } });
    await b.flushed();
    page.off();
    b.stop();
    await tick(5);
    b = await r.start();
    page = listen(b);
    await tick(400);
    snap = page.last("snapshot")!.snapshot;
    const marks = snap.marks!;
    const again = snap.sessions[0]!.newsAt!;
    expect(again > (marks.read["claude-code:s-1"] ?? marks.since!)).toBe(false);
    page.off();
  });

  it("answers in the page what has no route on an account, and asks the network nothing for it", async () => {
    const b = await r.start();
    await tick(400);
    const before = r.asked.length;
    for (const path of [
      "/api/ui/setup/status",
      "/api/ui/themes",
      "/api/ui/workflows",
      "/api/ui/attachments",
      "/themes/x/main.js",
    ]) {
      const res = await b.answer(path);
      expect([path, res.status, await res.json()]).toEqual([path, 404, { reason: NOT_HERE }]);
    }
    expect((await (await b.answer("/api/ui/control/pairings")).json()) as unknown).toEqual({ pairings: [] });
    expect((await (await b.answer("/api/ui/control/devices")).json()) as unknown).toEqual({ devices: [] });
    const machines = (await (await b.answer("/api/ui/control/machines")).json()) as { machines: { name: string }[] };
    expect(machines.machines.map((m) => m.name)).toEqual(["lab-mac"]);
    expect(((await (await b.answer("/api/ui/snapshot")).json()) as Snapshot).machines).toHaveLength(1);
    expect(r.asked.length).toBe(before);
    expect(b.asked.get("GET /api/ui/setup/status")).toBe(404);
    await expect(b.transport.forget("claude-code", "s-1")).rejects.toMatchObject({ status: 405 });
    await expect(b.transport.rotateToken()).rejects.toMatchObject({ status: 405 });
    expect(b.transport.qrUrl()).toBeNull();
  });

  it("hands nothing to the network that is not a receiver's path: another origin, a protocol-relative one, a path in capitals", async () => {
    const b = await r.start();
    await tick(400);
    const real = globalThis.fetch;
    const went: string[] = [];
    globalThis.fetch = (async (u: unknown) => {
      went.push(String(u));
      return new Response("x");
    }) as typeof fetch;
    try {
      for (const path of [
        "//evil.example/collect?x=1",
        "https://evil.example/api/ui/info",
        "http://account.invalid.evil.example/api/ui/info",
        "/sessions?s=abc",
        "/API/ui/info",
        "data:text/plain,hello",
        "http://[",
        "",
      ]) {
        const res = await b.answer(path, { method: "POST", body: "the body" });
        expect([path, res.status, await res.json()]).toEqual([path, 404, { reason: NOT_HERE }]);
      }
    } finally {
      globalThis.fetch = real;
    }
    expect(went).toEqual([]);
    // And none of it is taken for a route it resembles.
    expect(b.asked.get("POST /api/ui/info")).toBeUndefined();
  });

  it("asks spacesheep to trust this phone's own key through the hub, and reads where it stands", async () => {
    const b = await r.start();
    await tick(400);
    // Before the key was ever asked for, the device door is the hub's refusal, not spacesheep's.
    let res = await b.answer("/api/ui/spacesheep/device");
    expect([res.status, ((await res.json()) as { reason: string }).reason]).toEqual([409, "no_device_key"]);
    // No signer (Android): the hub says so.
    res = await post(b, "/api/ui/spacesheep/device", { key: { id: "page-made" }, name: "x" });
    expect([res.status, ((await res.json()) as { reason: string }).reason]).toEqual([502, "unsupported"]);
    r.hub.deviceKey = {
      id: "A".repeat(43),
      alg: -7,
      spki: "B".repeat(120),
      type: "device",
      store: "hardware",
      uv: "each-use",
    };
    res = await post(b, "/api/ui/spacesheep/device", { key: { id: "page-made" }, name: "x" });
    expect([res.status, await res.json()]).toEqual([
      200,
      { code: "71", keyId: "A".repeat(43), trustedOn: [], devicesUrl: "https://spacesheep.test/devices" },
    ]);
    // The key that was enrolled is the hub's, whatever the page sent.
    expect([...r.ss.deviceRequests.keys()]).toEqual(["A".repeat(43)]);
    // The request is open until a computer takes the key (approved on spacesheep's Devices).
    res = await b.answer("/api/ui/spacesheep/device");
    expect(await res.json()).toMatchObject({ trustedOn: [], pending: true });
    r.ss.approveDevice("A".repeat(43));
    res = await b.answer("/api/ui/spacesheep/device");
    expect(await res.json()).toMatchObject({ trustedOn: [M1], pending: false });
  });

  it("disconnects only on the person's yes, and then holds nothing of the account: not on screen, not on the phone", async () => {
    const cache = keptCache();
    r = rig({ cache });
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2, session: { machine: "lab-mac" } })]);
    const b = await r.start();
    const page = listen(b);
    await tick(400);
    const id = b.view().id;
    // The window opened on this account: nothing of the page's own storage was touched for it.
    expect(r.local).toEqual([]);
    // The person keeps a label and a read mark for the session: both are the hub's to keep
    // or delete, and leaving must not write either of them empty.
    await b.transport.patchLabels({ sessions: { "claude-code:s-1": "red" }, names: { red: "Urgent" } });
    await b.transport.patchMarks({ read: { "claude-code:s-1": "2026-11-01T00:00:00.000Z" } });
    await b.flushed();
    const docsBefore = r.sets.length;
    expect(cache.events()).toHaveLength(1);
    const settings = async () => (await (await b.answer("/api/ui/spacesheep")).json()) as { link: unknown };
    expect((await settings()).link).toMatchObject({ email: "me@example.com" });

    // No in the app's alert: nothing changes, anywhere.
    r.hub.alert = () => false;
    await expect(b.disconnect()).rejects.toMatchObject({ code: "cancelled" });
    const refused = await b.answer("/api/ui/spacesheep", { method: "DELETE" });
    expect([refused.status, ((await refused.json()) as { reason: string }).reason]).toEqual([409, "cancelled"]);
    expect(b.view().state).toBe("ok");
    expect(r.local).toEqual([]);
    expect(cache.destroyed).toBe(false);
    expect(r.gone).toEqual([]);

    // Yes: through the route Settings uses, which hands back what the hub says of the key.
    r.hub.alert = () => true;
    const res = await b.answer("/api/ui/spacesheep", { method: "DELETE" });
    const said = (await res.json()) as { ok: boolean; revoked: boolean; revokeUrl: string; note: string };
    expect(res.status).toBe(200);
    expect(said).toMatchObject({ ok: true, revoked: false });
    expect(said.revokeUrl).toMatch(/^https:\/\/spacesheep\.test\/settings/);
    expect(said.note).toMatch(/revoke it on spacesheep: Settings → API keys\.$/);
    expect(r.hub.accounts.size).toBe(0);
    // Not on the phone: the cached sessions and the page's own storage are gone...
    expect(cache.destroyed).toBe(true);
    expect(cache.events()).toEqual([]);
    // (what it keeps of the account's sessions and under its id, and, the person having
    // disconnected it here, what belongs to no session), and nothing was written to the hub
    // on the way out: its documents are the hub's to delete, not the page's to empty.
    expect(r.local).toEqual([`wipe ${id} [claude-code:s-1] and the conveniences`]);
    // ...and the pictures it sent, kept to draw them.
    expect(r.deletedDbs).toEqual([`sessionpipe.sent-pictures.${id}`]);
    expect(r.sets.length).toBe(docsBefore);
    // ...and not on screen: the board is empty, no machine is listed, Settings has no account.
    expect(b.view()).toMatchObject({ state: "gone", store: { sessions: 0 } });
    const last = page.last("snapshot")!.snapshot;
    expect(last.sessions).toEqual([]);
    expect(last.machines.filter((m) => m.control)).toEqual([]);
    expect((await settings()).link).toBeNull();
    expect((await b.transport.info()).sources.spacesheep).toBeNull();
    // Whoever draws the window was told, once, with the hub's answer.
    expect(r.gone).toHaveLength(1);
    expect(r.gone[0]).toMatchObject({ forgotten: true, revoked: false, email: "me@example.com" });
    // And nothing is asked of spacesheep after.
    const before = r.asked.length;
    await tick(120_000);
    expect(r.asked.length).toBe(before);
    page.off();
  });

  it("what the phone keeps of a session that has aged out of the board still goes with the account", async () => {
    const id = [...r.hub.accounts.keys()][0]!;
    // A session this account showed weeks ago: gone from what is kept, its key remembered.
    r.stored.set(`sessionpipe-gui.account.sessions.${id}`, JSON.stringify(["claude-code:long-ago"]));
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    await tick(400);
    // Every session it shows is remembered beside it, as it comes.
    expect(JSON.parse(r.stored.get(`sessionpipe-gui.account.sessions.${id}`)!)).toEqual([
      "claude-code:long-ago",
      "claude-code:s-1",
    ]);
    await b.disconnect();
    expect(r.local).toEqual([`wipe ${id} [claude-code:s-1,claude-code:long-ago] and the conveniences`]);
    expect([...r.stored.keys()].filter((k) => k.endsWith(`.${id}`))).toEqual([]);
  });

  it("a Disconnect the person asked for removes what Disconnect removes, also when the hub's answer never came", async () => {
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    await tick(400);
    const id = b.view().id;
    // The hub forgets the account and then fails to say so.
    const real = r.calls.disconnect;
    r.calls.disconnect = async (account) => {
      await real(account);
      throw { code: "failed", message: "The app could not answer." };
    };
    await expect(b.disconnect()).rejects.toMatchObject({ code: "failed" });
    expect(b.view().state).toBe("gone");
    expect(r.local).toEqual([`wipe ${id} [claude-code:s-1] and the conveniences`]);
  });

  it("an account the hub no longer lists is left the same way, with no answer to pass on", async () => {
    const cache = keptCache();
    r = rig({ cache });
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    const page = listen(b);
    await tick(400);
    expect(b.view().store.sessions).toBe(1);
    // Gone on the hub's side (replaced by another connect, disconnected from another window).
    r.hub.accounts.clear();
    r.hub.active = null;
    r.hub.on(() => {})();
    await r.hub.invoke("acct_connect_cancel");
    // The event by itself changes nothing: the hub is asked, and asked again a few seconds on.
    await tick(50);
    expect(b.view()).toMatchObject({ state: "ok", store: { sessions: 1 } });
    await tick(GONE_AGAIN_MS);
    expect(b.view()).toMatchObject({ state: "gone", store: { sessions: 0 } });
    expect(cache.destroyed).toBe(true);
    // Its sessions' and its own, and nothing that is no session's: nobody disconnected it here.
    expect(r.local).toEqual([`wipe ${b.view().id} [claude-code:s-1]`]);
    expect(r.deletedDbs).toEqual([`sessionpipe.sent-pictures.${b.view().id}`]);
    expect(r.gone).toEqual([null]);
    expect(page.last("snapshot")!.snapshot.sessions).toEqual([]);
    page.off();
  });

  it("a word from the hub that leaves the account out while it is still there changes nothing: not the board, not a label", async () => {
    const cache = keptCache();
    r = rig({ cache });
    let tell: ((s: never) => void) | null = null;
    const on = r.calls.onAccount;
    r.calls.onAccount = async (fn) => {
      tell = fn as never;
      return on(fn);
    };
    const s = new Session("s-1");
    r.ss.push([s.ev("session.started", {}, { tier: 2 })]);
    const b = await r.start();
    const page = listen(b);
    await tick(400);
    await b.transport.patchLabels!({ sessions: { "claude-code:s-1": "red" } } as never).catch(() => {});
    await b.flushed();
    const docs = () => JSON.stringify([...[...r.hub.accounts.values()][0]!.docs.entries()].sort());
    const before = docs();
    const sets = r.sets.length;
    // An event with no accounts, one that is no list at all, and one that lists another account.
    for (const wrong of [
      { enabled: true, accounts: [] },
      { enabled: true },
      { enabled: true, accounts: [{ id: "x" }] },
    ]) {
      tell!(wrong as never);
      await tick(GONE_AGAIN_MS * 3);
    }
    expect(b.view()).toMatchObject({ state: "ok", store: { sessions: 1 } });
    expect(r.gone).toEqual([]);
    expect(r.local).toEqual([]);
    expect(cache.destroyed).toBe(false);
    expect(docs()).toBe(before);
    expect(r.sets.length).toBe(sets);
    expect(page.last("snapshot")!.snapshot.sessions).toHaveLength(1);
    page.off();
  });

  it("starts reading again when the same account is connected again after its key was refused", async () => {
    const b = await r.start();
    await tick(400);
    r.ss.revoked = true;
    await tick(30_000);
    expect(b.view()).toMatchObject({ state: "unauthorized", relay: { state: "unauthorized" } });
    // A new connect under the same id: a new key, and the hub says the account is ok.
    r.ss.revoked = false;
    r.hub.add("me@example.com", r.ss.key);
    r.ss.push([new Session("s-9").ev("session.started", {}, { tier: 2 })]);
    await tick(30_000);
    expect(b.view()).toMatchObject({ state: "ok", relay: { state: "ok" }, store: { sessions: 1 } });
  });

  it("says once that nothing is kept between launches where there is nowhere to keep it", async () => {
    await r.start();
    expect(r.notices).toEqual([{ kind: "cache_memory" }]);
  });

  describe("needs-you", () => {
    const needing = (s: Session) => [
      s.ev("session.started", {}, { tier: 2 }),
      s.ev("turn.started", { turn_id: "t1" }, { tier: 2 }),
      s.ev(
        "attention.needed",
        { attention_id: "a1", kind: "permission", tool: "Bash", message: "Bash rm -rf build" },
        { tier: 2 },
      ),
    ];
    it("is handed to the shell where the shell says it takes it, once a change", async () => {
      r = rig({ features: ["notifications", "signer", "account", "account-needs"] });
      const s = new Session("s-1");
      r.ss.push(needing(s));
      const b = await r.start();
      const page = listen(b);
      await tick(1000);
      expect(r.hub.needs).toHaveLength(1);
      expect(r.hub.needs[0]!.sessions).toMatchObject([
        {
          key: "claude-code:s-1",
          harness: "claude-code",
          id: "s-1",
          state: "needs_you",
          openAttentions: [{ attentionId: "a1", kind: "permission", tool: "Bash", message: "Bash rm -rf build" }],
        },
      ]);
      // Nothing changed: nothing is said again.
      r.ss.push([new Session("s-2").ev("session.started", {}, { tier: 2 })]);
      await tick(6000);
      expect(r.hub.needs).toHaveLength(1);
      r.ss.push([s.ev("attention.cleared", { attention_id: "a1" }, { tier: 2 })]);
      await tick(6000);
      expect(r.hub.needs).toHaveLength(2);
      expect(r.hub.needs[1]!.sessions).toEqual([]);
      page.off();
    });
    it("stays inside what the hub takes: 200 sessions, 16 attentions of one, 200 in all", () => {
      const session = (i: number, asks: number, state = "needs_you") =>
        ({
          key: `claude-code:s-${i}`,
          harness: "claude-code",
          id: `s-${i}`,
          state,
          stateSince: "2026-11-13T10:00:00.000Z",
          openAttentions: Array.from({ length: asks }, (_, j) => ({
            attentionId: `a-${i}-${j}`,
            kind: "permission",
            at: "2026-11-13T10:00:00.000Z",
            answerable: true,
          })),
        }) as never;
      // Thirty sessions, each asking twenty things at once: sixteen of each, two hundred in all.
      let said = needsOf(Array.from({ length: 30 }, (_, i) => session(i, 20)));
      expect(said).toHaveLength(30);
      expect(Math.max(...said.map((x) => x.openAttentions.length))).toBe(NEEDS_A_SESSION);
      expect(said.reduce((n, x) => n + x.openAttentions.length, 0)).toBe(NEEDS_ATTENTIONS);
      // Three hundred sessions that need the person, among others that do not: two hundred.
      said = needsOf(Array.from({ length: 600 }, (_, i) => session(i, 1, i % 2 ? "working" : "needs_you")));
      expect(said).toHaveLength(NEEDS_SESSIONS);
      expect(said.every((x) => x.openAttentions.length === 1)).toBe(true);
      // An ordinary list is as it was.
      expect(needsOf([session(1, 2)])).toMatchObject([{ key: "claude-code:s-1", openAttentions: [{}, {}] }]);
    });

    it("hands a question over as not answerable, so its notification has no Allow or Deny", () => {
      const ask = (tool: string) =>
        ({
          key: "claude-code:s-1",
          harness: "claude-code",
          id: "s-1",
          state: "needs_you",
          stateSince: "2026-11-13T10:00:00.000Z",
          openAttentions: [
            {
              attentionId: "a-1",
              kind: "permission",
              tool,
              message: tool,
              at: "2026-11-13T10:00:00.000Z",
              answerable: true,
            },
          ],
        }) as never;
      expect(needsOf([ask("AskUserQuestion")])[0]!.openAttentions[0]).toMatchObject({ answerable: false });
      expect(needsOf([ask("Bash")])[0]!.openAttentions[0]).toMatchObject({ answerable: true });
    });

    it("is not called at all on a shell that does not list it", async () => {
      // A shell with the account mode and without the hand-over (an older app).
      r = rig({ features: ["notifications", "signer", "account"] });
      r.ss.push(needing(new Session("s-1")));
      await r.start();
      await tick(2000);
      expect(r.hub.needs).toEqual([]);
    });
  });
});
