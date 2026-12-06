// SPDX-License-Identifier: Apache-2.0
// Owned by: control. The receiver side of spec/CONTROL.md and HTTP.md §3: pairing, the
// per-machine long-poll, acks, off, the queue with redelivery and the `taken` pause,
// the UI's routes under /api/ui/control/*, and the loopback test door the conformance
// runner needs. `createControl(deps)` is the contract app.ts and the UI code against.
//
//   state.ts     machines, pairings, queues; persisted under <stateDir>/control/
//   routes.ts    the machine wire (pair, hello, poll, ack, off)
//   ui.ts        /api/ui/control/* (README.md documents each route)
//   testdoor.ts  {control}/_test/* when deps.testDoor, loopback only
//   parse.ts     body parsers; testkeys.ts  a test-only authenticator
import path from "node:path";
import {
  type ControlActivity,
  type KeyType,
  type MachineControl,
  type OfferNoticeDelivery,
  type OfferNoticeInput,
  type ReceiverNoticeEntry,
  ROUTES,
  type StreamMessage,
} from "../../shared/api.js";
import type { Ctx, Router } from "../http/router.js";
import { coreTakesDevice, receiverKeyTypes } from "./devicekeys.js";
import type { Hello } from "./parse.js";
import { registerMachineRoutes } from "./routes.js";
import {
  ControlState,
  type DemoStart,
  type DeviceRequestRow,
  isPaired,
  machineFrame,
  type RemoteMachine,
  toActivity,
  WAIT_MAX_S,
} from "./state.js";
import { registerTestDoor } from "./testdoor.js";
import { coreTakesTilde } from "./tilde.js";
import type { UiRouteDeps } from "./ui.js";
import { queueSend, registerUiRoutes, type VerifiedSend, verifySend } from "./ui.js";

export interface ControlDeps {
  stateDir: string;
  /** The current sink token: pairing with a sink token presents it (CONTROL.md §2 step 1). */
  sinkToken: () => string;
  /** WebAuthn rp id passkeys are made for; "localhost" by default. A getter when it can
   *  change while running (the setup page turning TLS mode on switches it to `<name>.local`). */
  rpId: string | (() => string);
  /** Loopback-only test door for the conformance runner (`enqueue`, `approve`); off by default. */
  testDoor: boolean;
  /** Whether a request may use the UI API (loopback or UI-key cookie); supplied by server-core. */
  uiAuth: (ctx: Ctx) => boolean;
  /** Harness:session keys the store knows, for validating a command's session (optional help). */
  sessionExists?: (key: string) => boolean;
  /** Take device keys (devicekeys.ts); by default only when this sessionpipe-core verifies them. */
  deviceKeys?: boolean;
  /** Queue starts with a `~/…` folder (tilde.ts); by default only when this core takes one. */
  tilde?: boolean;
  /** The browser origins passkeys work on (routes.ts pairUrlFor): the pairing link names one. */
  origins?: () => string[];
  /** A send for a machine paired on spacesheep (ui.ts forwardSend, docs/rfcs/08). */
  remoteSend?: UiRouteDeps["remoteSend"];
  /** An upload for a machine paired on spacesheep (ui.ts, remote.ts forwardRemoteUpload). */
  remoteUpload?: UiRouteDeps["remoteUpload"];
}

