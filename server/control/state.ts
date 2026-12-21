// SPDX-License-Identifier: Apache-2.0
// What the receiver side of CONTROL.md holds: the machines that paired (with a hashed
// bearer token each and the passkeys approved for them), the pairings in flight, and
// one queue of carried commands per machine. Persisted as small JSON files under
// <stateDir>/control/ so a restart loses nothing a machine is still polling for:
//
//   control/machines.json          machines, their keys, token hashes, pairings
//   control/queue/<machine id>.json  that machine's messages, queued and settled
//
// Device requests (a phone's own passkey waiting for a trusted device's `key.add`) live in
// memory only: ten minutes, then gone.
//
// A receiver carries commands and never signs them (§1): nothing here can mint a
// signature, only verify one. Tokens are stored hashed; a leaked state file hands
// nobody a machine's queue.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ulid } from "sessionpipe-core";
import type { ControlCommand, SignedCommand } from "sessionpipe-core/control";
import type {
  Applied,
  ControlActivity,
  ControlOutcome,
  MachineControl,
  OfferNoticeDelivery,
  OfferNoticeInput,
  ReceiverNoticeEntry,
  TrustedKey,
} from "../../shared/api.js";
import { ConfigError, readText } from "../config.js";
import { DISPLAY_KEEP_MS, FileStore, PICTURE_TYPES } from "./files.js";
import { type AckIn, type Hello, isFinal, MACHINE_RE, type NoticeAckIn } from "./parse.js";
import { type RemoteJobWord, RemoteSlice } from "./remote.js";
import {
  activity,
  activityById,
  applyFacts,
  DEMO_MACHINE,
  EXPIRES_DEFAULT_MS,
  isRemoteRow,
  type KeyRow,
  keptQueue,
  keyOf,
  type MachineRow,
  type MessageRow,
  machineControl,
  messageRow,
  nowIso,
  ONLINE_WINDOW_MS,
  type PairingRow,
  type Proof,
  type RemoteMachine,
} from "./rows.js";
import { machineTakesTilde } from "./tilde.js";

// The rows, their constants and what reads them for the UI moved to rows.ts as they were.
export * from "./rows.js";

/** What demo mode says a demo machine ran (ControlState.demoStart). */
export interface DemoStart {
  session: string;
  text: string;
  cwd: string;
  at: string;
  mode: string;
  reply?: string;
  applied?: Applied;
  /** A handoff from this receiver: `reply_to` as it would be signed, and the page's `from`. */
  replyTo?: string;
  from?: string;
}

/** A pairing code lives this long unapproved (CONTROL.md §2 step 3). */
export const PAIR_TTL_MS = 10 * 60_000;
/** A `taken` ack pauses redelivery for this long (CONTROL.md §10). */
export const TAKEN_PAUSE_MS = 35 * 60_000;
/** A pairing row is forgotten this long after it expired or was handed over. */
const PAIRING_TTL_MS = 3600_000;
/** A device request (a phone's own passkey waiting for a trusted device's `key.add`) lives
 *  this long unapproved (CONTROL.md §2), and is remembered an hour past that so the phone's
 *  poll reads `expired` rather than 404. Never persisted: a restart forgets it. */
export const DEVICE_TTL_MS = 10 * 60_000;
const DEVICE_KEEP_MS = 3600_000;

/** A device that wants to be trusted: its passkey, made on that device, and the six
 *  digits the person compares on a device the machine already trusts. Nothing here hands
 *  out trust; only a signed `key.add` carried to the machine does (CONTROL.md §2). */
export interface DeviceRequestRow {
  requestId: string;
  check: string;
  key: TrustedKey;
  /** What the person called it on the phone ("Misha's iPhone"). */
  name: string;
  /** A short label from the user agent ("iPhone"), for the approving page. */
  device: string;
  fromIp: string;
  createdAt: string;
  expiresAt: string;
  status: "pending" | "sent" | "added" | "failed" | "expired";
  /** Set once a trusted device's key.add for this key was queued. */
  machineId?: string;
  activityId?: string;
  /** The machine's final word on the key.add, when it was not `delivered`. */
  outcome?: ControlOutcome;
  code?: string;
  detail?: string;
  doneAt?: string;
}

interface MachinesFile {
  v: 1;
  machines: MachineRow[];
}
interface QueueFile {
  v: 1;
  messages: MessageRow[];
}

const b64 = (n: number) => randomBytes(n).toString("base64url");
export const hashToken = (t: string): string => createHash("sha256").update(`sessionpipe-gui.token:${t}`).digest("hex");
export const hashPollKey = (k: string): string => createHash("sha256").update(`sessionpipe.poll:${k}`).digest("hex");
const sameHash = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

function writeAtomic(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  try {
    return existsSync(file) ? (JSON.parse(readText(file)) as T) : null;
  } catch {
    return null;
  }
}

const MACHINES_HOLD =
  "it holds every machine paired with this receiver, and the queued sends of a machine missing from it are deleted. " +
  "Fix it, or move it aside to start fresh (machines then pair again), then run this again.";

