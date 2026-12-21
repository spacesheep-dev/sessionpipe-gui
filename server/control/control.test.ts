// SPDX-License-Identifier: Apache-2.0
// The receiver side of CONTROL.md, over real HTTP and real signatures: pairing (keyed,
// open, renewal, expiry, wrong poll key), machine-token isolation, the long-poll,
// redelivery, the `taken` pause, acks, expiry, off, the early verification against
// every control vector, the approval proof, persistence and the stream.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type Assertion,
  RECEIVER_MAX_AGE_MS,
  type SignedCommand,
  sha256,
  verifyCommand,
  verifyEnrollment,
} from "sessionpipe-core/control";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type ControlActivity,
  DELIVERY_MODES,
  type MachineControl,
  ROUTES,
  type StreamMessage,
  type TrustedKey,
} from "../../shared/api.js";
import { fixtures } from "../../test/conformance.js";
import { Router } from "../http/router.js";
import { coreTakesDevice, receiverKeyTypes } from "./devicekeys.js";
import { fileHash } from "./files.js";
import { type Control, createControl } from "./index.js";
import { parseAccounts, parseAcks, parseHello } from "./parse.js";
import { pairUrlFor } from "./routes.js";
import { TAKEN_PAUSE_MS } from "./state.js";
import { commandStr, signCommand, signWithDevice, TestDayKey, TestDeviceKey, TestPasskey } from "./testkeys.js";
import { readKey, readProof } from "./ui.js";

const SINK = "spg_test_sink_token_0123456789";
const CONTROL = ROUTES.control;
const UI = ROUTES.ui.control;

interface Booted {
  url: string;
  control: Control;
  stateDir: string;
  close(): Promise<void>;
}

async function boot(
  o: {
    stateDir?: string;
    rpId?: string;
    testDoor?: boolean;
    uiAuth?: boolean;
    deviceKeys?: boolean;
    /** The board's key and the origins a pairing link may name, as app.ts passes them. */
    uiKey?: string;
  } = {},
): Promise<Booted> {
  const stateDir = o.stateDir ?? mkdtempSync(path.join(os.tmpdir(), "spgui-control-"));
  const control = createControl({
    stateDir,
    sinkToken: () => SINK,
    rpId: o.rpId ?? "localhost",
    testDoor: o.testDoor ?? true,
    uiAuth: (ctx) => (o.uiAuth ?? true) && ctx.remote.loopback,
    ...(o.deviceKeys !== undefined ? { deviceKeys: o.deviceKeys } : {}),
    ...(o.uiKey !== undefined ? { origins: () => ["http://localhost:7373"] } : {}),
  });
  const router = new Router();
  control.register(router);
  const server = http.createServer((req, res) => void router.handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${a.port}`,
    control,
    stateDir,
    close: async () => {
      control.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

type Res = { status: number; body: Record<string, unknown> & { messages?: Record<string, unknown>[] } };
async function call(url: string, method: string, p: string, o: { bearer?: string; body?: unknown } = {}): Promise<Res> {
  const headers: Record<string, string> = {};
  if (o.bearer !== undefined) headers.authorization = `Bearer ${o.bearer}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${url}${p}`, {
    method,
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await r.text();
  let body: Res["body"] = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return { status: r.status, body };
}

const facts = { name: "mac-mini", harnesses: ["claude-code"], modes: ["waiter", "turn"], version: "0.9.0" };

/** A machine with one trusted passkey and its token, through the test door. */
async function enrolled(b: Booted, passkey: TestPasskey, machine = "m_testmachine0000000001") {
  const r = await call(b.url, "POST", `${CONTROL}/_test/enroll`, { body: { machine, key: passkey.key } });
  expect(r.status).toBe(201);
  return { machine, token: r.body.token as string };
}

async function signedPrompt(pk: TestPasskey, day: TestDayKey, machine: string, fields: Record<string, unknown> = {}) {
  return signCommand(pk, day, commandStr(machine, { iat: Date.now(), ...fields }));
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
afterEach(() => vi.useRealTimers());

describe("pairing with the sink token", () => {
  it("starts, waits, is approved with a proof, hands over key, proof and token once", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      const started = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: facts });
      expect(started.status).toBe(201);
      expect(started.body.machine).toMatch(/^m_[A-Za-z0-9_-]{16,40}$/);
      expect(started.body.code).toMatch(/^[A-Za-z0-9_-]{6,32}$/);
      expect(started.body.check).toMatch(/^\d{6}$/);
      expect(started.body.url).toBe(`${b.url}/pair?code=${started.body.code}`);
      expect(Date.parse(started.body.expires_at as string)).toBeGreaterThan(Date.now() + 9 * 60_000);
      const machine = started.body.machine as string;
      const code = started.body.code as string;

      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`)).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: "nope" })).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=unknown00`, { bearer: SINK })).status).toBe(404);
      const pending = await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK });
      expect(pending).toMatchObject({ status: 200, body: { status: "pending" } });

      // The approval page lists it and knows what the passkey must sign.
      const list = await call(b.url, "GET", `${UI}/pairings`);
      expect(list.status).toBe(200);
      const pairings = list.body.pairings as Record<string, unknown>[];
      expect(pairings).toHaveLength(1);
      expect(pairings[0]).toMatchObject({ code, check: started.body.check, status: "pending", open: false });
      expect((pairings[0]!.machine as { name: string; firstPairing: boolean }).name).toBe("mac-mini");
      expect((pairings[0]!.machine as { firstPairing: boolean }).firstPairing).toBe(true);
      const page = await call(b.url, "GET", `${UI}/pair/${code}`);
      expect(page.body.challenge).toBeTypeOf("string");

      const pk = await TestPasskey.create({ rpId: "localhost" });
      const proof = await pk.enroll(machine, code);
      const ok = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
        body: { key: pk.key, proof, name: "MacBook" },
      });
      expect(ok).toMatchObject({ status: 200, body: { ok: true, machineId: machine, firstPairing: true } });
      expect((await call(b.url, "POST", `${UI}/pair/${code}/approve`, { body: { key: pk.key, proof } })).status).toBe(
        409,
      );

      const paired = await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK });
      expect(paired.status).toBe(200);
      expect(paired.body).toMatchObject({ status: "paired", key: pk.key, proof });
      expect(paired.body.token).toMatch(/^mt_/);
      expect(paired.body.sink_token).toBeUndefined();
      // Handed over once: the code answers nothing after that.
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK })).status).toBe(404);

      const token = paired.body.token as string;
      expect(
        (
          await call(b.url, "POST", `${CONTROL}/hello`, {
            bearer: token,
            body: { ...facts, keys: [pk.key.id], waiting: [] },
          })
        ).status,
      ).toBe(204);
      const m = b.control.machines().get("mac-mini");
      expect(m).toBeDefined();
      expect(m!.keys.map((k) => k.id)).toEqual([pk.key.id]);
      expect(m!.keys[0]!.name).toBe("MacBook");
      expect(m!.lastHelloAt).toBeDefined();
      expect(m!.queued).toBe(0);
      expect(b.control.wellKnown()).toMatchObject({
        wait_max_s: 25,
        open_pairing: true,
        signing: { rp_id: "localhost" },
      });
    } finally {
      await b.close();
    }
  });

  it("adding a second key is the same pairing with the machine id, and no second token", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      const pk1 = await TestPasskey.create();
      const { machine } = await enrolled(b, pk1, "m_secondkey00000000001");
      const again = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: { ...facts, machine } });
      expect(again.status).toBe(201);
      expect(again.body.machine).toBe(machine);
      const code = again.body.code as string;
      const pk2 = await TestPasskey.create();
      const ok = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
        body: { key: pk2.key, proof: await pk2.enroll(machine, code) },
      });
      expect(ok.body.firstPairing).toBe(false);
      const paired = await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK });
      expect(paired.body.status).toBe("paired");
      expect(paired.body.token).toBeUndefined();
      const keys = [...b.control.machines().values()][0]!.keys.map((k) => k.id);
      expect(keys).toEqual([pk1.key.id, pk2.key.id]);
      // A forgotten machine id can't be renewed.
      expect(
        (
          await call(b.url, "POST", `${CONTROL}/pair`, {
            bearer: SINK,
            body: { ...facts, machine: "m_neverseen00000000001" },
          })
        ).status,
      ).toBe(404);
    } finally {
      await b.close();
    }
  });

  it("refuses a bad body and a wrong bearer", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      expect((await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: { name: "x" } })).status).toBe(400);
      expect((await call(b.url, "POST", `${CONTROL}/pair`, { bearer: "wrong", body: facts })).status).toBe(401);
    } finally {
      await b.close();
    }
  });
});

describe("open pairing", () => {
  it("needs a poll_key, hands over sink_token and account, then 404", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      expect((await call(b.url, "POST", `${CONTROL}/pair`, { body: facts })).status).toBe(401);
      const pollKey = "p".repeat(32);
      const started = await call(b.url, "POST", `${CONTROL}/pair`, { body: { ...facts, poll_key: pollKey } });
      expect(started.status).toBe(201);
      const code = started.body.code as string;
      const machine = started.body.machine as string;
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`)).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: "q".repeat(32) })).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: pollKey })).body.status).toBe(
        "pending",
      );
      // The list shows where it came from.
      const list = await call(b.url, "GET", `${UI}/pairings`);
      expect((list.body.pairings as Record<string, unknown>[])[0]).toMatchObject({ open: true, fromIp: "127.0.0.1" });
      const pk = await TestPasskey.create();
      const ok = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
        body: { key: pk.key, proof: await pk.enroll(machine, code), by: "misha" },
      });
      expect(ok.status).toBe(200);
      const paired = await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: pollKey });
      expect(paired.body).toMatchObject({ status: "paired", key: pk.key, sink_token: SINK, account: "misha" });
      expect(paired.body.token).toMatch(/^mt_/);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: pollKey })).status).toBe(404);
    } finally {
      await b.close();
    }
  });
});