export interface Control {
  /** Machine routes (pair, hello, poll, ack, off) under ROUTES.control, and the UI's
   *  /api/ui/control/* routes. */
  register(router: Router): void;
  /** Paired machines, keyed by the daemon's `name` (the same name events carry in session.machine). */
  machines(): Map<string, MachineControl>;
  remote: {
    upsert: (list: RemoteMachine[], remote: { via: "spacesheep"; origin: string; rpId: string }) => void;
    drop: (via: "spacesheep") => void;
    /** The account read through from now, or null: other accounts' sends settle as untracked. */
    account: (account: { origin: string; email: string } | null) => void;
    /** The unsettled job ids of the connected account, lowest first. */
    pending: () => number[];
    /** How soon the jobs are worth reading again (state.remoteJobsCadence). */
    cadence: () => "fast" | "slow" | "none";
    /** The relay brought events for these sessions (`harness:id`). */
    eventsSeen: (keys: Iterable<string>) => void;
    /** spacesheep refused the key (true), or not any more. */
    revoked: (on: boolean) => void;
    /** Who reads the jobs at once when one is worth reading now. */
    onKick: (f: () => void) => void;
    applyJobs: (
      jobs: Array<{
        id: number;
        status: string;
        note: string | null;
        code?: string | null;
        done_at: number | null;
        created_at: number;
      }>,
      through?: number,
      serverNow?: number,
    ) => number;
  };
  activity(limit?: number): ControlActivity[];
  /** One command by its id, from whichever queue holds it (a workflow step's ack, found
   *  without a walk through the newest N). */
  activityById(id: string): ControlActivity | undefined;
  subscribe(l: (m: StreamMessage) => void): () => void;
  /** A command a page signed, read and verified as /send does (ui.ts verifySend; throws
   *  HttpError), and queued (queueSend, synchronous): split so a caller with a guard of
   *  its own (a workflow step's claim) checks it between the two. */
  verifySend(body: unknown): Promise<VerifiedSend>;
  queueSend(v: VerifiedSend): ControlActivity;
  /** Pairings still waiting for a person, newest first (the setup page shows this machine's inline). */
  pendingPairings(): { code: string; check: string; expiresAt: string; machine: string; machineId: string }[];
  /** Device requests a trusted device could still approve, newest first (the phone page). */
  pendingDevices(): { id: string; name: string; digits: string; since: string }[];
  /** One device request as the phone reads it back; undefined when rejected or never made.
   *  `machine` is the name of the machine the `key.add` went to, once it did. */
  deviceRequest(id: string): { status: DeviceRequestRow["status"]; digits: string; machine?: string } | undefined;
  /** Stage a file in the receiver's FileStore so a signed command can reference it by sha256. */
  putFile(bytes: Buffer, type: string): { sha256: string; size: number };
  /** Offer an unsigned trigger notice to paired machines listening on its topic (RFC 0004 §3). */
  offerNotice(input: OfferNoticeInput): OfferNoticeDelivery[];
  /** Recent notices offered through this receiver and their latest outcomes. */
  recentNotices(limit?: number): ReceiverNoticeEntry[];
  /** The kinds of key this receiver takes: passkeys, and device keys once its core verifies them. */
  keyTypes: KeyType[];
  /** Demo mode's machines (server/demo/machine.ts), in the rows a paired daemon fills. */
  demo: {
    machine(id: string, hello: Hello): void;
    /** Its hello again (state.ts demoHello). */
    hello(id: string, hello: Hello): void;
    poll(id: string): void;
    start(id: string, run: DemoStart): void;
    /** How many there were. */
    remove(): number;
  };
  /** The `control` member of the well-known file (HTTP.md §1). */
  wellKnown(): {
    wait_max_s: number;
    open_pairing?: boolean;
    /** MCP servers a session answering our message may use unasked (CONTROL.md §6); none here. */
    session_tools?: string[];
    /** `key_types` (HTTP.md §1): sent once this receiver takes device keys too. */
    signing: { rp_id: string; algs: number[]; key_types?: KeyType[] };
    /** HTTP.md §1: it takes `files` on a `start` and serves {control}/files/{sha256}. */
    files?: boolean;
  } & InheritSignal;
  close(): void;
}

/** HTTP.md §1 `control.inherit` (sessionpipe 0.10): this receiver shows a machine whose mode
 *  is `inherit` as that, on its pairing page and wherever it shows the mode, never as safe
 *  or auto, and accepts the mode in a pairing and a hello. A daemon pairs in, or switches
 *  to, inherit mode only with receivers that say so (CONTROL.md §2). */
export const INHERIT_SIGNAL = { inherit: true } as const;
export type InheritSignal = typeof INHERIT_SIGNAL;