/** What machines.json holds: null when it is missing (no machine paired yet). One with a
 *  byte-order mark is read past it; one that cannot be read, is empty (the receiver never
 *  writes one), does not parse or holds no machines list throws a ConfigError and is left as it is, like
 *  config.json (config.ts): reading it as "no machines" would delete every machine's
 *  queued sends at start, and the next pairing or hello would write over every pairing.
 *  The message names the file but never quotes it. */
function readMachinesFile(file: string): MachinesFile | null {
  let text: string;
  try {
    text = readText(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new ConfigError(`${file} could not be read (${code}), so it was not written over: ${MACHINES_HOLD}`);
  }
  if (!text.trim()) throw new ConfigError(`${file} is empty, so it was not written over: ${MACHINES_HOLD}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const m = (e as Error).message;
    const at = (/line \d+ column \d+/.exec(m) ?? /position \d+/.exec(m))?.[0];
    throw new ConfigError(
      `${file} is not valid JSON${at ? ` at ${at}` : ""}, so it was not written over: ${MACHINES_HOLD}`,
    );
  }
  // The receiver always writes { v: 1, machines: [...] }; an object without that list
  // would be read as "no machines" just the same.
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Partial<MachinesFile>).machines))
    throw new ConfigError(`${file} holds no list of machines, so it was not written over: ${MACHINES_HOLD}`);
  return parsed as MachinesFile;
}

/** Wire shape of a trigger notice (schemas/v1/control-notice.json). */
export interface WireNotice {
  id: string;
  topic: string;
  event: string;
  subject: string;
  state?: string;
  for?: string;
  by?: string;
  at: string;
  expires_at: string;
}

interface HeldNoticeRow {
  notice: WireNotice;
  taken?: boolean;
}

const NOTICES_HELD_MAX = 200;
const NOTICES_PER_POLL = 50;
const NOTICE_TTL_MS = 24 * 3600_000;
const NOTICE_LOG_MAX = 200;

type Waiter = {
  resolve: (batch: { messages: MessageRow[]; notices: WireNotice[] }) => void;
  timer: NodeJS.Timeout;
};

export class ControlState {
  // The slice below holds these two maps themselves: they are filled and emptied, never replaced.
  private readonly machinesById = new Map<string, MachineRow>();
  private readonly queues = new Map<string, MessageRow[]>();
  private readonly noticesByMachine = new Map<string, HeldNoticeRow[]>();
  private readonly noticeLog: ReceiverNoticeEntry[] = [];
  private waiters = new Map<string, Set<Waiter>>();
  /** Device requests in flight, in memory only. */
  private devices = new Map<string, DeviceRequestRow>();
  private sweeper: NodeJS.Timeout | null = null;
  private filesSweptAt = 0;
  /** The bytes of the files starts carry (files.ts), under <dir>/files. */
  readonly files: FileStore;
  /** This receiver's core takes a start's `~/…` folder (tilde.ts), so a machine that takes
   *  one (its hello has `start`) is offered them (`MachineControl.tilde`). A machine reached
   *  through spacesheep never is: spacesheep checks a start's folder against the computer's
   *  absolute folders and refuses a `~/…` one (remote.ts MemoryControl says the same). */
  takesTilde = false;
  /** Called with every message whose state changed (queued, acked, expired). */
  onMessage: (m: MessageRow) => void = () => {};
  /** Called when any machine row changed (pairing, hello, poll, removal) or a machine's
   *  online reading flipped, so the UI can refresh its machine list without an event. */
  onMachines: () => void = () => {};
  /** A spacesheep job is worth reading now (a send just made, its computer back, events for
   *  its session, the account connected): the source reads the jobs door at once. */
  onRemoteKick: () => void = () => {};
  private onlineSig = "";
  /** The machines and sends of a spacesheep account (remote.ts), over this state's rows. */
  private readonly remote: RemoteSlice = new RemoteSlice({
    machines: this.machinesById,
    queues: this.queues,
    enqueue: (m, signed, cmd, o) => this.enqueue(m, signed, cmd, o),
    saveQueue: (id) => this.saveQueue(id),
    onMessage: (row) => this.onMessage(row),
    onMachines: () => this.onMachines(),
    checkOnline: () => this.checkOnline(),
    onRemoteKick: () => this.onRemoteKick(),
  });

  constructor(readonly dir: string) {
    this.files = new FileStore(path.join(dir, "files"));
    const mf = readMachinesFile(this.machinesFile);
    for (const m of mf?.machines ?? []) if (m && typeof m.id === "string") this.machinesById.set(m.id, m);
    const qdir = path.join(dir, "queue");
    if (existsSync(qdir))
      for (const f of readdirSync(qdir)) {
        if (!f.endsWith(".json")) continue;
        const id = f.slice(0, -5);
        const q = readJson<QueueFile>(path.join(qdir, f));
        // A machine paired on spacesheep is never in machines.json (it comes back with the
        // relay's list), so its queue is kept for the rows spacesheep carried: they settle by
        // spacesheep's word, or as untracked (setRemoteAccount, upsertRemoteMachines).
        if (q?.messages && (this.machinesById.has(id) || (MACHINE_RE.test(id) && q.messages.some(isRemoteRow))))
          this.queues.set(id, q.messages);
        else rmSync(path.join(qdir, f), { force: true });
      }
    // Such a queue keeps what is unsettled and a week of history, like any other.
    for (const id of [...this.queues.keys()]) {
      if (this.machinesById.has(id)) continue;
      this.saveQueue(id);
      if (!this.queues.get(id)?.length) {
        this.queues.delete(id);
        this.saveQueue(id);
      }
    }
    this.sweeper = setInterval(() => this.sweep(), 5000);
    this.sweeper.unref();
  }

  private get machinesFile(): string {
    return path.join(this.dir, "machines.json");
  }
  private queueFile(id: string): string {
    return path.join(this.dir, "queue", `${id}.json`);
  }
  private saveMachines(): void {
    const now = Date.now();
    for (const m of this.machinesById.values())
      m.pairings = m.pairings.filter((p) => {
        const dead = p.deliveredAt ? Date.parse(p.deliveredAt) : Date.parse(p.expiresAt);
        return now - dead < PAIRING_TTL_MS;
      });
    writeAtomic(this.machinesFile, {
      v: 1,
      machines: [...this.machinesById.values()].filter((m) => !m.remote),
    } satisfies MachinesFile);
    this.checkOnline();
    this.onMachines();
  }

  // --- machines paired elsewhere (docs/rfcs/08: a spacesheep account as the backend) ---
  // Their rows are in this state's maps and its queue files; what is done with them is
  // the slice's (remote.ts), the same one a page with no receiver under it runs.

  upsertRemoteMachines(list: RemoteMachine[], remote: { via: "spacesheep"; origin: string; rpId: string }): void {
    this.remote.upsertRemoteMachines(list, remote);
  }
  remoteJobsCadence(now = Date.now()): "fast" | "slow" | "none" {
    return this.remote.remoteJobsCadence(now);
  }
  remoteEventsSeen(keys: Iterable<string>): void {
    this.remote.remoteEventsSeen(keys);
  }
  dropRemoteMachines(via: "spacesheep"): void {
    this.remote.dropRemoteMachines(via);
  }
  setRemoteAccount(account: { origin: string; email: string } | null): void {
    this.remote.setRemoteAccount(account);
  }
  setRemoteRevoked(on: boolean): void {
    this.remote.setRemoteRevoked(on);
  }
  enqueueRemote(
    m: MachineRow,
    signed: SignedCommand,
    cmd: ControlCommand,
    o: { via: string; from?: string },
    remoteJob: number,
  ): MessageRow {
    return this.remote.enqueueRemote(m, signed, cmd, o, remoteJob);
  }
  pendingRemoteJobs(): number[] {
    return this.remote.pendingRemoteJobs();
  }
  pendingRemoteJobsFrom(): number | null {
    return this.remote.pendingRemoteJobsFrom();
  }
  applyRemoteJobs(jobs: RemoteJobWord[], through = 0, serverNow?: number): number {
    return this.remote.applyRemoteJobs(jobs, through, serverNow);
  }
  private saveQueue(id: string): void {
    const q = this.queues.get(id);
    if (!q) {
      rmSync(this.queueFile(id), { force: true });
      return;
    }
    const kept = keptQueue(q, Date.now());
    this.queues.set(id, kept);
    writeAtomic(this.queueFile(id), { v: 1, messages: kept } satisfies QueueFile);
  }

  close(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const [id, set] of this.waiters) {
      for (const w of set) {
        clearTimeout(w.timer);
        w.resolve({ messages: [], notices: [] });
      }
      this.waiters.delete(id);
    }
  }

  // --- machines -------------------------------------------------------------------

  machine(id: string): MachineRow | undefined {
    return this.machinesById.get(id);
  }
  allMachines(): MachineRow[] {
    return [...this.machinesById.values()];
  }

  /** The machine a bearer token belongs to, by its hash; undefined for any other bearer. */
  machineByToken(bearer: string | undefined): MachineRow | undefined {
    if (!bearer) return undefined;
    const h = hashToken(bearer);
    for (const m of this.machinesById.values()) if (m.tokenHash && sameHash(m.tokenHash, h)) return m;
    return undefined;
  }

  newMachineId(): string {
    let id: string;
    do id = `m_${b64(16)}`;
    while (this.machinesById.has(id));
    return id;
  }

  /** A new machine row, unpaired until a pairing it owns is approved. */
  createMachine(id: string, facts: Hello): MachineRow {
    const m: MachineRow = {
      id,
      name: facts.name,
      createdAt: nowIso(),
      keys: [],
      harnesses: facts.harnesses,
      modes: facts.modes,
      version: facts.version,
      pairings: [],
    };
    this.applyFacts(m, facts);
    this.machinesById.set(id, m);
    this.saveMachines();
    return m;
  }

  /** The pairing request's or hello's facts about the machine (rows.ts applyFacts). */
  applyFacts(m: MachineRow, h: Hello): void {
    applyFacts(m, h);
  }

  /** Mint the machine's own bearer token (once, at its first pairing). Returned in clear
   *  exactly here; only its hash is kept. */
  mintToken(m: MachineRow): string {
    const token = `mt_${b64(32)}`;
    m.tokenHash = hashToken(token);
    m.pairedAt ??= nowIso();
    this.saveMachines();
    return token;
  }

  /** A key the machine will trust (the approval page's passkey or the app's device key,
   *  or the test door's), kept whole. */
  addKey(m: MachineRow, key: TrustedKey, name?: string): KeyRow {
    let row = m.keys.find((k) => k.id === key.id);
    if (!row) {
      row = { ...keyOf(key), addedAt: nowIso() };
      m.keys.push(row);
    }
    if (name) row.name = name;
    this.saveMachines();
    return row;
  }

  hello(m: MachineRow, h: Hello): void {
    this.applyFacts(m, h);
    m.waiting = h.waiting;
    m.lastHelloAt = nowIso();
    // Drop held notices no longer allowed by the machine's latest hello.triggers (RFC 0004 §14.3).
    const held = this.noticesByMachine.get(m.id);
    if (held?.length) {
      const allowed = m.triggers?.on === true ? new Set(m.triggers.topics) : null;
      const kept = allowed ? held.filter((r) => r.taken || allowed.has(r.notice.topic)) : held.filter((r) => r.taken);
      if (kept.length) this.noticesByMachine.set(m.id, kept);
      else this.noticesByMachine.delete(m.id);
    }
    this.saveMachines();
  }

  /** `control off`, or the UI's forget: the row, its token and its queue are gone. */
  removeMachine(id: string): boolean {
    if (!this.machinesById.delete(id)) return false;
    this.queues.delete(id);
    this.noticesByMachine.delete(id);
    this.saveMachines();
    this.saveQueue(id);
    this.wake(id);
    return true;
  }

  machineControl(m: MachineRow): MachineControl {
    return machineControl(m, {
      queued: this.queued(m.id).length,
      tilde: this.takesTilde && machineTakesTilde(m) && !m.remote,
    });
  }

  // --- pairings -------------------------------------------------------------------

  findPairing(code: string): { machine: MachineRow; pairing: PairingRow } | undefined {
    for (const machine of this.machinesById.values()) {
      const pairing = machine.pairings.find((p) => p.code === code);
      if (pairing) return { machine, pairing };
    }
    return undefined;
  }

  /** A fresh code for a machine. Any earlier code of the machine still pending dies now
   *  (a renewal, CONTROL.md §2 step 3): one row, one live code. */
  startPairing(m: MachineRow, o: { fromIp: string; pollKey?: string }): PairingRow {
    const now = Date.now();
    for (const p of m.pairings)
      if (!p.approved && Date.parse(p.expiresAt) > now) p.expiresAt = new Date(now).toISOString();
    let code: string;
    do code = b64(12);
    while (this.findPairing(code));
    const p: PairingRow = {
      code,
      check: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      startedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PAIR_TTL_MS).toISOString(),
      fromIp: o.fromIp,
      open: !!o.pollKey,
    };
    if (o.pollKey) p.pollHash = hashPollKey(o.pollKey);
    m.pairings.push(p);
    this.saveMachines();
    return p;
  }

  pairingPending(p: PairingRow): boolean {
    return !p.approved && !p.deliveredAt && Date.parse(p.expiresAt) > Date.now();
  }

  pollKeyMatches(p: PairingRow, bearer: string | undefined): boolean {
    return !!p.pollHash && !!bearer && sameHash(p.pollHash, hashPollKey(bearer));
  }

  /** Every pairing a person could still approve. */
  pendingPairings(): { machine: MachineRow; pairing: PairingRow }[] {
    const out: { machine: MachineRow; pairing: PairingRow }[] = [];
    for (const machine of this.machinesById.values())
      for (const pairing of machine.pairings) if (this.pairingPending(pairing)) out.push({ machine, pairing });
    return out.sort((a, b) => (a.pairing.startedAt < b.pairing.startedAt ? 1 : -1));
  }

  /** The proof verified (the caller's job): the key is trusted for the machine and the
   *  daemon's next status poll collects it. */
  approvePairing(m: MachineRow, p: PairingRow, key: KeyRow, proof: Proof, by: string): void {
    const row = this.addKey(m, key, key.name);
    p.approved = { key: row, proof, by, at: nowIso() };
    this.saveMachines();
  }

  /** The status poll handed the paired answer over: the code is spent. */
  markDelivered(p: PairingRow): void {
    p.deliveredAt = nowIso();
    this.saveMachines();
  }

  dropPairing(m: MachineRow, p: PairingRow): void {
    m.pairings = m.pairings.filter((x) => x !== p);
    this.saveMachines();
  }

  // --- the queue ------------------------------------------------------------------

  private queue(id: string): MessageRow[] {
    let q = this.queues.get(id);
    if (!q) {
      q = [];
      this.queues.set(id, q);
    }
    return q;
  }

  /** Queued and not finally acked (expiry included). */
  queued(id: string): MessageRow[] {
    return (this.queues.get(id) ?? []).filter((m) => !isFinal(m.outcome));
  }

  /** What a poll hands out right now: queued, unexpired, and not paused by a `taken`. */
  deliverable(id: string): MessageRow[] {
    this.expireQueue(id);
    const now = Date.now();
    return this.queued(id).filter((m) => !(m.takenAt && now - Date.parse(m.takenAt) < TAKEN_PAUSE_MS));
  }

  /** Carry a verified command (the caller verified it, §5 as an early word). */
  enqueue(
    m: MachineRow,
    signed: SignedCommand,
    cmd: ControlCommand,
    o: { expiresInMs?: number; via: string; from?: string },
  ): MessageRow {
    const now = Date.now();
    const row = messageRow(m, signed, cmd, { ...o, id: ulid(now), now });
    // A start's files, and a prompt's, are held here until the row is over, and its
    // pictures 30 days for the page to draw (files.ts).
    const shownUntil = new Date(now + DISPLAY_KEEP_MS).toISOString();
    for (const f of row.files ?? []) {
      this.files.keepUntil(f.sha256, row.expiresAt);
      if (PICTURE_TYPES.has(f.type)) this.files.showUntil(f.sha256, shownUntil);
    }
    this.queue(m.id).push(row);
    this.saveQueue(m.id);
    if (cmd.kind === "key.add" && cmd.key) this.deviceSent(cmd.key.id, m.id, row.id);
    this.onMessage(row);
    this.wake(m.id);
    return row;
  }

  message(machineId: string, id: string): MessageRow | undefined {
    return this.queues.get(machineId)?.find((m) => m.id === id);
  }

  /** The machine's acks (CONTROL.md §10). A duplicate final ack changes nothing and is
   *  still applied; an unknown id is counted and still 202 (the message may have expired
   *  here before the machine answered). */
  ack(m: MachineRow, acks: AckIn[]): { applied: number; unknown: number } {
    let applied = 0;
    let unknown = 0;
    let changed = false;
    for (const a of acks) {
      const row = this.message(m.id, a.id);
      if (!row) {
        unknown++;
        continue;
      }
      applied++;
      if (isFinal(row.outcome)) continue;
      if (a.outcome === "progress") {
        if (a.seq !== undefined && row.replySeq !== undefined && a.seq <= row.replySeq) continue;
        if (a.reply !== undefined) row.reply = a.reply;
        if (a.seq !== undefined) row.replySeq = a.seq;
        if (!row.outcome) row.outcome = "progress";
      } else if (a.outcome === "taken") {
        row.outcome = "taken";
        row.takenAt = a.at;
        if (a.mode) row.mode = a.mode;
        if (a.applied && row.kind === "start") row.applied = a.applied;
      } else {
        row.outcome = a.outcome;
        row.ackedAt = a.at;
        if (a.mode) row.mode = a.mode;
        if (a.code) row.code = a.code;
        if (a.detail) row.detail = a.detail;
        if (a.reply !== undefined) row.reply = a.reply;
        if (a.session) row.ackSession = a.session;
        if (a.copyOf) row.copyOf = a.copyOf;
        if (a.applied && row.kind === "start") row.applied = a.applied;
        if (row.kind === "key.add") this.keyAddSettled(m, row);
      }
      changed = true;
      this.onMessage(row);
    }
    if (changed) this.saveQueue(m.id);
    return { applied, unknown };
  }

  /** The machine's final word on a key.add. `delivered` means the machine's store grew
   *  (CONTROL.md §2), so ours mirrors it: the receiver's early check now trusts the key
   *  too, before the daemon's next hello. Anything else settles the device request as
   *  failed, with the machine's code. */
  private keyAddSettled(m: MachineRow, row: MessageRow): void {
    let cmd: ControlCommand | undefined;
    try {
      cmd = JSON.parse(row.cmd) as ControlCommand;
    } catch {
      return;
    }
    if (!cmd?.key || typeof cmd.key.id !== "string") return;
    if (row.outcome === "delivered") this.addKey(m, cmd.key, cmd.name);
    const d = [...this.devices.values()].find((x) => x.activityId === row.id);
    if (!d || d.status === "added" || d.status === "failed") return;
    d.doneAt = nowIso();
    if (row.outcome === "delivered") {
      d.status = "added";
      return;
    }
    d.status = "failed";
    if (row.outcome) d.outcome = row.outcome;
    if (row.code) d.code = row.code;
    if (row.detail) d.detail = row.detail;
  }

  private expireQueue(id: string): void {
    const now = Date.now();
    let changed = false;
    for (const row of this.queues.get(id) ?? []) {
      if (isFinal(row.outcome) || Date.parse(row.expiresAt) > now) continue;
      // spacesheep's to settle (applyRemoteJobs): its day is its own, and it may still
      // hand the job out after this receiver's clock said the row was over.
      if (isRemoteRow(row)) continue;
      // A `taken` row is the machine's to finish: its final ack follows (CONTROL.md §10).
      // It stays open for the taken pause, and never longer than that past expires_at
      // (takenAt is the machine's clock). After that it is `unconfirmed`, as remote.ts
      // closes a job taken and never heard of again: the machine did take it.
      if (row.takenAt) {
        const taken = Date.parse(row.takenAt);
        if (now - taken < TAKEN_PAUSE_MS && now - Date.parse(row.expiresAt) < TAKEN_PAUSE_MS) continue;
        row.outcome = "unconfirmed";
        row.ackedAt = new Date(now).toISOString();
      } else {
        row.outcome = "expired";
        row.ackedAt = new Date(now).toISOString();
        row.detail = "expired before the machine took it";
      }
      const m = this.machinesById.get(id);
      if (m && row.kind === "key.add") this.keyAddSettled(m, row);
      changed = true;
      this.onMessage(row);
    }
    if (changed) this.saveQueue(id);
  }

  sweep(): void {
    for (const id of this.queues.keys()) this.expireQueue(id);
    if (Date.now() - this.filesSweptAt > 60_000) {
      this.filesSweptAt = Date.now();
      this.files.sweep();
    }
    this.sweepDevices();
    this.checkOnline();
  }

  // --- device requests (CONTROL.md §2, "a trusted device vouches for a new one") -----

  /** A device made its own passkey and asks to be trusted. The six digits are shown on
   *  both ends; the request waits DEVICE_TTL_MS for a trusted device's `key.add`. */
  createDeviceRequest(o: {
    key: DeviceRequestRow["key"];
    name: string;
    device: string;
    fromIp: string;
  }): DeviceRequestRow {
    this.sweepDevices();
    // One live request per key: asking again from the same phone renews the digits.
    for (const d of this.devices.values())
      if (d.key.id === o.key.id && (d.status === "pending" || d.status === "sent")) this.devices.delete(d.requestId);
    const now = Date.now();
    let requestId: string;
    do requestId = `d_${b64(12)}`;
    while (this.devices.has(requestId));
    const row: DeviceRequestRow = {
      requestId,
      check: String(randomInt(0, 1_000_000)).padStart(6, "0"),
      key: o.key,
      name: o.name,
      device: o.device,
      fromIp: o.fromIp,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DEVICE_TTL_MS).toISOString(),
      status: "pending",
    };
    this.devices.set(requestId, row);
    return row;
  }

  deviceRequest(requestId: string): DeviceRequestRow | undefined {
    this.sweepDevices();
    return this.devices.get(requestId);
  }

  /** Requests a person at a trusted device could still approve (or has just approved and
   *  the machine has not answered), newest first. */
  pendingDeviceRequests(): DeviceRequestRow[] {
    this.sweepDevices();
    return [...this.devices.values()]
      .filter((d) => d.status === "pending" || d.status === "sent")
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Rejected on a trusted device: gone at once; the phone's next poll reads 404. */
  dropDeviceRequest(requestId: string): boolean {
    return this.devices.delete(requestId);
  }

  /** A trusted device's key.add carrying this key was queued for `machineId`. */
  private deviceSent(keyId: string, machineId: string, activityId: string): void {
    for (const d of this.devices.values()) {
      if (d.key.id !== keyId || d.status !== "pending") continue;
      d.status = "sent";
      d.machineId = machineId;
      d.activityId = activityId;
    }
  }

  private sweepDevices(): void {
    const now = Date.now();
    for (const d of this.devices.values()) {
      if ((d.status === "pending" || d.status === "sent") && Date.parse(d.expiresAt) <= now) {
        d.status = "expired";
        d.doneAt = new Date(now).toISOString();
      }
      const dead = d.doneAt ? Date.parse(d.doneAt) : Date.parse(d.expiresAt);
      if (d.status !== "pending" && d.status !== "sent" && now - dead > DEVICE_KEEP_MS)
        this.devices.delete(d.requestId);
    }
  }

  /** Fires onMachines when the set of online machines changed since the last look. */
  private checkOnline(): void {
    const now = Date.now();
    const sig = [...this.machinesById.values()]
      .filter((m) => !!m.lastPollAt && now - Date.parse(m.lastPollAt) < ONLINE_WINDOW_MS)
      .map((m) => m.id)
      .sort()
      .join(",");
    if (sig === this.onlineSig) return;
    this.onlineSig = sig;
    this.onMachines();
  }

  // --- trigger notices (RFC 0004 / CONTROL.md §14.2–§14.4) ------------------------

  private pruneNotices(machineId: string, now = Date.now()): HeldNoticeRow[] {
    const list = this.noticesByMachine.get(machineId);
    if (!list?.length) return [];
    const live = list.filter((r) => Date.parse(r.notice.expires_at) > now);
    if (live.length !== list.length) {
      if (live.length) this.noticesByMachine.set(machineId, live);
      else this.noticesByMachine.delete(machineId);
      for (const entry of this.noticeLog) {
        if (entry.machineId === machineId && (entry.status === "queued" || entry.status === "taken")) {
          if (Date.parse(entry.expiresAt) <= now) entry.status = "expired";
        }
      }
    }
    return live;
  }

  deliverableNotices(machineId: string): WireNotice[] {
    const m = this.machinesById.get(machineId);
    if (m?.triggers?.on !== true) return [];
    const topics = new Set(m.triggers.topics);
    return this.pruneNotices(machineId)
      .filter((r) => !r.taken && topics.has(r.notice.topic))
      .slice(0, NOTICES_PER_POLL)
      .map((r) => r.notice);
  }

  /** Offer an unsigned notice to matching paired machines (or a specific `machineId`).
   *  Replaces any existing held notice for the same (topic, subject) so latest wins. */
  offerNotice(input: OfferNoticeInput, now = Date.now()): OfferNoticeDelivery[] {
    const targets = input.machineId
      ? [this.machinesById.get(input.machineId)].filter((m): m is MachineRow => !!m && !m.remote)
      : [...this.machinesById.values()].filter((m) => !!m.tokenHash && !m.remote);
    const deliveries: OfferNoticeDelivery[] = [];
    for (const m of targets) {
      const id = ulid(now);
      if (!m.triggers?.on) {
        deliveries.push({ machineId: m.id, machineName: m.name, id, result: "off" });
        continue;
      }
      if (!m.triggers.topics.includes(input.topic)) {
        deliveries.push({ machineId: m.id, machineName: m.name, id, result: "not_listed" });
        continue;
      }
      const list = this.pruneNotices(m.id, now);
      const notice: WireNotice = {
        id,
        topic: input.topic,
        event: input.event ?? "notice.fired",
        subject: input.subject,
        ...(input.state ? { state: input.state } : {}),
        ...(input.for ? { for: input.for } : {}),
        ...(input.by ? { by: input.by } : {}),
        at: new Date(now).toISOString(),
        expires_at: new Date(now + NOTICE_TTL_MS).toISOString(),
      };
      const existingIdx = list.findIndex(
        (r) => !r.taken && r.notice.topic === notice.topic && r.notice.subject === notice.subject,
      );
      let result: OfferNoticeDelivery["result"] = "queued";
      if (existingIdx >= 0) {
        list.splice(existingIdx, 1);
        list.push({ notice });
        result = "replaced";
      } else if (list.length >= NOTICES_HELD_MAX) {
        const dropIdx = list.findIndex((r) => !r.taken);
        if (dropIdx < 0) {
          deliveries.push({ machineId: m.id, machineName: m.name, id, result: "full" });
          continue;
        }
        list.splice(dropIdx, 1);
        list.push({ notice });
      } else {
        list.push({ notice });
      }
      this.noticesByMachine.set(m.id, list);
      this.noticeLog.unshift({
        id,
        machineId: m.id,
        machineName: m.name,
        topic: notice.topic,
        subject: notice.subject,
        event: notice.event,
        ...(notice.state ? { state: notice.state } : {}),
        ...(notice.for ? { for: notice.for } : {}),
        ...(notice.by ? { by: notice.by } : {}),
        at: notice.at,
        expiresAt: notice.expires_at,
        status: "queued",
      });
      if (this.noticeLog.length > NOTICE_LOG_MAX) this.noticeLog.length = NOTICE_LOG_MAX;
      deliveries.push({ machineId: m.id, machineName: m.name, id, result });
      this.wake(m.id);
    }
    return deliveries;
  }

  ackNotices(m: MachineRow, acks: NoticeAckIn[]): { applied: number; unknown: number } {
    const list = this.pruneNotices(m.id);
    let applied = 0;
    let unknown = 0;
    for (const a of acks) {
      const idx = list.findIndex((r) => r.notice.id === a.id);
      const log = this.noticeLog.find((e) => e.id === a.id && e.machineId === m.id);
      if (idx < 0 && !log) {
        unknown++;
        continue;
      }
      applied++;
      if (a.outcome === "taken") {
        if (idx >= 0) list[idx]!.taken = true;
        if (log && log.status === "queued") log.status = "taken";
      } else {
        if (idx >= 0) list.splice(idx, 1);
        if (log) {
          log.status = a.outcome;
          if (a.session) log.session = a.session;
          if (a.code) log.code = a.code;
        }
      }
    }
    if (list.length) this.noticesByMachine.set(m.id, list);
    else this.noticesByMachine.delete(m.id);
    return { applied, unknown };
  }

  recentNotices(limit = 50): ReceiverNoticeEntry[] {
    for (const id of this.noticesByMachine.keys()) this.pruneNotices(id);
    return this.noticeLog.slice(0, limit).map((e) => ({ ...e }));
  }

  /** The long-poll: what is deliverable now, or what arrives within `waitMs`, or []. */
  async poll(m: MachineRow, waitMs: number, signal?: AbortSignal): Promise<MessageRow[]> {
    const batch = await this.pollWithNotices(m, waitMs, signal);
    return batch.messages;
  }

  /** The long-poll including unsigned trigger notices (RFC 0004 §3). */
  pollWithNotices(
    m: MachineRow,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<{ messages: MessageRow[]; notices: WireNotice[] }> {
    m.lastPollAt = nowIso();
    this.saveMachines();
    const messages = this.deliverable(m.id);
    const notices = this.deliverableNotices(m.id);
    if (messages.length || notices.length || waitMs <= 0) return Promise.resolve({ messages, notices });
    return new Promise<{ messages: MessageRow[]; notices: WireNotice[] }>((resolve) => {
      let set = this.waiters.get(m.id);
      if (!set) {
        set = new Set();
        this.waiters.set(m.id, set);
      }
      const w: Waiter = {
        resolve: (batch) => {
          set?.delete(w);
          clearTimeout(w.timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(batch);
        },
        timer: setTimeout(() => w.resolve({ messages: [], notices: [] }), waitMs),
      };
      const onAbort = () => w.resolve({ messages: [], notices: [] });
      signal?.addEventListener("abort", onAbort, { once: true });
      set.add(w);
    });
  }

  /** Something changed for a machine: every parked poll answers now. */
  private wake(id: string): void {
    const set = this.waiters.get(id);
    if (!set) return;
    const m = this.machinesById.get(id);
    const messages = m ? this.deliverable(id) : [];
    const notices = m ? this.deliverableNotices(id) : [];
    for (const w of [...set]) w.resolve({ messages, notices });
  }

  // --- demo mode (server/demo/machine.ts) ------------------------------------------

  /** A demo machine: the row a paired daemon leaves (a token nobody holds, its hello), and
   *  a poll now, so it reads online. Only an id under `DEMO_MACHINE` is taken. */
  demoMachine(id: string, h: Hello): void {
    if (!id.startsWith(DEMO_MACHINE)) return;
    const m = this.machinesById.get(id) ?? this.createMachine(id, h);
    if (!m.tokenHash) this.mintToken(m);
    this.hello(m, h);
    this.demoPoll(id);
  }

  /** The demo machine says its hello again, as a daemon does every ten minutes: what it
   *  says is as of now. A demo machine forgotten since stays gone, as a daemon's row does. */
  demoHello(id: string, h: Hello): void {
    const m = this.machinesById.get(id);
    if (!m || !id.startsWith(DEMO_MACHINE)) return;
    this.hello(m, h);
  }

  /** The demo machine polled (it never holds a long-poll open: nothing is ever queued for it). */
  demoPoll(id: string): void {
    const m = this.machinesById.get(id);
    if (!m || !id.startsWith(DEMO_MACHINE)) return;
    m.lastPollAt = nowIso();
    this.saveMachines();
  }

  /** A start the demo machine ran, as its acks leave it: delivered, with its mode, its
   *  reply and what it ran with. Unsigned: it was never queued, and no machine runs it. */
  demoStart(id: string, run: DemoStart): void {
    if (!this.machinesById.has(id) || !id.startsWith(DEMO_MACHINE)) return;
    const at = run.at;
    const row: MessageRow = {
      id: ulid(Date.parse(at)),
      machineId: id,
      cmd: "",
      at,
      expiresAt: new Date(Date.parse(at) + EXPIRES_DEFAULT_MS).toISOString(),
      kind: "start",
      session: run.session,
      text: run.text,
      cwd: run.cwd,
      via: "demo",
      outcome: "delivered",
      mode: run.mode,
      takenAt: at,
      ackedAt: new Date(Date.parse(at) + 4000).toISOString(),
      ...(run.reply ? { reply: run.reply } : {}),
      ...(run.applied ? { applied: run.applied } : {}),
      ...(run.replyTo ? { replyTo: run.replyTo } : {}),
      ...(run.from ? { from: run.from } : {}),
    };
    this.queue(id).push(row);
    this.saveQueue(id);
    this.onMessage(row);
  }

  /** Every demo machine is gone (demo mode off, or one left from an earlier run). */
  removeDemoMachines(): number {
    let n = 0;
    for (const id of [...this.machinesById.keys()]) if (id.startsWith(DEMO_MACHINE) && this.removeMachine(id)) n++;
    return n;
  }

  activity(limit = 100): ControlActivity[] {
    return activity(this.queues, limit);
  }

  /** One carried command by its id, whichever machine's queue holds it; undefined once
   *  its queue is gone (the machine removed) or it was never here. */
  activityById(id: string): ControlActivity | undefined {
    return activityById(this.queues, id);
  }
}