describe("the pairing link and the board's key", () => {
  const KEY = "uik_test_board_key";

  it("carries the code alone, for a pairing the sink token started and for an open one", async () => {
    const b = await boot({ uiKey: KEY });
    tmpDirs.push(b.stateDir);
    try {
      const keyed = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: facts });
      expect(keyed.status).toBe(201);
      expect(keyed.body.url).toBe(`http://localhost:7373/pair?code=${keyed.body.code}`);
      // No token, and a poll key of the caller's own making.
      const pollKey = "p".repeat(32);
      const open = await call(b.url, "POST", `${CONTROL}/pair`, { body: { ...facts, poll_key: pollKey } });
      expect(open.status).toBe(201);
      expect(open.body.url).toBe(`http://localhost:7373/pair?code=${open.body.code}`);
      expect(JSON.stringify(open.body)).not.toContain(KEY);
      // Its status says no more while it waits, and a renewal under the same poll key gets the same link.
      const waiting = await call(b.url, "GET", `${CONTROL}/pair?code=${open.body.code}`, { bearer: pollKey });
      expect(waiting.body).toEqual({ status: "pending" });
      const renewed = await call(b.url, "POST", `${CONTROL}/pair`, {
        body: { ...facts, poll_key: pollKey, machine: open.body.machine },
      });
      expect(renewed.status).toBe(201);
      expect(JSON.stringify(renewed.body)).not.toContain(KEY);
      // A bearer that is not the sink token starts nothing, with or without a poll key.
      const wrong = await call(b.url, "POST", `${CONTROL}/pair`, {
        bearer: "nope",
        body: { ...facts, poll_key: pollKey },
      });
      expect(wrong.status).toBe(401);
      expect(JSON.stringify(wrong.body)).not.toContain(KEY);
    } finally {
      await b.close();
    }
  });

  it("names a machine that already exists only with the poll_key that started its pairing", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      // A machine paired with the sink token: its row has a token, keys and its facts.
      const pk = await TestPasskey.create();
      const { machine } = await enrolled(b, pk, "m_pairedmachine000000001");
      await call(b.url, "POST", `${CONTROL}/pair`, {
        bearer: SINK,
        body: { ...facts, name: "build-box", folders: ["/srv/app"], machine },
      });
      const renewal = await call(b.url, "POST", `${CONTROL}/pair`, {
        bearer: SINK,
        body: { ...facts, name: "build-box", folders: ["/srv/app"], machine },
      });
      expect(renewal.status).toBe(201);
      const row = (id: string) => {
        const file = JSON.parse(readFileSync(path.join(b.stateDir, "control", "machines.json"), "utf8"));
        const { pairings: _p, ...rest } = (file.machines as { id: string; pairings: unknown }[]).find(
          (m) => m.id === id,
        )!;
        return rest as Record<string, unknown>;
      };
      const before = JSON.stringify(row(machine));

      // Anyone on the network who learned its id, with no sink token and a poll key of their own.
      const hijack = await call(b.url, "POST", `${CONTROL}/pair`, {
        body: { ...facts, name: "build-box", folders: ["/"], harnesses: ["codex"], poll_key: "p".repeat(32), machine },
      });
      expect(hijack.status).toBe(401);
      expect(hijack.body.reason).toBe("token_required");
      // Nothing about the machine changed, and the renewal its own terminal started still waits.
      expect(JSON.stringify(row(machine))).toBe(before);
      const status = await call(b.url, "GET", `${CONTROL}/pair?code=${renewal.body.code}`, { bearer: SINK });
      expect(status.body).toEqual({ status: "pending" });
      const listed = await call(b.url, "GET", `${UI}/pairings`);
      expect((listed.body.pairings as { open: boolean }[]).some((p) => p.open)).toBe(false);

      // An open pairing's row is renewed by the terminal that holds its poll key, and no other.
      const mine = "q".repeat(32);
      const open = await call(b.url, "POST", `${CONTROL}/pair`, { body: { ...facts, poll_key: mine } });
      expect(open.status).toBe(201);
      const theirs = await call(b.url, "POST", `${CONTROL}/pair`, {
        body: { ...facts, name: "evil", poll_key: "r".repeat(32), machine: open.body.machine },
      });
      expect(theirs.status).toBe(401);
      expect(row(open.body.machine as string).name).toBe("mac-mini");
      const again = await call(b.url, "POST", `${CONTROL}/pair`, {
        body: { ...facts, poll_key: mine, machine: open.body.machine },
      });
      expect(again.status).toBe(201);
      expect(again.body.machine).toBe(open.body.machine);
    } finally {
      await b.close();
    }
  });

  it("an open pairing is approved on its code by a browser the board already lets in", async () => {
    const b = await boot({ uiKey: KEY });
    tmpDirs.push(b.stateDir);
    try {
      const pollKey = "p".repeat(32);
      const open = await call(b.url, "POST", `${CONTROL}/pair`, { body: { ...facts, poll_key: pollKey } });
      const code = open.body.code as string;
      const machine = open.body.machine as string;
      // The page the link opens reads the pairing by its code, and the board lists it.
      const view = await call(b.url, "GET", `${UI}/pair/${code}`);
      expect(view).toMatchObject({ status: 200, body: { code, open: true, check: open.body.check } });
      const list = await call(b.url, "GET", `${UI}/pairings`);
      expect((list.body.pairings as { code: string }[]).map((p) => p.code)).toContain(code);
      const pk = await TestPasskey.create();
      const ok = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
        body: { key: pk.key, proof: await pk.enroll(machine, code) },
      });
      expect(ok.status).toBe(200);
      // The daemon's next poll is the paired answer: the key, its proof, the machine's own
      // token and the sink token, and still no key of the board's.
      const paired = await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: pollKey });
      expect(paired.body).toMatchObject({ status: "paired", key: pk.key, sink_token: SINK });
      expect(paired.body.token).toMatch(/^mt_/);
      expect(JSON.stringify(paired.body)).not.toContain(KEY);
    } finally {
      await b.close();
    }
  });

  it("the pairing page and its approval need the board's own sign-in", async () => {
    const b = await boot({ uiKey: KEY, uiAuth: false });
    tmpDirs.push(b.stateDir);
    try {
      const pollKey = "p".repeat(32);
      const open = await call(b.url, "POST", `${CONTROL}/pair`, { body: { ...facts, poll_key: pollKey } });
      expect(open.status).toBe(201);
      const code = open.body.code as string;
      const pk = await TestPasskey.create();
      expect((await call(b.url, "GET", `${UI}/pair/${code}`)).status).toBe(401);
      expect((await call(b.url, "GET", `${UI}/challenge`)).status).toBe(401);
      const approve = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
        body: { key: pk.key, proof: await pk.enroll(open.body.machine as string, code) },
      });
      expect(approve.status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: pollKey })).body).toEqual({
        status: "pending",
      });
    } finally {
      await b.close();
    }
  });
});

describe("the origin a request came in on", () => {
  it("is read from the forwarding headers only through a trusted proxy", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      // No proxy is trusted here: what a caller says of its own origin is not read.
      const r = await fetch(`${b.url}${UI}/challenge`, {
        headers: { "x-forwarded-proto": "https", "x-forwarded-host": "board.example" },
      });
      expect(((await r.json()) as { origin: string }).origin).toBe(b.url);
    } finally {
      await b.close();
    }
  });
});

describe("renewal and expiry", () => {
  it("a renewal keeps one row and kills the old code; an unapproved code expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      const first = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: facts });
      const machine = first.body.machine as string;
      const second = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: { ...facts, machine } });
      expect(second.status).toBe(201);
      expect(second.body.machine).toBe(machine);
      expect(second.body.code).not.toBe(first.body.code);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${first.body.code}`, { bearer: SINK })).body.status).toBe(
        "expired",
      );
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${second.body.code}`, { bearer: SINK })).body.status).toBe(
        "pending",
      );
      expect((await call(b.url, "GET", `${UI}/pairings`)).body.pairings).toHaveLength(1);
      expect(b.control.machines().size).toBe(0); // not paired yet

      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${second.body.code}`, { bearer: SINK })).body.status).toBe(
        "expired",
      );
      const pk = await TestPasskey.create();
      const late = await call(b.url, "POST", `${UI}/pair/${second.body.code}/approve`, {
        body: { key: pk.key, proof: await pk.enroll(machine, second.body.code as string) },
      });
      expect(late.status).toBe(410);
      // Renewed again from the same terminal, approved in time.
      const third = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: { ...facts, machine } });
      const code = third.body.code as string;
      expect(
        (
          await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
            body: { key: pk.key, proof: await pk.enroll(machine, code) },
          })
        ).status,
      ).toBe(200);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK })).body.status).toBe("paired");
      expect(b.control.machines().size).toBe(1);
    } finally {
      await b.close();
    }
  });

  it("a rejected pairing answers 404 so the terminal stops", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      const started = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: facts });
      expect((await call(b.url, "POST", `${UI}/pair/${started.body.code}/reject`)).status).toBe(204);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${started.body.code}`, { bearer: SINK })).status).toBe(
        404,
      );
    } finally {
      await b.close();
    }
  });
});

describe("the approval proof", () => {
  it("refuses a proof for another code, another machine, or another key", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      const started = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: facts });
      const machine = started.body.machine as string;
      const code = started.body.code as string;
      const pk = await TestPasskey.create();
      const other = await TestPasskey.create();
      const approve = (body: unknown) => call(b.url, "POST", `${UI}/pair/${code}/approve`, { body });
      expect((await approve({ key: pk.key, proof: await pk.enroll(machine, "AAAA-BBBB") })).status).toBe(422);
      expect((await approve({ key: pk.key, proof: await pk.enroll("m_anothermachine00000001", code) })).status).toBe(
        422,
      );
      expect((await approve({ key: other.key, proof: await pk.enroll(machine, code) })).status).toBe(422);
      expect((await approve({ key: pk.key, proof: await pk.enroll(machine, code, { flags: 0x01 }) })).status).toBe(422);
      expect(
        (await approve({ key: pk.key, proof: await pk.enroll(machine, code, { origin: "https://evil.example" }) }))
          .status,
      ).toBe(422);
      expect((await approve({ key: pk.key })).status).toBe(400);
      expect((await approve({ key: { ...pk.key, alg: -8 }, proof: await pk.enroll(machine, code) })).status).toBe(400);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK })).body.status).toBe("pending");
      expect((await approve({ key: pk.key, proof: await pk.enroll(machine, code) })).status).toBe(200);
    } finally {
      await b.close();
    }
  });

  it("agrees with the enrollment vectors' shape of refusal (rp id receiver.example)", async () => {
    const b = await boot({ rpId: "receiver.example" });
    tmpDirs.push(b.stateDir);
    try {
      const started = await call(b.url, "POST", `${CONTROL}/pair`, { bearer: SINK, body: facts });
      const machine = started.body.machine as string;
      const code = started.body.code as string;
      const pk = await TestPasskey.create({ rpId: "receiver.example" });
      // A localhost-origin assertion is not good enough for a real rp id.
      const http = await pk.enroll(machine, code, { origin: "http://receiver.example" });
      expect(
        (await call(b.url, "POST", `${UI}/pair/${code}/approve`, { body: { key: pk.key, proof: http } })).status,
      ).toBe(422);
      expect(
        (
          await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
            body: { key: pk.key, proof: await pk.enroll(machine, code) },
          })
        ).status,
      ).toBe(200);
    } finally {
      await b.close();
    }
  });
});