export function createControl(deps: ControlDeps): Control {
  const state = new ControlState(path.join(deps.stateDir, "control"));
  state.takesTilde = deps.tilde ?? coreTakesTilde();
  const rpId = (): string => (typeof deps.rpId === "function" ? deps.rpId() : deps.rpId);
  const listeners = new Set<(m: StreamMessage) => void>();
  let machinesTimer: NodeJS.Timeout | null = null;
  state.onMachines = () => {
    if (machinesTimer) return;
    machinesTimer = setTimeout(() => {
      machinesTimer = null;
      for (const m of state.allMachines()) {
        if (!isPaired(m)) continue;
        const machine = machineFrame(m.name, state.machineControl(m));
        for (const l of listeners)
          try {
            l({ kind: "machine", machine });
          } catch {}
      }
    }, 300);
    machinesTimer.unref();
  };
  state.onMessage = (row) => {
    const message = toActivity(row);
    for (const l of listeners)
      try {
        l({ kind: "control", message });
      } catch {}
  };
  const keyTypes = receiverKeyTypes(deps.deviceKeys ?? coreTakesDevice());
  const device = keyTypes.includes("device");
  return {
    keyTypes,
    register(router) {
      registerMachineRoutes(router, {
        state,
        sinkToken: deps.sinkToken,
        base: ROUTES.control,
        ...(deps.origins ? { origins: deps.origins } : {}),
      });
      registerUiRoutes(router, {
        state,
        rpId,
        uiAuth: deps.uiAuth,
        base: ROUTES.ui.control,
        device,
        ...(deps.remoteSend ? { remoteSend: deps.remoteSend } : {}),
        ...(deps.remoteUpload ? { remoteUpload: deps.remoteUpload } : {}),
      });
      if (deps.testDoor) registerTestDoor(router, { state, rpId, base: ROUTES.control, device });
    },
    /** The relay's machines (docs/rfcs/08): rows in memory, their sends settled by job status. */
    remote: {
      upsert: (list, remote) => state.upsertRemoteMachines(list, remote),
      drop: (via) => state.dropRemoteMachines(via),
      account: (account) => state.setRemoteAccount(account),
      pending: () => state.pendingRemoteJobs(),
      cadence: () => state.remoteJobsCadence(),
      eventsSeen: (keys) => state.remoteEventsSeen(keys),
      revoked: (on) => state.setRemoteRevoked(on),
      onKick: (f) => {
        state.onRemoteKick = f;
      },
      applyJobs: (jobs, through, serverNow) => state.applyRemoteJobs(jobs, through, serverNow),
    },
    machines() {
      const out = new Map<string, MachineControl>();
      for (const m of state.allMachines()) if (isPaired(m)) out.set(m.name, state.machineControl(m));
      return out;
    },
    activity: (limit) => state.activity(limit),
    activityById: (id) => state.activityById(id),
    verifySend: (body) => verifySend({ state, rpId }, body),
    queueSend: (v) => queueSend(state, v),
    pendingPairings: () =>
      state.pendingPairings().map(({ machine, pairing }) => ({
        code: pairing.code,
        check: pairing.check,
        expiresAt: pairing.expiresAt,
        machine: machine.name,
        machineId: machine.id,
      })),
    pendingDevices: () =>
      state
        .pendingDeviceRequests()
        .map((d) => ({ id: d.requestId, name: d.name, digits: d.check, since: d.createdAt })),
    deviceRequest: (id) => {
      const d = state.deviceRequest(id);
      if (!d) return undefined;
      const machine = d.machineId ? state.machine(d.machineId)?.name : undefined;
      return { status: d.status, digits: d.check, ...(machine ? { machine } : {}) };
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    putFile: (bytes, type) => state.files.put(bytes, type),
    offerNotice: (input) => state.offerNotice(input),
    recentNotices: (limit) => state.recentNotices(limit),
    demo: {
      machine: (id, hello) => state.demoMachine(id, hello),
      hello: (id, hello) => state.demoHello(id, hello),
      poll: (id) => state.demoPoll(id),
      start: (id, run) => state.demoStart(id, run),
      remove: () => state.removeDemoMachines(),
    },
    wellKnown: () => ({
      wait_max_s: WAIT_MAX_S,
      open_pairing: true,
      session_tools: [],
      signing: { rp_id: rpId(), algs: [-7, -257], ...(device ? { key_types: keyTypes } : {}) },
      files: true,
      notices: true,
      ...INHERIT_SIGNAL,
    }),
    close: () => {
      if (machinesTimer) clearTimeout(machinesTimer);
      state.close();
    },
  };
}