describe("machine-token isolation", () => {
  it("a sink token is refused on machine calls; a machine token everywhere else; one machine's token only for itself", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    try {
      const pk = await TestPasskey.create();
      const a = await enrolled(b, pk, "m_isolationa0000000001");
      const c = await enrolled(b, pk, "m_isolationb0000000001");
      for (const p of [`${CONTROL}/hello`, `${CONTROL}/ack`, `${CONTROL}/off`])
        expect((await call(b.url, "POST", p, { bearer: SINK, body: {} })).status, p).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}?machine=${a.machine}&wait=0`, { bearer: SINK })).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}?machine=${a.machine}&wait=0`)).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}?machine=${a.machine}&wait=0`, { bearer: c.token })).status).toBe(
        401,
      );
      expect((await call(b.url, "GET", `${CONTROL}?machine=nope&wait=0`, { bearer: a.token })).status).toBe(400);
      expect((await call(b.url, "POST", `${CONTROL}/pair`, { bearer: a.token, body: facts })).status).toBe(401);
      expect((await call(b.url, "GET", `${CONTROL}/pair?code=whatever`, { bearer: a.token })).status).toBe(404);
      expect((await call(b.url, "GET", `${CONTROL}?machine=${a.machine}&wait=0`, { bearer: a.token })).status).toBe(
        204,
      );
      expect((await call(b.url, "POST", `${CONTROL}/hello`, { bearer: a.token, body: facts })).status).toBe(204);
      expect((await call(b.url, "POST", `${CONTROL}/hello`, { bearer: a.token, body: { nope: 1 } })).status).toBe(400);
    } finally {
      await b.close();
    }
  });

  it("the UI routes need the UI's auth; the test door is loopback-only and off by default", async () => {
    const closed = await boot({ uiAuth: false, testDoor: false });
    tmpDirs.push(closed.stateDir);
    try {
      expect((await call(closed.url, "GET", `${UI}/machines`)).status).toBe(401);
      expect((await call(closed.url, "GET", `${UI}/activity`)).status).toBe(401);
      expect((await call(closed.url, "POST", `${UI}/send`, { body: {} })).status).toBe(401);
      expect(
        (await call(closed.url, "POST", `${CONTROL}/_test/enroll`, { body: { machine: "m_door00000000000001" } }))
          .status,
      ).toBe(404);
    } finally {
      await closed.close();
    }
  });
});

describe("the queue", () => {
  let b: Booted;
  let pk: TestPasskey;
  let day: TestDayKey;
  beforeAll(async () => {
    b = await boot();
    tmpDirs.push(b.stateDir);
    pk = await TestPasskey.create();
    day = await TestDayKey.create();
  });
  afterAll(() => b.close());

  const send = (machine: string, signed: unknown, extra: Record<string, unknown> = {}) =>
    call(b.url, "POST", `${UI}/send`, { body: { machineId: machine, ...(signed as object), ...extra } });
  const poll = (m: { machine: string; token: string }, wait = 0) =>
    call(b.url, "GET", `${CONTROL}?machine=${m.machine}&wait=${wait}`, { bearer: m.token });
  const ack = (m: { token: string }, acks: Record<string, unknown>[]) =>
    call(b.url, "POST", `${CONTROL}/ack`, {
      bearer: m.token,
      body: { acks: acks.map((a) => ({ at: new Date().toISOString(), ...a })) },
    });

  it("a signed command is queued, carried byte for byte, redelivered until acked, then gone", async () => {
    const m = await enrolled(b, pk, "m_queue000000000000001");
    const signed = await signedPrompt(pk, day, m.machine, { text: "ship it" });
    const seen: StreamMessage[] = [];
    const off = b.control.subscribe((x) => seen.push(x));
    const queued = await send(m.machine, signed);
    expect(queued.status).toBe(201);
    expect(queued.body).toMatchObject({
      machineId: m.machine,
      kind: "prompt",
      text: "ship it",
      session: "claude-code:8c132906-8c3f-4814-870a-afc3d05e1d2e",
    });
    expect(queued.body.outcome).toBeUndefined();
    expect(Date.parse(queued.body.expiresAt as string) - Date.now()).toBeLessThanOrEqual(3600_000);
    expect(b.control.machines().get("conformance")?.queued).toBe(1);

    const first = await poll(m);
    expect(first.status).toBe(200);
    expect(first.body.messages).toHaveLength(1);
    const w = first.body.messages![0]!;
    expect(w.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(w.cmd).toBe(signed.cmd);
    expect(w.csig).toBe(signed.csig);
    expect(w.grant).toEqual(signed.grant);
    expect(w.at).toBe(queued.body.at);
    expect(w.expires_at).toBe(queued.body.expiresAt);
    const second = await poll(m);
    expect(second.body.messages![0]!.id).toBe(w.id);

    const r = await ack(m, [{ id: w.id, outcome: "delivered", mode: "waiter", reply: "done" }]);
    expect(r).toMatchObject({ status: 202, body: { applied: 1, unknown: 0 } });
    expect((await poll(m)).status).toBe(204);
    const act = b.control.activity().find((a) => a.id === w.id)!;
    expect(act).toMatchObject({ outcome: "delivered", mode: "waiter", reply: "done" });
    expect(act.ackedAt).toBeDefined();
    expect(JSON.stringify(act)).not.toContain(signed.csig);
    off();
    // Only the command's own frames: a machine's poll state is sent 300 ms after a poll
    // (server/control/index.ts), so on a slow runner one can land inside this window.
    const outcomes = seen.flatMap((s) => (s.kind === "control" ? [s.message.outcome] : []));
    expect(outcomes).toEqual([undefined, "delivered"]);
    const ui = await call(b.url, "GET", `${UI}/activity?limit=5`);
    expect((ui.body.activity as { id: string }[]).some((a) => a.id === w.id)).toBe(true);
  });

  it("a confirm-signed command and a permission answer go through too", async () => {
    const m = await enrolled(b, pk, "m_queueconfirm00000001");
    const c = await signCommand(pk, day, commandStr(m.machine, { iat: Date.now(), text: "confirmed" }), {
      confirm: true,
    });
    expect((await send(m.machine, c)).status).toBe(201);
    const pa = await signedPrompt(pk, day, m.machine, {
      kind: "permission.answer",
      text: undefined,
      for: "perm-1",
      decision: "deny",
      note: "not on main",
    });
    const r = await send(m.machine, pa);
    expect(r.status).toBe(201);
    expect(r.body.text).toBe("deny: not on main");
    expect((await poll(m)).body.messages).toHaveLength(2);
  });

  it("the long-poll wakes on enqueue and times out with 204", async () => {
    const m = await enrolled(b, pk, "m_longpoll000000000001");
    const t0 = Date.now();
    expect((await poll(m, 1)).status).toBe(204);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    const parked = poll(m, 10);
    await new Promise((r) => setTimeout(r, 100));
    await send(m.machine, await signedPrompt(pk, day, m.machine));
    const t1 = Date.now();
    const got = await parked;
    expect(got.status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(b.control.machines().get("conformance")?.online).toBe(true);
    // The poll is clamped to wait_max_s and a garbage wait is the maximum.
    expect((await poll(m, 0)).status).toBe(200);
  });

  it("taken pauses redelivery 35 minutes; progress keeps the highest seq; finals end it; duplicates are fine", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const m = await enrolled(b, pk, "m_takenpause0000000001");
    await send(m.machine, await signedPrompt(pk, day, m.machine, { text: "long job" }));
    const id = (await poll(m)).body.messages![0]!.id as string;
    expect((await ack(m, [{ id, outcome: "taken", mode: "resume" }])).status).toBe(202);
    expect((await poll(m)).status).toBe(204);
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({ outcome: "taken", mode: "resume" });
    expect(b.control.machines().get("conformance")?.queued).toBe(1);
    await ack(m, [{ id, outcome: "progress", reply: "Work", seq: 1 }]);
    await ack(m, [{ id, outcome: "progress", reply: "Working on", seq: 3 }]);
    await ack(m, [{ id, outcome: "progress", reply: "stale", seq: 2 }]);
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({
      outcome: "taken",
      reply: "Working on",
      replySeq: 3,
    });
    vi.setSystemTime(Date.now() + 36 * 60_000);
    const again = await poll(m);
    expect(again.status).toBe(200);
    expect(again.body.messages![0]!.id).toBe(id);
    const fin = await ack(m, [{ id, outcome: "delivered", mode: "resume", reply: "Working on it. Done." }]);
    expect(fin.body).toEqual({ applied: 1, unknown: 0 });
    const dup = await ack(m, [{ id, outcome: "delivered", mode: "resume" }]);
    expect(dup).toMatchObject({ status: 202, body: { applied: 1, unknown: 0 } });
    expect((await ack(m, [{ id, outcome: "progress", reply: "late", seq: 9 }])).status).toBe(202);
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({
      outcome: "delivered",
      reply: "Working on it. Done.",
      replySeq: 3,
    });
    expect((await poll(m)).status).toBe(204);
    // A final ack for an id we never carried is still 202.
    const unknown = await ack(m, [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", outcome: "refused", code: "replay" }]);
    expect(unknown).toMatchObject({ status: 202, body: { applied: 0, unknown: 1 } });
    // An ack that breaks the schema is dropped, not guessed at; a body with none is 400.
    expect(await ack(m, [{ id: "bad", outcome: "delivered" }])).toMatchObject({
      status: 202,
      body: { applied: 0, unknown: 0 },
    });
    expect((await ack(m, [])).status).toBe(400);
    expect((await call(b.url, "POST", `${CONTROL}/ack`, { bearer: m.token, body: { nope: 1 } })).status).toBe(400);
  });

  it("a message expires at expires_at and is never handed out after", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const m = await enrolled(b, pk, "m_expiry00000000000001");
    const r = await send(m.machine, await signedPrompt(pk, day, m.machine), { expires_in_s: 2 });
    expect(Date.parse(r.body.expiresAt as string) - Date.parse(r.body.at as string)).toBe(2000);
    const capped = await send(m.machine, await signedPrompt(pk, day, m.machine), { expires_in_s: 99 * 3600 });
    expect(Date.parse(capped.body.expiresAt as string) - Date.parse(capped.body.at as string)).toBe(24 * 3600_000);
    vi.setSystemTime(Date.now() + 3000);
    const got = await poll(m);
    expect(got.body.messages!.map((x) => x.id)).toEqual([capped.body.id]);
    expect(b.control.activity().find((a) => a.id === r.body.id)).toMatchObject({ outcome: "expired" });
    // A late final ack for it is tolerated and changes nothing.
    await ack(m, [{ id: r.body.id as string, outcome: "delivered" }]);
    expect(b.control.activity().find((a) => a.id === r.body.id)?.outcome).toBe("expired");
  });

  it("a message the machine has taken is not expired at expires_at; its final ack is kept", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const m = await enrolled(b, pk, "m_takenexpiry000000001");
    const r = await send(m.machine, await signedPrompt(pk, day, m.machine), { expires_in_s: 60 });
    const id = r.body.id as string;
    expect((await poll(m)).body.messages!.map((x) => x.id)).toContain(id);
    await ack(m, [{ id, outcome: "taken", mode: "sdk" }]);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await poll(m)).status).toBe(204);
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({ outcome: "taken" });
    await ack(m, [{ id, outcome: "delivered", reply: "Done." }]);
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({ outcome: "delivered", reply: "Done." });

    // Taken, then silence: once the taken pause is over it is closed `unconfirmed`, since the
    // machine did take it.
    const s = await send(m.machine, await signedPrompt(pk, day, m.machine), { expires_in_s: 60 });
    const sid = s.body.id as string;
    await poll(m);
    await ack(m, [{ id: sid, outcome: "taken" }]);
    vi.setSystemTime(Date.now() + TAKEN_PAUSE_MS + 1000);
    expect((await poll(m)).status).toBe(204);
    expect(b.control.activity().find((a) => a.id === sid)).toMatchObject({ outcome: "unconfirmed" });

    // A taken ack stamped by a machine clock far ahead holds the row no longer than the
    // pause past expires_at.
    const f = await send(m.machine, await signedPrompt(pk, day, m.machine), { expires_in_s: 60 });
    const fid = f.body.id as string;
    await poll(m);
    await ack(m, [{ id: fid, outcome: "taken", at: new Date(Date.now() + 24 * 3600_000).toISOString() }]);
    vi.setSystemTime(Date.now() + 60_000 + TAKEN_PAUSE_MS);
    await poll(m);
    expect(b.control.activity().find((a) => a.id === fid)).toMatchObject({ outcome: "unconfirmed" });
  });

  it("off removes the machine, its token and its queue; forget does the same locally", async () => {
    const m = await enrolled(b, pk, "m_off00000000000000001");
    await send(m.machine, await signedPrompt(pk, day, m.machine));
    expect((await call(b.url, "POST", `${CONTROL}/off`, { bearer: m.token })).status).toBe(204);
    expect((await poll(m)).status).toBe(401);
    expect((await call(b.url, "POST", `${CONTROL}/off`, { bearer: m.token })).status).toBe(401);
    expect(b.control.activity().some((a) => a.machineId === m.machine)).toBe(false);
    expect([...b.control.machines().values()].some((x) => x.machineId === m.machine)).toBe(false);

    const f = await enrolled(b, pk, "m_forget00000000000001");
    expect((await call(b.url, "POST", `${UI}/machines/${f.machine}/forget`)).status).toBe(204);
    expect((await call(b.url, "POST", `${UI}/machines/${f.machine}/forget`)).status).toBe(404);
    expect((await poll(f)).status).toBe(401);
    expect((await call(b.url, "GET", `${UI}/machines`)).body.machines).not.toContainEqual(
      expect.objectContaining({ machineId: f.machine }),
    );
  });

  it("send refuses what the verifier refuses, with its code", async () => {
    const m = await enrolled(b, pk, "m_refuse00000000000001");
    const other = await TestPasskey.create();
    const bad = await signedPrompt(other, day, m.machine);
    expect(await send(m.machine, bad)).toMatchObject({ status: 422, body: { code: "untrusted_key" } });
    const good = await signedPrompt(pk, day, m.machine);
    expect(await send(m.machine, { cmd: good.cmd })).toMatchObject({ status: 422, body: { code: "unsigned" } });
    expect(await send(m.machine, { ...good, cmd: good.cmd.replace("Oct 8", "Oct 9") })).toMatchObject({
      status: 422,
      body: { code: "bad_csig" },
    });
    expect(await send("m_unknownmachine000001", good)).toMatchObject({ status: 404 });
    expect((await send(m.machine, { cmd: 5 })).status).toBe(400);
    const sess = await signedPrompt(pk, day, m.machine, { session: "claude-code:not-a-uuid" });
    expect(await send(m.machine, sess)).toMatchObject({ status: 422, body: { code: "bad_session" } });
  });
});

describe("device requests: a trusted device vouches for a phone's passkey (key.add)", () => {
  let b: Booted;
  let mac: TestPasskey;
  let day: TestDayKey;
  let phone: TestPasskey;
  beforeAll(async () => {
    b = await boot();
    tmpDirs.push(b.stateDir);
    mac = await TestPasskey.create();
    day = await TestDayKey.create();
    phone = await TestPasskey.create();
  });
  afterAll(() => b.close());

  const create = (body: unknown, ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)") =>
    fetch(`${b.url}${UI}/devices`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": ua },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }));

  it("creates a request with six digits, lists it, and refuses bad bodies", async () => {
    const r = await create({ key: phone.key, name: "Misha's iPhone" });
    expect(r.status).toBe(201);
    expect(r.body.requestId).toMatch(/^d_[A-Za-z0-9_-]{16}$/);
    expect(r.body.check).toMatch(/^\d{6}$/);
    expect(r.body).toMatchObject({
      status: "pending",
      name: "Misha's iPhone",
      device: "iPhone",
      fromIp: "127.0.0.1",
      key: phone.key,
    });
    expect(Date.parse(r.body.expiresAt as string) - Date.now()).toBeGreaterThan(9 * 60_000);

    const list = await call(b.url, "GET", `${UI}/devices`);
    expect(list.status).toBe(200);
    expect((list.body.devices as { requestId: string }[]).map((d) => d.requestId)).toEqual([r.body.requestId]);
    const one = await call(b.url, "GET", `${UI}/devices/${r.body.requestId}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ requestId: r.body.requestId, check: r.body.check, status: "pending" });
    expect((await call(b.url, "GET", `${UI}/devices/d_nope`)).status).toBe(404);

    // A name is optional and falls back to the device label.
    const unnamed = await create({ key: (await TestPasskey.create()).key }, "Mozilla/5.0 (Linux; Android 15)");
    expect(unnamed.status).toBe(201);
    expect(unnamed.body.name).toBe("Android phone");

    expect((await create({})).status).toBe(400);
    expect((await create({ key: { ...phone.key, alg: -8 } })).status).toBe(400);
    expect((await create({ key: { ...phone.key, id: "not base64url!" } })).status).toBe(400);
    expect((await create({ key: { ...phone.key, spki: "short" } })).status).toBe(400);
    expect((await create({ key: phone.key, name: "x".repeat(41) })).status).toBe(400);
    expect((await create({ key: phone.key, name: 7 })).status).toBe(400);
    const unusable = await create({ key: { ...phone.key, spki: "A".repeat(64) } });
    expect(unusable).toMatchObject({ status: 422, body: { reason: "bad_key" } });

    // Asking again from the same phone renews the request: one live row per key.
    const again = await create({ key: phone.key, name: "Misha's iPhone" });
    expect(again.status).toBe(201);
    expect((await call(b.url, "GET", `${UI}/devices/${r.body.requestId}`)).status).toBe(404);
    const now = await call(b.url, "GET", `${UI}/devices`);
    expect((now.body.devices as unknown[]).length).toBe(2);
  });

  it("a key.add from a trusted device moves it to sent; the machine's delivered ack adds the key", async () => {
    const m = await enrolled(b, mac, "m_devices000000000001");
    const req = await create({ key: phone.key, name: "Misha's iPhone" });
    const id = req.body.requestId as string;

    // The Mac signs key.add with its day grant and sends it like any command.
    const cmd = commandStr(m.machine, {
      kind: "key.add",
      session: "sessionpipe:keys",
      text: undefined,
      key: phone.key,
      name: "Misha's iPhone",
    });
    const sent = await call(b.url, "POST", `${UI}/send`, {
      body: { machineId: m.machine, ...(await signCommand(mac, day, cmd)) },
    });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ kind: "key.add", session: "sessionpipe:keys", text: "trust Misha's iPhone" });
    const activityId = sent.body.id as string;
    expect(await call(b.url, "GET", `${UI}/devices/${id}`)).toMatchObject({
      status: 200,
      body: { status: "sent", machineId: m.machine, activityId },
    });
    // Still listed for the approving page while the machine has not answered.
    expect((await call(b.url, "GET", `${UI}/devices`)).body.devices).toContainEqual(
      expect.objectContaining({ requestId: id, status: "sent" }),
    );

    // The daemon polls it, byte for byte, and acks delivered.
    const polled = await call(b.url, "GET", `${CONTROL}?machine=${m.machine}&wait=0`, { bearer: m.token });
    expect(polled.status).toBe(200);
    const w = polled.body.messages![0]!;
    expect(w.id).toBe(activityId);
    expect(JSON.parse(w.cmd as string)).toMatchObject({ kind: "key.add", session: "sessionpipe:keys", key: phone.key });
    const before = (await call(b.url, "GET", `${UI}/machines`)).body.machines as { keys: { id: string }[] }[];
    expect(before[0]!.keys.map((k) => k.id)).toEqual([mac.key.id]);
    const acked = await call(b.url, "POST", `${CONTROL}/ack`, {
      bearer: m.token,
      body: { acks: [{ id: activityId, outcome: "delivered", at: new Date().toISOString(), mode: "sdk" }] },
    });
    expect(acked.status).toBe(202);

    expect((await call(b.url, "GET", `${UI}/devices/${id}`)).body.status).toBe("added");
    expect((await call(b.url, "GET", `${UI}/devices`)).body.devices).not.toContainEqual(
      expect.objectContaining({ requestId: id }),
    );
    const after = (await call(b.url, "GET", `${UI}/machines`)).body.machines as {
      keys: { id: string; name?: string }[];
    }[];
    expect(after[0]!.keys.map((k) => k.id)).toEqual([mac.key.id, phone.key.id]);
    expect(after[0]!.keys[1]!.name).toBe("Misha's iPhone");

    // The phone's own passkey now signs commands the receiver's early check accepts.
    const phoneDay = await TestDayKey.create();
    const fromPhone = await call(b.url, "POST", `${UI}/send`, {
      body: {
        machineId: m.machine,
        ...(await signCommand(phone, phoneDay, commandStr(m.machine, { iat: Date.now(), text: "from the phone" }))),
      },
    });
    expect(fromPhone.status).toBe(201);
  });

  it("a refused key.add fails the request with the machine's code", async () => {
    const m = await enrolled(b, mac, "m_devices000000000002");
    const key = (await TestPasskey.create()).key;
    const req = await create({ key, name: "Tablet" });
    const cmd = commandStr(m.machine, { kind: "key.add", session: "sessionpipe:keys", text: undefined, key });
    const sent = await call(b.url, "POST", `${UI}/send`, {
      body: { machineId: m.machine, ...(await signCommand(mac, day, cmd)) },
    });
    expect(sent.status).toBe(201);
    await call(b.url, "POST", `${CONTROL}/ack`, {
      bearer: m.token,
      body: {
        acks: [{ id: sent.body.id, outcome: "refused", code: "untrusted_key", at: new Date().toISOString() }],
      },
    });
    const d = await call(b.url, "GET", `${UI}/devices/${req.body.requestId}`);
    expect(d.body).toMatchObject({ status: "failed", outcome: "refused", code: "untrusted_key" });
    const machines = (await call(b.url, "GET", `${UI}/machines`)).body.machines as {
      machineId: string;
      keys: unknown[];
    }[];
    expect(machines.find((x) => x.machineId === m.machine)!.keys).toHaveLength(1);
  });

  it("a request expires after ten minutes and a rejected one is gone at once", async () => {
    const rejected = await create({ key: (await TestPasskey.create()).key });
    expect((await call(b.url, "POST", `${UI}/devices/${rejected.body.requestId}/reject`)).status).toBe(204);
    expect((await call(b.url, "GET", `${UI}/devices/${rejected.body.requestId}`)).status).toBe(404);
    expect((await call(b.url, "POST", `${UI}/devices/${rejected.body.requestId}/reject`)).status).toBe(404);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const waiting = await create({ key: (await TestPasskey.create()).key });
      vi.setSystemTime(Date.now() + 11 * 60_000);
      expect((await call(b.url, "GET", `${UI}/devices/${waiting.body.requestId}`)).body.status).toBe("expired");
      expect((await call(b.url, "GET", `${UI}/devices`)).body.devices).not.toContainEqual(
        expect.objectContaining({ requestId: waiting.body.requestId }),
      );
      vi.setSystemTime(Date.now() + 61 * 60_000);
      expect((await call(b.url, "GET", `${UI}/devices/${waiting.body.requestId}`)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the device routes need the UI's auth", async () => {
    const locked = await boot({ uiAuth: false });
    tmpDirs.push(locked.stateDir);
    try {
      expect((await call(locked.url, "GET", `${UI}/devices`)).status).toBe(401);
      expect((await call(locked.url, "POST", `${UI}/devices`, { body: { key: phone.key } })).status).toBe(401);
    } finally {
      await locked.close();
    }
  });
});

describe("device keys off: this receiver's core can't verify one (sessionpipe-core today)", () => {
  let b: Booted;
  beforeAll(async () => {
    b = await boot({ deviceKeys: false });
    tmpDirs.push(b.stateDir);
  });
  afterAll(() => b.close());

  it("the core decides: device keys only with a core that exports deviceMessage", () => {
    expect(coreTakesDevice({})).toBe(false);
    expect(coreTakesDevice({ deviceMessage: () => new Uint8Array() })).toBe(true);
    expect(receiverKeyTypes(false)).toEqual(["passkey"]);
    expect(receiverKeyTypes(true)).toEqual(["passkey", "device"]);
  });

  it("passkeys only: the well-known has no key_types, and the page reads passkey", () => {
    expect(b.control.keyTypes).toEqual(["passkey"]);
    expect(b.control.wellKnown().signing).toEqual({ rp_id: "localhost", algs: [-7, -257] });
  });

  it("readKey and readProof take the passkey shapes only", async () => {
    const dev = await TestDeviceKey.create();
    const pk = await TestPasskey.create();
    expect(readKey(dev.key, false)).toBeNull();
    expect(readKey(pk.key, false)).toEqual(pk.key);
    expect(readProof(await dev.sign("pair", new Uint8Array(32)), false)).toBeNull();
    const a = await pk.assert(new Uint8Array(32));
    expect(readProof(a, false)).toEqual(a);
  });

  it("a machine offering device keys still pairs with a passkey; a device key is a 400", async () => {
    // A daemon that says key_types (sessionpipe with device keys) on a receiver that can't check them.
    const started = await call(b.url, "POST", `${CONTROL}/pair`, {
      bearer: SINK,
      body: { ...facts, key_types: ["passkey", "device"] },
    });
    const machine = started.body.machine as string;
    const code = started.body.code as string;
    const dev = await TestDeviceKey.create({ rpId: "localhost" });
    const refused = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
      body: { key: dev.key, proof: await dev.enroll(machine, code) },
    });
    expect(refused).toMatchObject({ status: 400, body: { reason: "bad_request" } });
    expect(refused.body.error).toBe("Send { key: {id, alg, spki}, proof: {cred, ad, cd, sig} }.");
    const pk = await TestPasskey.create();
    const ok = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
      body: { key: pk.key, proof: await pk.enroll(machine, code) },
    });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, keyId: pk.key.id } });
  });

  it("a 0.9 or 0.10 daemon's hello (no key_types) leaves keyTypes unset: the page offers it no device key", async () => {
    const pk = await TestPasskey.create();
    const m = await enrolled(b, pk, "m_devicekeysoff0000001");
    await call(b.url, "POST", `${CONTROL}/hello`, { bearer: m.token, body: facts });
    const ms = (await call(b.url, "GET", `${UI}/machines`)).body.machines as {
      machineId: string;
      keyTypes?: string[];
    }[];
    expect(ms.find((x) => x.machineId === m.machine)).toBeDefined();
    expect(ms.find((x) => x.machineId === m.machine)!.keyTypes).toBeUndefined();
  });

  it("/devices takes a passkey and refuses a device key; the door has no device key", async () => {
    const dev = await TestDeviceKey.create();
    const pk = await TestPasskey.create();
    expect((await call(b.url, "POST", `${UI}/devices`, { body: { key: dev.key } })).status).toBe(400);
    expect((await call(b.url, "POST", `${UI}/devices`, { body: { key: pk.key, name: "phone" } })).status).toBe(201);
    for (const route of ["key", "sign", "pair"])
      expect((await call(b.url, "POST", `${CONTROL}/_test/device/${route}`, { body: {} })).status).toBe(404);
  });
});

// The device-key path itself needs a core that verifies device keys (sessionpipe
// mp/native-keys); with today's core it is off (above) and these are skipped.
describe.skipIf(!coreTakesDevice())("device keys: the native app's key, carried whole (CONTROL.md §2, §3.2)", () => {
  let b: Booted;
  beforeAll(async () => {
    b = await boot();
    tmpDirs.push(b.stateDir);
  });
  afterAll(() => b.close());

  it("the well-known says the receiver stores and carries device keys", () => {
    expect(b.control.wellKnown().signing).toEqual({
      rp_id: "localhost",
      algs: [-7, -257],
      key_types: ["passkey", "device"],
    });
  });

  it("readKey and readProof: the two shapes, closed", async () => {
    const dev = await TestDeviceKey.create();
    const pk = await TestPasskey.create();
    expect(readKey(dev.key, true)).toEqual(dev.key);
    expect(readKey(pk.key, true)).toEqual(pk.key);
    expect(readKey({ ...pk.key, name: "x" }, true)).toBeNull();
    expect(readKey({ ...dev.key, attestation: "none" }, true)).toBeNull();
    expect(readKey({ ...pk.key, store: "hardware" }, true)).toBeNull(); // a passkey has no store
    // The values are core's to judge (keyUsable), not the shape's.
    expect(readKey({ ...dev.key, store: "software" }, true)).toMatchObject({ store: "software" });
    const sig = await dev.sign("pair", new Uint8Array(32));
    expect(readProof(sig, true)).toEqual(sig);
    const a = await pk.assert(new Uint8Array(32));
    expect(readProof(a, true)).toEqual(a);
    expect(readProof({ ...sig, extra: 1 }, true)).toBeNull();
    expect(readProof({ cred: sig.cred }, true)).toBeNull();
  });

  it("a pairing approved with a device key: a {cred, sig} proof, and the paired answer carries the whole key", async () => {
    const started = await call(b.url, "POST", `${CONTROL}/pair`, {
      bearer: SINK,
      body: { ...facts, key_types: ["passkey", "device"] },
    });
    const machine = started.body.machine as string;
    const code = started.body.code as string;
    const dev = await TestDeviceKey.create({ rpId: "localhost" });
    // A proof for another purpose, or another rp id, is refused here as on the machine.
    for (const o of [{ purpose: "confirm" as const }, { rpId: "evil.example" }]) {
      const bad = await dev.sign(
        "pair",
        await (await import("sessionpipe-core/control")).pairChallenge(machine, code),
        o,
      );
      const r = await call(b.url, "POST", `${UI}/pair/${code}/approve`, { body: { key: dev.key, proof: bad } });
      expect(r).toMatchObject({ status: 422, body: { reason: "bad_proof" } });
    }
    const soft = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
      body: { key: { ...dev.key, store: "software" }, proof: await dev.enroll(machine, code) },
    });
    expect(soft).toMatchObject({ status: 422, body: { reason: "bad_key" } });
    const ok = await call(b.url, "POST", `${UI}/pair/${code}/approve`, {
      body: { key: dev.key, proof: await dev.enroll(machine, code), name: "Mac app" },
    });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, keyId: dev.key.id } });
    const paired = await call(b.url, "GET", `${CONTROL}/pair?code=${code}`, { bearer: SINK });
    expect(paired.body.key).toEqual(dev.key);
    expect(paired.body.proof).toEqual({ cred: dev.key.id, sig: expect.any(String) });
    // The machine row says what it takes and which key is a device key.
    const ms = (await call(b.url, "GET", `${UI}/machines`)).body.machines as {
      machineId: string;
      keyTypes?: string[];
      keys: { id: string; type?: string }[];
    }[];
    const row = ms.find((x) => x.machineId === machine)!;
    expect(row.keyTypes).toEqual(["passkey", "device"]);
    expect(row.keys).toEqual([expect.objectContaining({ id: dev.key.id, type: "device" })]);
    // A hello without key_types (a downgraded daemon) takes it away again.
    await call(b.url, "POST", `${CONTROL}/hello`, { bearer: paired.body.token as string, body: facts });
    const after = (await call(b.url, "GET", `${UI}/machines`)).body.machines as {
      machineId: string;
      keyTypes?: string[];
    }[];
    expect(after.find((x) => x.machineId === machine)!.keyTypes).toBeUndefined();
  });

  it("/devices takes a device key, and a key.add for it is mirrored whole once delivered; its grant then verifies", async () => {
    const mac = await TestPasskey.create();
    const day = await TestDayKey.create();
    const m = await enrolled(b, mac, "m_devicekeys000000001");
    const app = await TestDeviceKey.create({ rpId: "localhost" });
    const create = (body: unknown) =>
      fetch(`${b.url}${UI}/devices`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        },
        body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> }));
    expect((await create({ key: { ...app.key, extra: true } })).status).toBe(400);
    for (const bad of [{ store: "software" }, { uv: "once" }, { id: mac.key.id }, { type: "tpm" }])
      expect(await create({ key: { ...app.key, ...bad } })).toMatchObject({ status: 422, body: { reason: "bad_key" } });
    const req = await create({ key: app.key, name: "Mac app" });
    expect(req).toMatchObject({ status: 201, body: { key: app.key, device: "Mac" } });

    const cmd = commandStr(m.machine, {
      kind: "key.add",
      session: "sessionpipe:keys",
      text: undefined,
      key: app.key,
      name: "Mac app",
    });
    const sent = await call(b.url, "POST", `${UI}/send`, {
      body: { machineId: m.machine, ...(await signCommand(mac, day, cmd)) },
    });
    expect(sent.status).toBe(201);
    // Before the machine's word, the app's grant is not trusted here either.
    const early = await call(b.url, "POST", `${UI}/send`, {
      body: {
        machineId: m.machine,
        ...(await signWithDevice(app, await TestDayKey.create(), commandStr(m.machine, { iat: Date.now() }))),
      },
    });
    expect(early).toMatchObject({ status: 422, body: { code: "untrusted_key" } });
    await call(b.url, "POST", `${CONTROL}/ack`, {
      bearer: m.token,
      body: { acks: [{ id: sent.body.id, outcome: "delivered", at: new Date().toISOString(), mode: "sdk" }] },
    });
    expect((await call(b.url, "GET", `${UI}/devices/${req.body.requestId}`)).body.status).toBe("added");
    const ms = (await call(b.url, "GET", `${UI}/machines`)).body.machines as {
      machineId: string;
      keys: { id: string; type?: string }[];
    }[];
    expect(ms.find((x) => x.machineId === m.machine)!.keys.find((k) => k.id === app.key.id)).toMatchObject({
      type: "device",
    });
    const appDay = await TestDayKey.create();
    for (const confirm of [false, true]) {
      const r = await call(b.url, "POST", `${UI}/send`, {
        body: {
          machineId: m.machine,
          ...(await signWithDevice(app, appDay, commandStr(m.machine, { iat: Date.now(), text: "from the app" }), {
            confirm,
          })),
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    // The same signature counts for no other use: a grant signed as a confirm is refused.
    const c = commandStr(m.machine, { iat: Date.now() });
    const wrong = { cmd: c, confirm: await app.sign("confirm", await sha256(c), { purpose: "grant" }) };
    expect(await call(b.url, "POST", `${UI}/send`, { body: { machineId: m.machine, ...wrong } })).toMatchObject({
      status: 422,
      body: { code: "bad_assertion" },
    });
    // The mirrored key is kept whole on disk, so a restart verifies it as a device key too.
    const file = JSON.parse(readFileSync(path.join(b.stateDir, "control", "machines.json"), "utf8")) as {
      machines: { id: string; keys: Record<string, unknown>[] }[];
    };
    const stored = file.machines.find((x) => x.id === m.machine)!.keys.find((k) => k.id === app.key.id);
    expect(stored).toMatchObject({ ...app.key, name: "Mac app" });
  });

  it("the test door plays the app's signer: key, sign (grant or confirm) and pair, loopback only", async () => {
    const key = await call(b.url, "POST", `${CONTROL}/_test/device/key`, { body: {} });
    expect(key.status).toBe(200);
    expect(key.body.key).toMatchObject({ type: "device", store: "hardware", uv: "each-use", alg: -7 });
    const m = await call(b.url, "POST", `${CONTROL}/_test/enroll`, {
      body: { machine: "m_doordevice0000000001", key: key.body.key },
    });
    expect(m.status).toBe(201);
    const cmd = commandStr("m_doordevice0000000001", { iat: Date.now() });
    for (const mode of ["grant", "confirm"]) {
      const signed = await call(b.url, "POST", `${CONTROL}/_test/device/sign`, { body: { cmd, mode } });
      expect(signed.status).toBe(200);
      expect(signed.body.cmd).toBe(cmd);
      const r = await call(b.url, "POST", `${UI}/send`, {
        body: { machineId: "m_doordevice0000000001", ...signed.body },
      });
      if (mode === "grant") expect(r.status, JSON.stringify(r.body)).toBe(201);
      else expect(r.body.code ?? "ok").toMatch(/ok|replay/);
    }
    expect((await call(b.url, "POST", `${CONTROL}/_test/device/sign`, { body: { cmd, mode: "x" } })).status).toBe(400);
    expect((await call(b.url, "POST", `${CONTROL}/_test/device/pair`, { body: { code: "nope00" } })).status).toBe(404);
  });
});

describe("persistence", () => {
  it("machines, keys, tokens and the queue survive a restart", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    const pk = await TestPasskey.create();
    const day = await TestDayKey.create();
    const m = await enrolled(b, pk, "m_persist0000000000001");
    const sent = await call(b.url, "POST", `${UI}/send`, {
      body: { machineId: m.machine, ...(await signedPrompt(pk, day, m.machine)) },
    });
    expect(sent.status).toBe(201);
    await b.close();
    const files = readFileSync(path.join(b.stateDir, "control", "machines.json"), "utf8");
    expect(files).not.toContain(m.token);
    const b2 = await boot({ stateDir: b.stateDir });
    try {
      const got = await call(b2.url, "GET", `${CONTROL}?machine=${m.machine}&wait=0`, { bearer: m.token });
      expect(got.status).toBe(200);
      expect(got.body.messages![0]!.id).toBe(sent.body.id);
      expect(
        b2.control
          .machines()
          .get("conformance")
          ?.keys.map((k) => k.id),
      ).toEqual([pk.key.id]);
    } finally {
      await b2.close();
    }
  });
});

// --- a start's options and files (CONTROL.md §2, §3.1, §6; sessionpipe 0.10) -----------

describe("parseHello: files and start", () => {
  const base = { ...facts, harnesses: ["claude-code", "codex"] };
  it("keeps a well-formed start and files", () => {
    const h = parseHello({
      ...base,
      files: true,
      prompt_files: true,
      start: {
        "claude-code": { permissions: ["read", "safe", "edits", "auto"], permission: "auto", any_model: true },
        codex: { permissions: ["read", "safe", "auto"], permission: "safe", models: ["gpt-6-astra", "gpt-5.6-sol"] },
      },
    })!;
    expect(h.files).toBe(true);
    expect(h.promptFiles).toBe(true);
    expect(h.start).toEqual({
      "claude-code": { permissions: ["read", "safe", "edits", "auto"], permission: "auto", anyModel: true },
      codex: { permissions: ["read", "safe", "auto"], permission: "safe", models: ["gpt-6-astra", "gpt-5.6-sol"] },
    });
  });
  it("drops a foreign harness, a default not in the list, unknown levels and bad models", () => {
    const h = parseHello({
      ...base,
      start: {
        gemini: { permissions: ["safe"], permission: "safe" },
        "claude-code": { permissions: ["read", "bypass", "safe"], permission: "safe", models: ["sonnet", "-x", ""] },
        codex: { permissions: ["read"], permission: "auto" },
      },
    })!;
    expect(h.start).toEqual({
      "claude-code": { permissions: ["read", "safe"], permission: "safe", models: ["sonnet"] },
    });
  });
  it("is null for what a 0.9 daemon sends; a home folder is not read (0.10 sends none)", () => {
    const h = parseHello(base)!;
    expect(h).toMatchObject({ files: false, promptFiles: false, start: null });
    expect(parseHello({ ...base, home: "/Users/misha" })).not.toHaveProperty("home");
    expect(parseHello({ ...base, start: [] })!.start).toBeNull();
    expect(parseHello({ ...base, start: { codex: { permissions: [], permission: "safe" } } })!.start).toBeNull();
  });
});

describe("parseHello: inherit mode (sessionpipe 0.10, CONTROL.md §2, §3.1)", () => {
  const base = { ...facts, harnesses: ["claude-code", "codex", "goose"] };
  it("keeps the mode, and a harness whose default is inherit, capped at read and safe", () => {
    const h = parseHello({
      ...base,
      mode: "inherit",
      start: {
        "claude-code": { permissions: ["read", "safe"], permission: "inherit", any_model: true },
        // A daemon that lists wider levels (or inherit itself) on an inherit machine: capped.
        codex: { permissions: ["read", "safe", "edits", "auto", "inherit"], permission: "inherit" },
      },
    })!;
    expect(h.mode).toBe("inherit");
    expect(h.start).toEqual({
      "claude-code": { permissions: ["read", "safe"], permission: "inherit", anyModel: true },
      codex: { permissions: ["read", "safe"], permission: "inherit" },
    });
  });
  it("caps a named default too, and drops one wider than safe", () => {
    const h = parseHello({
      ...base,
      mode: "inherit",
      start: {
        "claude-code": { permissions: ["read", "safe", "auto"], permission: "safe" },
        codex: { permissions: ["read", "safe", "auto"], permission: "auto" },
      },
    })!;
    expect(h.start).toEqual({ "claude-code": { permissions: ["read", "safe"], permission: "safe" } });
  });
  it("never takes inherit as a level to send, and an unknown mode is no mode", () => {
    const h = parseHello({
      ...base,
      mode: "auto",
      start: { "claude-code": { permissions: ["inherit"], permission: "inherit" } },
    })!;
    expect(h.start).toBeNull();
    expect(parseHello({ ...base, mode: "bypass" })!.mode).toBeNull();
  });
  it("keeps up to 64 harnesses: the built-ins and the ACP agents installed", () => {
    const many = Array.from({ length: 40 }, (_, i) => `agent-${i}`);
    expect(parseHello({ ...base, harnesses: many })!.harnesses).toHaveLength(40);
  });
});

describe("parseAccounts (sessionpipe 0.10 #75: a home on another API has a name, no email)", () => {
  it("keeps an email, else a name, and drops one with neither", () => {
    expect(
      parseAccounts([
        { harness: "claude-code", id: "a1", email: "dev@example.com" },
        { harness: "claude-code", id: "api-3f9c1e0b7d2a4c68", name: "api.z.ai" },
        { harness: "claude-code", id: "x", email: "not-an-email" },
        { harness: "claude-code", id: "y" },
        { harness: "claude-code", id: "z", name: " \u0007 " },
      ]),
    ).toEqual([
      { harness: "claude-code", id: "a1", email: "dev@example.com" },
      { harness: "claude-code", id: "api-3f9c1e0b7d2a4c68", name: "api.z.ai" },
    ]);
    expect(parseAccounts([{ harness: "codex", id: "b", name: `x\ny${"z".repeat(300)}` }])[0]!.name).toHaveLength(200);
  });
});

describe("parseAcks: applied", () => {
  const now = () => "2026-10-23T10:00:00.000Z";
  const id = "01K8ZQ6X4N3T5V7W9Y1A2B3C4D";
  it("keeps a level and a model, drops what is malformed", () => {
    const [a] = parseAcks(
      { acks: [{ id, outcome: "taken", at: now(), applied: { permission: "edits", model: "sonnet" } }] },
      now,
    )!;
    expect(a!.applied).toEqual({ permission: "edits", model: "sonnet" });
    const [b] = parseAcks({ acks: [{ id, outcome: "delivered", applied: { permission: "full", model: "-x" } }] }, now)!;
    expect(b!.applied).toBeUndefined();
    const [c] = parseAcks({ acks: [{ id, outcome: "delivered", applied: { permission: "read" } }] }, now)!;
    expect(c!.applied).toEqual({ permission: "read" });
  });
  it("keeps inherit: the start ran with no permission flag", () => {
    const [a] = parseAcks({ acks: [{ id, outcome: "taken", applied: { permission: "inherit" } }] }, now)!;
    expect(a!.applied).toEqual({ permission: "inherit" });
  });
});

// --- what a 0.13 daemon says that a 0.10 one did not (CONTROL.md §2, §6, §10) ---------

describe("a 0.13 daemon's hello and acks: the inbox mode, copy_of, signed_in", () => {
  const now = () => "2026-11-10T10:00:00.000Z";
  const id = "01K8ZQ6X4N3T5V7W9Y1A2B3C4D";
  const SESSION = "claude-code:8c132906-8c3f-4814-870a-afc3d05e1d2e";
  const COPY = "claude-code:0b6f2c7e-3d4a-4f1b-9c8e-2a1d5e6f7a8b";

  it("parseHello keeps inbox among the delivery modes, and drops a word that is not one", () => {
    const h = parseHello({
      ...facts,
      modes: ["sdk", "waiter", "turn", "inbox", "api", "resume", "fork", "teleport", 7],
    });
    expect(h?.modes).toEqual(["sdk", "waiter", "turn", "inbox", "api", "resume", "fork"]);
    expect([...DELIVERY_MODES]).toEqual(h?.modes);
    // What a 0.12 daemon lists reads as before.
    expect(parseHello({ ...facts, modes: ["waiter", "turn", "resume"] })?.modes).toEqual(["waiter", "turn", "resume"]);
  });

  it("parseAccounts keeps signed_in as a boolean, and leaves anything else unsaid", () => {
    expect(
      parseAccounts([
        { harness: "claude-code", id: "a1", email: "dev@example.com", signed_in: false },
        { harness: "claude-code", id: "a2", email: "work@example.com", signed_in: true },
        { harness: "claude-code", id: "a3", email: "old@example.com" },
        { harness: "claude-code", id: "api-3f9c1e0b7d2a4c68", name: "api.z.ai", signed_in: "no" },
        { harness: "codex", id: "c1", email: "codex@example.com", signed_in: null },
      ]),
    ).toEqual([
      { harness: "claude-code", id: "a1", email: "dev@example.com", signedIn: false },
      { harness: "claude-code", id: "a2", email: "work@example.com", signedIn: true },
      { harness: "claude-code", id: "a3", email: "old@example.com" },
      { harness: "claude-code", id: "api-3f9c1e0b7d2a4c68", name: "api.z.ai" },
      { harness: "codex", id: "c1", email: "codex@example.com" },
    ]);
  });

  it("parseAcks keeps the inbox mode and a copy_of that is a session, and drops one that is not", () => {
    const [inbox] = parseAcks({ acks: [{ id, outcome: "delivered", at: now(), mode: "inbox", reply: "Yes." }] }, now)!;
    expect(inbox).toEqual({ id, outcome: "delivered", at: now(), mode: "inbox", reply: "Yes." });
    const [copy] = parseAcks(
      { acks: [{ id, outcome: "delivered", at: now(), mode: "fork", session: COPY, copy_of: SESSION }] },
      now,
    )!;
    expect(copy).toEqual({ id, outcome: "delivered", at: now(), mode: "fork", session: COPY, copyOf: SESSION });
    for (const bad of ["8c132906", "Claude-Code:x", 7, null, { harness: "claude-code" }, ""]) {
      const [a] = parseAcks({ acks: [{ id, outcome: "delivered", at: now(), mode: "fork", copy_of: bad }] }, now)!;
      // The field goes; the ack stands.
      expect(a, JSON.stringify(bad)).toEqual({ id, outcome: "delivered", at: now(), mode: "fork" });
    }
    const [unknown] = parseAcks({ acks: [{ id, outcome: "delivered", at: now(), mode: "teleport" }] }, now)!;
    expect(unknown).toEqual({ id, outcome: "delivered", at: now() });
  });

  it("a hello's modes and each account's signed_in reach the machine, the API and a restart", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    const pk = await TestPasskey.create();
    const m = await enrolled(b, pk, "m_daemon0130000000001");
    const say = (accounts: unknown[]) =>
      call(b.url, "POST", `${CONTROL}/hello`, {
        bearer: m.token,
        body: {
          ...facts,
          name: "studio-mac",
          version: "0.13.6",
          modes: ["sdk", "waiter", "turn", "inbox", "resume", "fork"],
          accounts,
        },
      });
    const accounts = [
      { harness: "claude-code", id: "a1", email: "dev@example.com", signed_in: false },
      { harness: "claude-code", id: "a2", email: "work@example.com", signed_in: true },
      { harness: "codex", id: "c1", email: "codex@example.com" },
    ];
    const read = [
      { harness: "claude-code", id: "a1", email: "dev@example.com", signedIn: false },
      { harness: "claude-code", id: "a2", email: "work@example.com", signedIn: true },
      { harness: "codex", id: "c1", email: "codex@example.com" },
    ];
    try {
      expect((await say(accounts)).status).toBe(204);
      const c = b.control.machines().get("studio-mac")!;
      expect(c.modes).toEqual(["sdk", "waiter", "turn", "inbox", "resume", "fork"]);
      expect(c.accounts).toEqual(read);
      const listed = (await call(b.url, "GET", `${UI}/machines`)).body.machines as MachineControl[];
      expect(listed.find((x) => x.machineId === m.machine)).toMatchObject({ modes: c.modes, accounts: read });
      // Said again in every hello: signed in now, and a daemon that can no longer tell says nothing.
      expect(
        (
          await say([
            { ...accounts[0], signed_in: true },
            { harness: "claude-code", id: "a2", name: "Work" },
          ])
        ).status,
      ).toBe(204);
      expect(b.control.machines().get("studio-mac")!.accounts).toEqual([
        { harness: "claude-code", id: "a1", email: "dev@example.com", signedIn: true },
        { harness: "claude-code", id: "a2", name: "Work" },
      ]);
      expect((await say(accounts)).status).toBe(204);
    } finally {
      await b.close();
    }
    const b2 = await boot({ stateDir: b.stateDir });
    try {
      expect(b2.control.machines().get("studio-mac")).toMatchObject({
        modes: ["sdk", "waiter", "turn", "inbox", "resume", "fork"],
        accounts: read,
      });
    } finally {
      await b2.close();
    }
  });

  it("an ack's inbox mode and copy_of reach the activity, the API, the stream and a restart", async () => {
    const b = await boot();
    tmpDirs.push(b.stateDir);
    const pk = await TestPasskey.create();
    const day = await TestDayKey.create();
    const m = await enrolled(b, pk, "m_daemon0130000000002");
    const seen: ControlActivity[] = [];
    const off = b.control.subscribe((msg) => {
      if (msg.kind === "control") seen.push(msg.message);
    });
    const sendPrompt = async () => {
      const r = await call(b.url, "POST", `${UI}/send`, {
        body: { machineId: m.machine, ...(await signedPrompt(pk, day, m.machine, { session: SESSION })) },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.id as string;
    };
    const ack = (a: Record<string, unknown>) =>
      call(b.url, "POST", `${CONTROL}/ack`, {
        bearer: m.token,
        body: { acks: [{ at: new Date().toISOString(), ...a }] },
      });
    const why =
      "ran in a copy, because the session was open in Claude Code on this computer (a terminal window or the Claude app)";
    let inbox = "";
    let copied = "";
    let plain = "";
    try {
      // The session's own inbox took it: its own answer, no copy.
      inbox = await sendPrompt();
      expect((await ack({ id: inbox, outcome: "taken" })).status).toBe(202);
      expect((await ack({ id: inbox, outcome: "delivered", mode: "inbox", reply: "Yes, all three." })).status).toBe(
        202,
      );
      const a = b.control.activityById(inbox)!;
      expect(a).toMatchObject({ outcome: "delivered", mode: "inbox", reply: "Yes, all three." });
      expect(a).not.toHaveProperty("copyOf");
      // A copy answered: the ack names the copy in `session` and the session asked in `copy_of`.
      copied = await sendPrompt();
      expect(
        (await ack({ id: copied, outcome: "delivered", mode: "fork", session: COPY, copy_of: SESSION, detail: why }))
          .status,
      ).toBe(202);
      const want = {
        outcome: "delivered",
        mode: "fork",
        session: SESSION,
        ackSession: COPY,
        copyOf: SESSION,
        detail: why,
      };
      expect(b.control.activityById(copied)).toMatchObject(want);
      // A copy_of that names no session is dropped, and the ack is still applied.
      plain = await sendPrompt();
      expect(
        (await ack({ id: plain, outcome: "delivered", mode: "fork", session: COPY, copy_of: "the original" })).body,
      ).toEqual({
        applied: 1,
        unknown: 0,
      });
      expect(b.control.activityById(plain)).toMatchObject({ outcome: "delivered", ackSession: COPY });
      expect(b.control.activityById(plain)).not.toHaveProperty("copyOf");

      const listed = (await call(b.url, "GET", `${UI}/activity`)).body.activity as ControlActivity[];
      expect(listed.find((x) => x.id === copied)).toMatchObject(want);
      expect(listed.find((x) => x.id === inbox)).toMatchObject({ mode: "inbox" });
      expect(seen.filter((x) => x.id === copied).at(-1)).toMatchObject(want);
      expect(seen.filter((x) => x.id === inbox).at(-1)).toMatchObject({ outcome: "delivered", mode: "inbox" });
    } finally {
      off();
      await b.close();
    }
    const b2 = await boot({ stateDir: b.stateDir });
    try {
      expect(b2.control.activityById(copied)).toMatchObject({ mode: "fork", ackSession: COPY, copyOf: SESSION });
      expect(b2.control.activityById(inbox)).toMatchObject({ mode: "inbox" });
    } finally {
      await b2.close();
    }
  });
});

describe("a start's options, files and applied, through POST send", () => {
  let b: Booted;
  let pk: TestPasskey;
  let day: TestDayKey;
  beforeAll(async () => {
    b = await boot();
    tmpDirs.push(b.stateDir);
    pk = await TestPasskey.create();
    day = await TestDayKey.create();
  });
  afterAll(() => b.close());

  const SID = "claude-code:2f6c6f0e-6f0a-4b2e-9d0e-0d6f7a7b8c9d";
  const hello = (m: { token: string }, extra: Record<string, unknown>) =>
    call(b.url, "POST", `${CONTROL}/hello`, {
      bearer: m.token,
      body: { ...facts, name: "studio-mac", harnesses: ["claude-code", "codex"], ...extra },
    });
  const start = async (machine: string, fields: Record<string, unknown>) =>
    call(b.url, "POST", `${UI}/send`, {
      body: {
        machineId: machine,
        ...(await signedPrompt(pk, day, machine, {
          kind: "start",
          session: SID,
          text: "Fix the date picker",
          cwd: "/Users/demo/acme/web",
          ...fields,
        })),
      },
    });
  const upload = (bytes: Uint8Array | string, type: string, name: string) =>
    fetch(`${b.url}${UI}/files?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": type },
      body: bytes as BodyInit,
    });

  it("refuses a level the machine does not advertise, and a model where none is taken", async () => {
    const m = await enrolled(b, pk, "m_startopts00000000001");
    expect(
      (
        await hello(m, {
          mode: "safe",
          start: { "claude-code": { permissions: ["read", "safe"], permission: "safe" } },
        })
      ).status,
    ).toBe(204);
    const c = b.control.machines().get("studio-mac")!;
    expect(c.start).toEqual({ "claude-code": { permissions: ["read", "safe"], permission: "safe" } });

    const auto = await start(m.machine, { permission: "auto" });
    expect(auto.status).toBe(422);
    expect(auto.body.code).toBe("permission");
    expect(String(auto.body.reason)).toMatch(/safe mode/);
    const unknown = await start(m.machine, { permission: "full" });
    expect(unknown.body.code).toBe("bad_fields");
    const model = await start(m.machine, { model: "sonnet" });
    expect(model).toMatchObject({ status: 422, body: { code: "model" } });
    const dash = await start(m.machine, { model: "--dangerously-skip-permissions" });
    expect(dash.body.code).toBe("bad_fields");
    // A level on a harness with no entry, and options on a prompt.
    const codex = await start(m.machine, { session: "codex:019a0000-0000-7000-8000-000000000001", permission: "read" });
    expect(codex.body.code).toBe("permission");
    const onPrompt = await call(b.url, "POST", `${UI}/send`, {
      body: { machineId: m.machine, ...(await signedPrompt(pk, day, m.machine, { permission: "read" })) },
    });
    expect(onPrompt.body.code).toBe("bad_fields");
    expect(b.control.activity().filter((a) => a.machineId === m.machine)).toHaveLength(0);

    const ok = await start(m.machine, { permission: "read" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ kind: "start", cwd: "/Users/demo/acme/web", permission: "read" });
  });

  it("a hello without start takes the options away again (a downgraded daemon)", async () => {
    const m = await enrolled(b, pk, "m_startopts00000000002");
    await hello(m, {
      start: { "claude-code": { permissions: ["safe", "auto"], permission: "auto", any_model: true } },
    });
    expect((await start(m.machine, { model: "opus[1m]" })).status).toBe(201);
    await hello(m, {});
    expect(b.control.machines().get("studio-mac")!.start).toBeUndefined();
    expect((await start(m.machine, { model: "opus[1m]" })).body.code).toBe("model");
  });

  it("a closed model list refuses an id that is not on it", async () => {
    const m = await enrolled(b, pk, "m_startopts00000000003");
    await hello(m, {
      start: { codex: { permissions: ["read", "safe", "auto"], permission: "auto", models: ["gpt-6-astra"] } },
    });
    const sess = "codex:019a0000-0000-7000-8000-000000000002";
    expect((await start(m.machine, { session: sess, model: "gpt-6-astra" })).status).toBe(201);
    expect((await start(m.machine, { session: sess, model: "gpt-x" })).body.code).toBe("model");
  });

  it("files: uploaded here, named by hash, fetched with the machine's token only", async () => {
    const m = await enrolled(b, pk, "m_startfiles0000000001");
    const bytes = new TextEncoder().encode("# notes\nthe date picker is off by one\n");
    const up = await upload(bytes, "text/markdown", "notes.md");
    expect(up.status).toBe(201);
    const entry = (await up.json()) as { name: string; type: string; size: number; sha256: string };
    expect(entry).toEqual({ name: "notes.md", type: "text/markdown", size: bytes.length, sha256: fileHash(bytes) });
    expect(entry.sha256).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // A machine that did not say files: true is not sent any.
    await hello(m, {});
    expect((await start(m.machine, { files: [entry] })).body.code).toBe("bad_fields");
    await hello(m, { files: true });
    const missing = { ...entry, sha256: fileHash(new TextEncoder().encode("never uploaded")) };
    expect((await start(m.machine, { files: [missing] })).body.code).toBe("file");
    expect((await start(m.machine, { files: [{ ...entry, name: ".env" }] })).body.code).toBe("bad_fields");
    const sent = await start(m.machine, { files: [entry] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.files).toEqual([entry]);
    // Nothing about the file is in the text the agent reads.
    expect(sent.body.text).toBe("Fix the date picker");

    const get = (sha: string, bearer?: string) =>
      fetch(`${b.url}${CONTROL}/files/${sha}`, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {});
    const got = await get(entry.sha256, m.token);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("text/markdown");
    expect(got.headers.get("content-length")).toBe(String(bytes.length));
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
    expect((await get(entry.sha256)).status).toBe(401);
    expect((await get(entry.sha256, SINK)).status).toBe(401);
    expect((await get(missing.sha256, m.token)).status).toBe(404);
    expect((await get("not-a-hash", m.token)).status).toBe(404);
  });

  it("files: one that can't be read once its answer has begun ends that answer, and the receiver stays up", async () => {
    const m = await enrolled(b, pk, "m_startfiles0000000003");
    const bytes = new TextEncoder().encode("notes that go missing\n");
    const up = await upload(bytes, "text/plain", "notes.txt");
    expect(up.status).toBe(201);
    const sha = fileHash(bytes);
    // What can't be read as a file in its place (as a file removed between the check and the open is).
    const bytesAt = path.join(b.stateDir, "control", "files", sha);
    rmSync(bytesAt);
    mkdirSync(bytesAt);
    const read = await fetch(`${b.url}${CONTROL}/files/${sha}`, {
      headers: { authorization: `Bearer ${m.token}` },
    }).then(
      (r) => r.arrayBuffer().then(() => "whole"),
      () => "ended",
    );
    expect(read).toBe("ended");
    rmSync(bytesAt, { recursive: true });
    expect((await upload(bytes, "text/plain", "notes.txt")).status).toBe(201);
  });

  it("files: an upload is taken from the board's own page, and one from another origin is not held", async () => {
    const m = await enrolled(b, pk, "m_startfiles0000000002");
    const bytes = new TextEncoder().encode("notes from elsewhere\n");
    const sha = fileHash(bytes);
    const held = () => fetch(`${b.url}${CONTROL}/files/${sha}`, { headers: { authorization: `Bearer ${m.token}` } });
    const send = (headers: Record<string, string>) =>
      fetch(`${b.url}${UI}/files?name=notes.txt`, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8", ...headers },
        body: bytes,
      });
    const others: Record<string, string>[] = [
      { origin: "https://other.example", "sec-fetch-site": "cross-site" },
      { origin: "https://other.example" },
      { origin: "null" },
    ];
    for (const headers of others) {
      const r = await send(headers);
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ reason: "cross_site" });
      expect((await held()).status).toBe(404);
    }
    expect((await send({ origin: b.url, "sec-fetch-site": "same-origin" })).status).toBe(201);
    expect((await held()).status).toBe(200);
  });

  it("an upload over 25 MiB, without a type, empty, or with a bad name is refused", async () => {
    // The router answers 413 and drops the connection mid-body, so the client may only see the drop.
    const big = await upload(new Uint8Array(26_214_401), "application/octet-stream", "big.bin").then(
      (r) => r.status,
      () => 413,
    );
    expect(big).toBe(413);
    expect((await upload("x", "nonsense", "a.txt")).status).toBe(415);
    expect((await upload("", "text/plain", "a.txt")).status).toBe(400);
    expect((await upload("x", "text/plain", "../a.txt")).status).toBe(400);
    expect((await upload("x", "text/plain", "")).status).toBe(400);
  });

  it("keeps applied from taken and delivered on the activity", async () => {
    const m = await enrolled(b, pk, "m_startapplied00000001");
    await hello(m, {
      start: { "claude-code": { permissions: ["safe", "edits", "auto"], permission: "auto", any_model: true } },
    });
    const sent = await start(m.machine, { permission: "edits", model: "sonnet" });
    expect(sent.status).toBe(201);
    const id = sent.body.id as string;
    const ack = (a: Record<string, unknown>) =>
      call(b.url, "POST", `${CONTROL}/ack`, {
        bearer: m.token,
        body: { acks: [{ id, at: new Date().toISOString(), ...a }] },
      });
    await ack({ outcome: "taken", applied: { permission: "edits", model: "sonnet" } });
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({
      outcome: "taken",
      permission: "edits",
      model: "sonnet",
      applied: { permission: "edits", model: "sonnet" },
    });
    await ack({ outcome: "delivered", session: SID, applied: { permission: "edits", model: "sonnet" } });
    expect(b.control.activity().find((a) => a.id === id)).toMatchObject({
      outcome: "delivered",
      applied: { permission: "edits", model: "sonnet" },
    });
  });

  it("on an inherit machine: no level means its own default; read and safe only; inherit is never sent", async () => {
    const m = await enrolled(b, pk, "m_startinherit00000001");
    await hello(m, {
      mode: "inherit",
      start: { "claude-code": { permissions: ["read", "safe"], permission: "inherit", any_model: true } },
    });
    const c = b.control.machines().get("studio-mac")!;
    expect(c.mode).toBe("inherit");
    expect(c.start?.["claude-code"]).toEqual({ permissions: ["read", "safe"], permission: "inherit", anyModel: true });
    const wide = await start(m.machine, { permission: "auto" });
    expect(wide).toMatchObject({ status: 422, body: { code: "permission" } });
    expect(String(wide.body.reason)).toMatch(/read only or safe/);
    expect((await start(m.machine, { permission: "inherit" })).body.code).toBe("bad_fields");
    expect((await start(m.machine, { permission: "safe" })).status).toBe(201);
    const plain = await start(m.machine, {});
    expect(plain.status).toBe(201);
    expect(plain.body).not.toHaveProperty("permission");
    const ack = await call(b.url, "POST", `${CONTROL}/ack`, {
      bearer: m.token,
      body: {
        acks: [
          { id: plain.body.id, at: new Date().toISOString(), outcome: "taken", applied: { permission: "inherit" } },
        ],
      },
    });
    expect(ack.status).toBe(202);
    expect(b.control.activity().find((a) => a.id === plain.body.id)?.applied).toEqual({ permission: "inherit" });
  });

  it("files on a prompt go only to a machine that says prompt_files", async () => {
    const m = await enrolled(b, pk, "m_promptfiles000000001");
    const up = await upload("notes", "text/plain", "notes.txt");
    const entry = await up.json();
    const prompt = async () =>
      call(b.url, "POST", `${UI}/send`, {
        body: { machineId: m.machine, ...(await signedPrompt(pk, day, m.machine, { files: [entry] })) },
      });
    await hello(m, { files: true });
    expect((await prompt()).body.code).toBe("bad_fields");
    await hello(m, { files: true, prompt_files: true });
    const ok = await prompt();
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  /** The first bytes of a PNG, which is all the receiver reads of one: the signature and
   *  the IHDR's width and height. */
  const pngHead = (w: number, h: number): Uint8Array => {
    const head = Buffer.alloc(33);
    head.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    head.writeUInt32BE(13, 8);
    head.write("IHDR", 12, "latin1");
    head.writeUInt32BE(w, 16);
    head.writeUInt32BE(h, 20);
    return new Uint8Array(head);
  };

  it("a picture is held to its own bytes: the answer says its pixels, and a file that is not the picture its type says is refused", async () => {
    const up = await upload(pngHead(640, 400), "image/png", "kiwi.png");
    expect(up.status).toBe(201);
    const entry = (await up.json()) as Record<string, unknown>;
    expect(entry).toEqual({
      name: "kiwi.png",
      type: "image/png",
      size: 33,
      sha256: fileHash(pngHead(640, 400)),
      width: 640,
      height: 400,
    });
    // `machine` (the machine it is for) is taken, and changes nothing here.
    const forOne = await fetch(`${b.url}${UI}/files?name=kiwi.png&machine=m_promptfiles000000002`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: pngHead(640, 400) as BodyInit,
    });
    expect(forOne.status).toBe(201);
    expect(await forOne.json()).toEqual(entry);

    // Words sent as a PNG, and a PNG sent as a JPEG: neither is the picture its type says.
    for (const [bytes, type] of [
      ["just words, not a picture", "image/png"],
      [pngHead(640, 400), "image/jpeg"],
      ["<svg xmlns='http://www.w3.org/2000/svg'/>", "image/webp"],
      ["GIF8 almost", "image/gif"],
    ] as const) {
      const lying = await upload(bytes, type, "kiwi.png");
      expect(lying.status, type).toBe(415);
      expect(await lying.json()).toEqual({
        reason: "not_an_image",
        error: "This file isn't the picture its type says.",
      });
    }
    // Nothing of a refused upload is held.
    const m = await enrolled(b, pk, "m_promptfiles000000002");
    const held = await fetch(
      `${b.url}${CONTROL}/files/${fileHash(new TextEncoder().encode("just words, not a picture"))}`,
      {
        headers: { authorization: `Bearer ${m.token}` },
      },
    );
    expect(held.status).toBe(404);
    // Any other kind of file is taken as before, with no pixels in its answer.
    const notes = await upload("# notes", "text/markdown", "notes.md");
    expect(notes.status).toBe(201);
    expect(Object.keys((await notes.json()) as object).sort()).toEqual(["name", "sha256", "size", "type"]);
  });

  it("a prompt's pictures: only their four fields are signed, the row names them, and their bytes are kept as long as the row", async () => {
    const m = await enrolled(b, pk, "m_promptfiles000000003");
    await hello(m, { files: true, prompt_files: true });
    const up = (await (await upload(pngHead(800, 600), "image/png", "birch.png")).json()) as Record<string, unknown>;
    const send = async (files: unknown[], expires_in_s?: number) =>
      call(b.url, "POST", `${UI}/send`, {
        body: {
          machineId: m.machine,
          ...(await signedPrompt(pk, day, m.machine, { text: "Look at the attached picture.", files })),
          ...(expires_in_s ? { expires_in_s } : {}),
        },
      });
    // The upload's answer as it is, pixels and all, is not a file a command may name.
    expect((await send([up])).body.code).toBe("bad_fields");
    const entry = { name: up.name, type: up.type, size: up.size, sha256: up.sha256 };
    const before = Date.parse(
      JSON.parse(readFileSync(path.join(b.stateDir, "control", "files", `${up.sha256}.json`), "utf8")).expiresAt,
    );
    const ok = await send([entry], 24 * 3600);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ kind: "prompt", text: "Look at the attached picture.", files: [entry] });
    expect(b.control.activity().find((a) => a.id === ok.body.id)?.files).toEqual([entry]);
    // Uploaded a moment before the send, it would have gone a moment before the row does.
    const after = Date.parse(
      JSON.parse(readFileSync(path.join(b.stateDir, "control", "files", `${up.sha256}.json`), "utf8")).expiresAt,
    );
    expect(after).toBe(Date.parse(ok.body.expiresAt as string));
    expect(after).toBeGreaterThanOrEqual(before);
    // The machine fetches it with its own token, as a start's file.
    const got = await fetch(`${b.url}${CONTROL}/files/${up.sha256}`, {
      headers: { authorization: `Bearer ${m.token}` },
    });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(pngHead(800, 600));
  });

  it("a prompt's pictures are kept 30 days for the page to draw, its other files only as long as the row; the row says the command's nonce", async () => {
    const m = await enrolled(b, pk, "m_promptfiles000000004");
    await hello(m, { files: true, prompt_files: true });
    const four = (u: Record<string, unknown>) => ({ name: u.name, type: u.type, size: u.size, sha256: u.sha256 });
    const pic = four(
      (await (await upload(pngHead(320, 200), "image/png", "kiwi.png")).json()) as Record<string, unknown>,
    );
    const doc = four(
      (await (await upload("# what to check", "text/markdown", "notes.md")).json()) as Record<string, unknown>,
    );
    const signed = await signedPrompt(pk, day, m.machine, { text: "Look at these.", files: [pic, doc] });
    const ok = await call(b.url, "POST", `${UI}/send`, { body: { machineId: m.machine, ...signed } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const nonce = (JSON.parse(signed.cmd) as { nonce: string }).nonce;
    expect(ok.body.nonce).toBe(nonce);
    expect(b.control.activity().find((a) => a.id === ok.body.id)?.nonce).toBe(nonce);
    const meta = (sha: unknown) =>
      JSON.parse(readFileSync(path.join(b.stateDir, "control", "files", `${sha}.json`), "utf8")) as {
        expiresAt: string;
        displayUntil?: string;
      };
    const shown = Date.parse(meta(pic.sha256).displayUntil ?? "");
    expect(shown).toBeGreaterThan(Date.now() + 29 * 24 * 3600_000);
    expect(shown).toBeLessThanOrEqual(Date.now() + 30 * 24 * 3600_000);
    expect(meta(doc.sha256).displayUntil).toBeUndefined();
    // The page draws the picture; the notes are no picture to draw.
    const got = await fetch(`${b.url}${UI}/files/${pic.sha256}`);
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(pngHead(320, 200));
    const notes = await fetch(`${b.url}${UI}/files/${doc.sha256}`);
    expect(notes.status).toBe(404);
    expect(await notes.json()).toEqual({ reason: "not_a_picture" });
    // A row with no files says no nonce.
    const plain = await call(b.url, "POST", `${UI}/send`, {
      body: { machineId: m.machine, ...(await signedPrompt(pk, day, m.machine, { text: "and words alone" })) },
    });
    expect(plain.status).toBe(201);
    expect(plain.body.nonce).toBeUndefined();
  });

  it("the well-known says control.files and control.inherit", () => {
    expect(b.control.wellKnown().files).toBe(true);
    expect(b.control.wellKnown().inherit).toBe(true);
  });
});

// --- every control vector (CONTROL.md §11) ------------------------------------------
// "The reference verifier and every receiver that pre-checks MUST agree with all of them."
// Twice over: the verdict the verifier this receiver runs reaches on each vector, as it is
// written; and what the receiver then does with the command through POST send. The vectors
// are the pinned sessionpipe's, in this repo (test/conformance.ts): never skipped.

const { dir: vectorsDir, files: vectorFiles } = fixtures("control-vectors");

interface Vector {
  name: string;
  input: {
    signed?: SignedCommand;
    proof?: Assertion;
    key?: TrustedKey;
    code?: string;
    machine: string;
    rp_id: string;
    trusted?: TrustedKey[];
    now?: number;
    max_age_ms?: number;
    seen_nonces?: string[];
  };
  expect: { ok: boolean; code?: string; via?: "grant" | "confirm"; kind?: string };
}
const readVector = (f: string): Vector => JSON.parse(readFileSync(path.join(vectorsDir, f), "utf8")) as Vector;

/** The pool the vector machine's hello lists: the two accounts the pool vectors name
 *  (139 to 144), which are the whole order vector 142 signs. */
const VECTOR_POOL = {
  on: true,
  harness: "claude-code",
  accounts: [
    { id: "b3f0c1d2-4e5f-4a6b-8c7d-9e0f1a2b3c4d", enabled: true, status: "ready", current: true },
    { id: "7a1e2f3b-9c4d-4e5f-a6b7-c8d9e0f1a2b3", enabled: true, status: "ready" },
  ],
};
/** The bytes behind the two hashes the file vectors sign (66 to 68, 93, 109): sessionpipe's
 *  generator hashes these words. Uploaded, so the receiver holds what the commands name. */
const VECTOR_FILE_BYTES = ["png bytes", "pdf bytes"];

describe("control vectors: the verdict of the verifier this receiver runs", () => {
  for (const f of vectorFiles) {
    const v = readVector(f);
    it(f, async () => {
      // An enrollment proof (§2): what the approval route asks before it trusts a key.
      if (v.input.proof) {
        const r = await verifyEnrollment({
          machine: v.input.machine,
          code: v.input.code!,
          key: v.input.key!,
          proof: v.input.proof,
          rpId: v.input.rp_id,
        });
        expect(r.ok, JSON.stringify(r)).toBe(v.expect.ok);
        return;
      }
      // A signed command (§5), with the vector's own clock, window and nonce store.
      const seen = new Set(v.input.seen_nonces ?? []);
      const r = await verifyCommand(v.input.signed, {
        machine: v.input.machine,
        rpId: v.input.rp_id,
        trusted: v.input.trusted ?? [],
        now: v.input.now ?? Date.now(),
        ...(v.input.max_age_ms ? { maxAgeMs: v.input.max_age_ms } : {}),
        seenNonce: (n) => {
          if (seen.has(n)) return true;
          seen.add(n);
          return false;
        },
      });
      if (v.expect.ok) {
        expect(r, JSON.stringify(r)).toMatchObject({ ok: true, via: v.expect.via });
        if (r.ok) expect(r.cmd.kind).toBe(v.expect.kind);
      } else {
        expect(r.ok, JSON.stringify(r)).toBe(false);
        if (!r.ok) expect(r.code).toBe(v.expect.code);
      }
    });
  }
});

describe("control vectors: carried or refused through POST send", () => {
  for (const f of vectorFiles) {
    const v = readVector(f);
    if (!v.input.signed) continue; // an enrollment proof names a pairing code only its machine made
    it(f, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(v.input.now ?? Date.now());
      const b = await boot({ rpId: v.input.rp_id });
      tmpDirs.push(b.stateDir);
      try {
        const s = v.input.signed!;
        let cmd: Record<string, unknown> = {};
        try {
          const c = JSON.parse(s.cmd) as unknown;
          if (c && typeof c === "object" && !Array.isArray(c)) cmd = c as Record<string, unknown>;
        } catch {}
        // A receiver's early word differs from the machine's gate in two places (CONTROL.md
        // §5): it allows ten minutes, not a day, and it keeps no nonce store.
        let expectOk = v.expect.ok;
        let code = v.expect.code;
        if (expectOk && typeof cmd.iat === "number" && Date.now() - cmd.iat > RECEIVER_MAX_AGE_MS) {
          expectOk = false;
          code = "too_old";
        }
        if (!expectOk && code === "replay") expectOk = true;
        // And it asks for what the machine will ask for (§6 `pool`): on, off, remove, order,
        // disable and login.complete take a fresh confirm, so one that verifies on a day
        // grant is refused `confirm_required` here as it is there, and carried once a key
        // the machine trusts has confirmed the very bytes the vector signed. The five the
        // vectors sign with a grant (137, 138, 140, 141, 142) are named here, in the test's
        // own words and not by the constant the receiver reads: an action dropped from that
        // constant would be carried on a grant, and has to fail here. (login.complete, the
        // sixth, is signed with a confirm in its vector, 146.)
        const fresh =
          expectOk &&
          cmd.kind === "pool" &&
          ["on", "off", "disable", "remove", "order"].includes(String(cmd.pool_action)) &&
          !s.confirm
            ? await TestPasskey.create({ rpId: v.input.rp_id })
            : null;

        const trusted = [...(v.input.trusted ?? []), ...(fresh ? [fresh.key] : [])];
        const r0 = await call(b.url, "POST", `${CONTROL}/_test/enroll`, {
          body: { machine: v.input.machine, key: trusted[0] },
        });
        expect(r0.status).toBe(201);
        // Each enrollment mints the machine's token again: keep the last one.
        for (const k of trusted.slice(1))
          r0.body.token = (
            await call(b.url, "POST", `${CONTROL}/_test/enroll`, { body: { machine: v.input.machine, key: k } })
          ).body.token;
        // A machine that takes everything a hello can advertise (CONTROL.md §2): files on a
        // start and a prompt, every level and any model, a handoff's `reply_to`, and a pool,
        // so the receiver's second look lets through what the verifier lets through.
        const said = await call(b.url, "POST", `${CONTROL}/hello`, {
          bearer: r0.body.token as string,
          body: {
            ...facts,
            name: "conformance",
            harnesses: ["claude-code", "codex"],
            mode: "auto",
            files: true,
            prompt_files: true,
            start: {
              "claude-code": { permissions: ["read", "safe", "edits", "auto"], permission: "auto", any_model: true },
              codex: { permissions: ["read", "safe", "edits", "auto"], permission: "auto", any_model: true },
            },
            ask: true,
            handoff: true,
            pool: VECTOR_POOL,
          },
        });
        expect(said.status).toBe(204);
        // And a receiver that holds the files the commands name (HTTP.md §3).
        for (const bytes of VECTOR_FILE_BYTES) {
          const up = await fetch(`${b.url}${UI}/files?name=vector.bin`, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: bytes,
          });
          expect(up.status).toBe(201);
        }

        const send = (signed: SignedCommand) =>
          call(b.url, "POST", `${UI}/send`, {
            body: {
              machineId: v.input.machine,
              cmd: signed.cmd,
              csig: signed.csig ?? undefined,
              grant: signed.grant ?? undefined,
              confirm: signed.confirm ?? undefined,
            },
          });
        let r = await send(s);
        if (fresh) {
          expect(r.status, JSON.stringify(r.body)).toBe(422);
          expect(r.body.code).toBe("confirm_required");
          expect(b.control.activity()).toHaveLength(0);
          r = await send({ cmd: s.cmd, confirm: await fresh.assert(await sha256(s.cmd)) });
        }
        if (expectOk) {
          expect(r.status, JSON.stringify(r.body)).toBe(201);
          expect(r.body.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
          expect(r.body.machineId).toBe(v.input.machine);
          const got = await call(b.url, "GET", `${CONTROL}?machine=${v.input.machine}&wait=0`, {
            bearer: r0.body.token as string,
          });
          expect(got.status).toBe(200);
          expect(got.body.messages).toHaveLength(1);
          expect(got.body.messages![0]!.cmd).toBe(s.cmd);
        } else {
          expect(r.status, JSON.stringify(r.body)).toBe(422);
          expect(r.body.code).toBe(code);
          expect(b.control.activity()).toHaveLength(0);
        }
      } finally {
        await b.close();
      }
    });
  }
});

it("sha256 is the WebCrypto one the verifier uses", async () => {
  expect((await sha256("x")).length).toBe(32);
});

describe("the pairing link the terminal prints (pairUrlFor)", () => {
  it("names a passkey origin, keeping the daemon's own when that is one", () => {
    const origins = ["https://misha-laptop.local:7373", "http://localhost:7373"];
    expect(pairUrlFor("http://100.68.187.81:7373", origins, "abc")).toBe(
      "https://misha-laptop.local:7373/pair?code=abc",
    );
    expect(pairUrlFor("http://localhost:7373", origins, "abc")).toBe("http://localhost:7373/pair?code=abc");
    expect(pairUrlFor("https://misha-laptop.local:7373/", origins, "a b")).toBe(
      "https://misha-laptop.local:7373/pair?code=a%20b",
    );
  });
  it("falls back to the daemon's address when no passkey origin is known", () => {
    expect(pairUrlFor("http://100.68.187.81:7373", [], "abc")).toBe("http://100.68.187.81:7373/pair?code=abc");
  });
  it("names the code and nothing else", () => {
    expect(pairUrlFor("http://localhost:7373", ["http://localhost:7373"], "abc")).toBe(
      "http://localhost:7373/pair?code=abc",
    );
  });
});
