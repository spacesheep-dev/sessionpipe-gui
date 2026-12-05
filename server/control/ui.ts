// SPDX-License-Identifier: Apache-2.0
// What the board's browser calls under /api/ui/control/*: the pairings to approve, the
// approval itself (an enrollment proof the core verifier checks), sending a signed
// command (the verifier as the receiver's early word, §5), the activity, the machines,
// and device requests (a phone's own passkey, trusted once a device the machine already
// trusts signs a `key.add` for it, CONTROL.md §2). Every route needs the UI's own auth (loopback, or the UI key cookie).
// Documented route by route in README.md beside this file.
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  type Assertion,
  b64url,
  type ControlCommand,
  keyUsable,
  pairChallenge,
  RECEIVER_MAX_AGE_MS,
  type SignedCommand,
  verifyCommand,
  verifyEnrollment,
} from "sessionpipe-core/control";
import {
  ATTACHMENT_TYPES,
  type ControlActivity,
  START_FILE_MAX_BYTES,
  type TrustedKey,
  type UploadedFile,
} from "../../shared/api.js";
import type { Ctx, Handler, Reply, Router } from "../http/router.js";
import { HttpError } from "../http/router.js";
import { sniffImage } from "../ui/attachments.js";
import { MEDIA_TYPE_RE } from "./files.js";
import { CODE_RE, MACHINE_RE, SESSION_REF } from "./parse.js";
import { looksLikePool, verifyPoolCommand } from "./pool.js";
import { filesProblem, precheck, type Refusal } from "./precheck.js";
import {
  forwardRemoteSend,
  forwardRemoteUpload,
  RELAY_FILES,
  type RemoteSend,
  type RemoteUploadFor,
  SendRefused,
  SPACESHEEP_UNAUTHORIZED,
} from "./remote.js";
import { requestOrigin } from "./routes.js";
import { looksLikeSkill, verifySkillCommand } from "./skills.js";
import {
  type ControlState,
  type DeviceRequestRow,
  isPaired,
  type MachineRow,
  type PairingRow,
  type Proof,
  pairedMachine,
  toActivity,
} from "./state.js";

export interface UiRouteDeps {
  state: ControlState;
  /** Read on every call: TLS mode turned on at runtime switches it. */
  rpId: () => string;
  uiAuth: (ctx: Ctx) => boolean;
  /** ROUTES.ui.control */
  base: string;
  /** Device keys are taken (devicekeys.ts); off, a device key or signature is a 400. */
  device: boolean;
  /** A send for a machine paired on spacesheep (docs/rfcs/08): the signed body goes to
   *  spacesheep's jobs route as this account; the answer is its job id, or why not. */
  remoteSend?: RemoteSend;
  /** An upload for a machine paired on spacesheep: the bytes to spacesheep's files door as
   *  this account, where the machine fetches them; nothing is kept here. */
  remoteUpload?: RemoteUploadFor;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
/** A device name as the phone typed it: printed on the approving page and kept by `control keys`. */
export const DEVICE_NAME_MAX = 40;

const b64 = (v: unknown, min: number, max: number) =>
  typeof v === "string" && v.length >= min && v.length <= max && B64URL_RE.test(v);

/** A key as a page sends it: a passkey `{id, alg, spki}`, or (`device`) a device key
 *  with `type`, `store` and `uv` (CONTROL.md §2). The shape only, and closed: whether a
 *  machine could use it is core's `keyUsable`. Null when it breaks the shape. */
export function readKey(v: unknown, device: boolean): TrustedKey | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const k = v as Record<string, unknown>;
  if (!b64(k.id, 16, 1400) || (k.alg !== -7 && k.alg !== -257) || !b64(k.spki, 40, 2000)) return null;
  const typed = k.type !== undefined;
  if (typed && !device) return null;
  const allowed = typed ? ["id", "alg", "spki", "type", "store", "uv"] : ["id", "alg", "spki"];
  if (Object.keys(k).some((f) => !allowed.includes(f))) return null;
  const key: TrustedKey = { id: k.id as string, alg: k.alg as number, spki: k.spki as string };
  if (typed) Object.assign(key, { type: k.type, store: k.store, uv: k.uv });
  return key;
}

/** A pairing proof as a page sends it: a passkey's assertion `{cred, ad, cd, sig}`, or
 *  (`device`) a device key's signature `{cred, sig}` (CONTROL.md §3.2). Null otherwise. */
export function readProof(v: unknown, device: boolean): Proof | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const p = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => typeof x === "string" && x.length > 0 && x.length <= max;
  if (!str(p.cred, 1400) || !str(p.sig, 4000)) return null;
  if (device && p.ad === undefined && p.cd === undefined && Object.keys(p).length === 2)
    return { cred: p.cred as string, sig: p.sig as string };
  if (!str(p.ad, 8000) || !str(p.cd, 8000)) return null;
  return { cred: p.cred as string, ad: p.ad as string, cd: p.cd as string, sig: p.sig as string };
}

const keyShape = (device: boolean) => (device ? "key: {id, alg, spki[, type, store, uv]}" : "key: {id, alg, spki}");
const proofShape = (device: boolean) =>
  device ? "proof: {cred, ad, cd, sig} or {cred, sig}" : "proof: {cred, ad, cd, sig}";

/** The harness name of the machine's own pseudo-sessions: `sessionpipe:keys`, which a
 *  `key.add` names, and `sessionpipe:pool` (POOL_SESSION). Neither is a coding session. */
const OWN_HARNESS = "sessionpipe:";

/** The second look at a handoff (CONTROL.md §3.1 `reply_to`, DESIGN §2.3), before
 *  precheck.ts sees the command: `reply_to` rides only on a `prompt` or a `start`, names a
 *  `<harness>:<id>` on the same machine, a coding session and never the machine's own key
 *  store or pool (an answer is a message for a model; the verifier takes any well-formed
 *  ref there), and goes only to a machine whose hello said `handoff` (a daemon that
 *  predates it would refuse the whole command `bad_fields`, or worse, ignore the relay).
 *  Null when there is nothing to refuse. */
export function replyToProblem(cmd: Record<string, unknown>, facts: { handoff?: boolean }): Refusal | null {
  if (!Object.hasOwn(cmd, "reply_to")) return null;
  if (cmd.kind !== "prompt" && cmd.kind !== "start")
    return { code: "bad_fields", why: "only a prompt or a start carries reply_to" };
  if (typeof cmd.reply_to !== "string" || !SESSION_REF.test(cmd.reply_to))
    return { code: "bad_fields", why: "reply_to is a session, <harness>:<id>" };
  if (cmd.reply_to === cmd.session) return { code: "bad_fields", why: "reply_to is another session, not this one" };
  if (cmd.reply_to.startsWith(OWN_HARNESS))
    return { code: "bad_fields", why: "reply_to is a coding session, not the machine's own keys or pool" };
  if (!facts.handoff)
    return { code: "handoff", why: "this machine did not say it takes handoffs; the answer would not come back" };
  return null;
}

/** The command without `reply_to`, for the closed field lists that predate it. */
const withoutReplyTo = (cmd: Record<string, unknown>): Record<string, unknown> => {
  const { reply_to: _replyTo, ...rest } = cmd;
  return rest;
};

/** A short label from the user agent, for the approving page ("iPhone"). */
export function deviceLabel(ua: string | undefined): string {
  const s = ua ?? "";
  if (/iPhone/.test(s)) return "iPhone";
  if (/iPad/.test(s)) return "iPad";
  if (/Android/.test(s)) return "Android phone";
  if (/Macintosh/.test(s)) return "Mac";
  if (/Windows/.test(s)) return "Windows PC";
  if (/Linux/.test(s)) return "Linux box";
  return "a browser";
}

/** What both ends read of a device request. The key travels too: the approving page puts
 *  it inside the signed command. */
export function deviceView(d: DeviceRequestRow) {
  return {
    requestId: d.requestId,
    check: d.check,
    key: d.key,
    name: d.name,
    device: d.device,
    fromIp: d.fromIp,
    createdAt: d.createdAt,
    expiresAt: d.expiresAt,
    status: d.status,
    ...(d.machineId ? { machineId: d.machineId } : {}),
    ...(d.activityId ? { activityId: d.activityId } : {}),
    ...(d.outcome ? { outcome: d.outcome } : {}),
    ...(d.code ? { code: d.code } : {}),
    ...(d.detail ? { detail: d.detail } : {}),
  };
}

export async function pairingView(machine: MachineRow, pairing: PairingRow, rpId: string) {
  const status = pairing.deliveredAt
    ? "done"
    : pairing.approved
      ? "approved"
      : Date.parse(pairing.expiresAt) > Date.now()
        ? "pending"
        : "expired";
  return {
    code: pairing.code,
    check: pairing.check,
    status,
    open: pairing.open,
    fromIp: pairing.fromIp,
    startedAt: pairing.startedAt,
    expiresAt: pairing.expiresAt,
    machine: {
      id: machine.id,
      name: machine.name,
      harnesses: machine.harnesses,
      modes: machine.modes,
      version: machine.version,
      ...(machine.folders ? { folders: machine.folders } : {}),
      ...(machine.mode ? { mode: machine.mode } : {}),
      ...(machine.accounts ? { accounts: machine.accounts } : {}),
      ...(machine.keyTypes ? { keyTypes: machine.keyTypes } : {}),
      firstPairing: !machine.tokenHash,
      keys: machine.keys.length,
    },
    rpId,
    /** What the passkey signs (CONTROL.md §2 step 2), base64url: pass it as the WebAuthn challenge. */
    challenge: b64url(await pairChallenge(machine.id, pairing.code)),
  };
}

/** The longest body /send takes (a command's text is at most 20 000 characters, plus a grant). */
export const SEND_BODY_MAX = 256 * 1024;

/** The two faults a signer has, as the verifier codes them (CONTROL.md §5): the grant or
 *  the signature did not satisfy it, the key is not one the machine trusts, the command
 *  is too old, from the future or seen before. A page answers these with a fresh grant
 *  or by pairing; they say nothing about the command itself. Every other refusal is
 *  about the command (`bad_fields` from the core, precheck's closed lists). */
export const SIGNER_FAULTS: ReadonlySet<string> = new Set([
  "bad_grant",
  "outside_grant",
  "bad_csig",
  "bad_assertion",
  "untrusted_key",
  "too_old",
  "future",
  "replay",
]);

/** A command a page signed, verified and ready to queue: the machine it names, the signed
 *  bytes as they came, what the core read them as, and the queue options the body carried. */
export interface VerifiedSend {
  machine: MachineRow;
  signed: SignedCommand;
  cmd: ControlCommand;
  opts: { expiresInMs?: number; from?: string };
}

/** Read and verify a /send body (CONTROL.md §3, §5): the machine, the signed bytes, the
 *  verifier's verdict against the machine's keys within the receiver's window, then the
 *  second look at what the hello advertised (precheck.ts; a handoff's `reply_to` first).
 *  Throws HttpError with the route's status and the refusal's `code`. Nothing is queued:
 *  `queueSend` does that, so a caller with its own guard (a workflow step's claim,
 *  orchestrate/index.ts) can check it between the two, with no await in between. */
export async function verifySend(d: Pick<UiRouteDeps, "state" | "rpId">, raw: unknown): Promise<VerifiedSend> {
  const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as {
    machineId?: unknown;
    cmd?: unknown;
    csig?: unknown;
    grant?: unknown;
    confirm?: unknown;
    expires_in_s?: unknown;
    from?: unknown;
  };
  if (typeof body.machineId !== "string" || !MACHINE_RE.test(body.machineId))
    throw new HttpError(400, { reason: "bad_request", error: "Which machine?" });
  // The page's own note of where it was sent from (SendBody.from): unsigned, never
  // carried; a session ref or nothing.
  if (body.from !== undefined && (typeof body.from !== "string" || !SESSION_REF.test(body.from)))
    throw new HttpError(400, { reason: "bad_request", error: "from is a session, <harness>:<id>." });
  const m = d.state.machine(body.machineId);
  if (!m) throw new HttpError(404, { reason: "not_found", error: "No such machine." });
  if (typeof body.cmd !== "string")
    throw new HttpError(400, { reason: "bad_request", error: "cmd is the signed command string." });
  const signed: SignedCommand = { cmd: body.cmd };
  if (typeof body.csig === "string") signed.csig = body.csig;
  if (body.grant && typeof body.grant === "object") signed.grant = body.grant as SignedCommand["grant"];
  if (body.confirm && typeof body.confirm === "object") signed.confirm = body.confirm as SignedCommand["confirm"];
  const opts = { machine: m.id, rpId: d.rpId(), trusted: m.keys, now: Date.now(), maxAgeMs: RECEIVER_MAX_AGE_MS };
  // A `pool` command (CONTROL.md §6 `pool`) goes through pool.ts: the core's verdict, held
  // to the fresh confirm some of its actions take. Everything else is the core's word alone.
  const verdict = looksLikePool(signed.cmd)
    ? await verifyPoolCommand(signed, opts)
    : looksLikeSkill(signed.cmd)
      ? await verifySkillCommand(signed, opts)
      : await verifyCommand(signed, opts);
  if (!verdict.ok) throw new HttpError(422, { reason: verdict.why, code: verdict.code });
  // The second look: what this machine's hello advertised (precheck.ts). The same
  // refusal shape, so the sheet shows the reason before anything is queued. A handoff's
  // `reply_to` is looked at here first, then kept from precheck's closed lists.
  const parsed = JSON.parse(signed.cmd) as Record<string, unknown>;
  const refused = replyToProblem(parsed, m) ?? precheck(withoutReplyTo(parsed), m, d.state.files);
  if (refused) throw new HttpError(422, { reason: refused.why, code: refused.code });
  const ttl = typeof body.expires_in_s === "number" && body.expires_in_s > 0 ? body.expires_in_s * 1000 : undefined;
  return {
    machine: m,
    signed,
    cmd: verdict.cmd as unknown as ControlCommand,
    opts: { ...(ttl ? { expiresInMs: ttl } : {}), ...(typeof body.from === "string" ? { from: body.from } : {}) },
  };
}

export { RELAY_FILES, SPACESHEEP_UNAUTHORIZED };

/** A send for a machine paired on spacesheep (remote.ts forwardRemoteSend): its row as the
 *  page reads one, or spacesheep's refusal in the shape the page already reads (422 + code). */
async function forwardSend(
  state: ControlState,
  m: MachineRow,
  body: Record<string, unknown>,
  remoteSend: UiRouteDeps["remoteSend"],
): Promise<Reply> {
  try {
    return { status: 201, json: toActivity(await forwardRemoteSend(state, m, body, remoteSend)) };
  } catch (e) {
    if (e instanceof SendRefused) throw new HttpError(e.status, e.body);
    throw e;
  }
}

/** Queue a verified command for its machine (synchronous): the activity row as the page reads it. */
export function queueSend(state: ControlState, v: VerifiedSend): ControlActivity {
  return toActivity(state.enqueue(v.machine, v.signed, v.cmd, { via: "ui", ...v.opts }));
}

export function registerUiRoutes(router: Router, d: UiRouteDeps): void {
  const { state, base } = d;
  const rpId = d.rpId;
  const takesDevice = d.device;
  const guarded =
    (h: Handler): Handler =>
    (ctx) => {
      if (!d.uiAuth(ctx)) throw new HttpError(401, { reason: "unauthorized" });
      return h(ctx);
    };
  const challenges = new Map<string, number>();

  router.get(
    `${base}/pairings`,
    guarded(
      async (): Promise<Reply> => ({
        status: 200,
        json: {
          pairings: await Promise.all(
            state.pendingPairings().map(({ machine, pairing }) => pairingView(machine, pairing, rpId())),
          ),
        },
      }),
    ),
  );

  router.get(
    `${base}/pair/:code`,
    guarded(async (ctx): Promise<Reply> => {
      const found = CODE_RE.test(ctx.params.code ?? "") ? state.findPairing(ctx.params.code!) : undefined;
      if (!found) throw new HttpError(404, { reason: "not_found" });
      return { status: 200, json: await pairingView(found.machine, found.pairing, rpId()) };
    }),
  );

  // A random challenge for a WebAuthn ceremony that has no deterministic one (making a
  // passkey with navigator.credentials.create()). Remembered five minutes.
  router.get(
    `${base}/challenge`,
    guarded((ctx): Reply => {
      const now = Date.now();
      for (const [c, t] of challenges) if (t < now) challenges.delete(c);
      const challenge = randomBytes(32).toString("base64url");
      challenges.set(challenge, now + CHALLENGE_TTL_MS);
      return {
        status: 200,
        json: {
          challenge,
          rpId: rpId(),
          origin: requestOrigin(ctx),
          expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString(),
        },
      };
    }),
  );

  // CONTROL.md §2 step 2: the person confirmed the digits with a passkey. The proof is
  // the key's assertion over sha256("sessionpipe.pair:" + machine + ":" + code); only a
  // proof that verifies here goes to the daemon, which verifies it again.
  router.post(
    `${base}/pair/:code/approve`,
    guarded(async (ctx): Promise<Reply> => {
      const found = CODE_RE.test(ctx.params.code ?? "") ? state.findPairing(ctx.params.code!) : undefined;
      if (!found) throw new HttpError(404, { reason: "not_found" });
      const { machine, pairing } = found;
      if (pairing.approved || pairing.deliveredAt) throw new HttpError(409, { reason: "already_approved" });
      if (Date.parse(pairing.expiresAt) <= Date.now()) throw new HttpError(410, { reason: "expired" });
      const body = await ctx.json<{ key?: unknown; proof?: unknown; name?: unknown; by?: unknown }>(64 * 1024);
      const str = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;
      const k = readKey(body.key, takesDevice);
      const p = readProof(body.proof, takesDevice);
      if (!k || !p)
        throw new HttpError(400, {
          reason: "bad_request",
          error: `Send { ${keyShape(takesDevice)}, ${proofShape(takesDevice)} }.`,
        });
      if (!(await keyUsable(k)))
        throw new HttpError(422, { reason: "bad_key", detail: "the key is in a shape no machine can use" });
      // A device proof gets here only when this core verifies one (devicekeys.ts).
      const v = await verifyEnrollment({
        machine: machine.id,
        code: pairing.code,
        key: k,
        proof: p as Assertion,
        rpId: rpId(),
      });
      if (!v.ok) throw new HttpError(422, { reason: "bad_proof", detail: v.why });
      const name = str(body.name, 80) ? (body.name as string).trim() : undefined;
      const by = str(body.by, 200) ? (body.by as string) : "sessionpipe-gui";
      state.approvePairing(
        machine,
        pairing,
        { ...k, addedAt: new Date().toISOString(), ...(name ? { name } : {}) },
        p,
        by,
      );
      return { status: 200, json: { ok: true, machineId: machine.id, keyId: k.id, firstPairing: !machine.tokenHash } };
    }),
  );

  // The pairing is dropped: the terminal's next status poll gets 404 and stops.
  router.post(
    `${base}/pair/:code/reject`,
    guarded((ctx): Reply => {
      const found = CODE_RE.test(ctx.params.code ?? "") ? state.findPairing(ctx.params.code!) : undefined;
      if (!found) throw new HttpError(404, { reason: "not_found" });
      state.dropPairing(found.machine, found.pairing);
      return { status: 204 };
    }),
  );

  // CONTROL.md §2, "a trusted device vouches for a new one": a phone made its own passkey
  // and asks to be trusted. Nothing is trusted here: the request only waits for a device
  // the machine already trusts to sign a `key.add` carrying this key (through /send); the
  // machine's `delivered` ack settles it (state.ts).
  router.post(
    `${base}/devices`,
    guarded(async (ctx): Promise<Reply> => {
      const body = await ctx.json<{ key?: unknown; name?: unknown }>(16 * 1024);
      const k = readKey(body.key, takesDevice);
      if (!k)
        throw new HttpError(400, {
          reason: "bad_request",
          error: `Send { ${keyShape(takesDevice)}, name? }: id and spki base64url, alg -7 or -257.`,
        });
      if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > DEVICE_NAME_MAX))
        throw new HttpError(400, {
          reason: "bad_request",
          error: `name is text, at most ${DEVICE_NAME_MAX} characters.`,
        });
      if (!(await keyUsable(k)))
        throw new HttpError(422, { reason: "bad_key", detail: "the key is in a shape no machine can use" });
      const device = deviceLabel(ctx.req.headers["user-agent"]);
      const typed = typeof body.name === "string" ? body.name.trim() : "";
      const d = state.createDeviceRequest({ key: k, name: typed || device, device, fromIp: ctx.remote.ip });
      return { status: 201, json: deviceView(d) };
    }),
  );

  router.get(
    `${base}/devices`,
    guarded((): Reply => ({ status: 200, json: { devices: state.pendingDeviceRequests().map(deviceView) } })),
  );

  // The phone polls this until `added` (or `failed` / `expired`); a rejected request is 404.
  router.get(
    `${base}/devices/:id`,
    guarded((ctx): Reply => {
      const d = state.deviceRequest(ctx.params.id ?? "");
      if (!d) throw new HttpError(404, { reason: "not_found" });
      return { status: 200, json: deviceView(d), headers: { "cache-control": "no-store" } };
    }),
  );

  router.post(
    `${base}/devices/:id/reject`,
    guarded((ctx): Reply => {
      if (!state.dropDeviceRequest(ctx.params.id ?? "")) throw new HttpError(404, { reason: "not_found" });
      return { status: 204 };
    }),
  );

  // CONTROL.md §3, §5: the browser signed `cmd`; the verifier is our early word, against
  // the machine's enrolled keys, the exact bytes, with the receiver's ten-minute window.
  router.post(
    `${base}/send`,
    guarded(async (ctx): Promise<Reply> => {
      const raw = await ctx.json<unknown>(SEND_BODY_MAX);
      const target =
        raw && typeof raw === "object"
          ? state.machine(String((raw as { machineId?: unknown }).machineId ?? ""))
          : undefined;
      if (target?.remote) return forwardSend(state, target, raw as Record<string, unknown>, d.remoteSend);
      const verified = await verifySend({ state, rpId }, raw);
      return { status: 201, json: queueSend(state, verified) };
    }),
  );

  // One file a start or a prompt will carry (CONTROL.md §3.1, HTTP.md §3): the raw bytes,
  // the file's media type as content-type, its name in `?name=`. Held a day under its
  // SHA-256 (files.ts); the answer is the entry the signed command names. Nothing about it
  // is in the text. A file sent as one of the four picture types is held to its own bytes
  // (the composer's pictures come this way): what the agent is told is a PNG is one, and
  // the answer says how many pixels it has. `?machine=` is the machine it is for: one paired
  // on spacesheep fetches it from there, so the bytes go to spacesheep as this account and
  // nothing is held here; every other machine fetches it from here.
  router.post(
    `${base}/files`,
    guarded(async (ctx): Promise<Reply> => {
      const name = (ctx.url.searchParams.get("name") ?? "").normalize("NFC");
      const type = String(ctx.req.headers["content-type"] ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      if (!MEDIA_TYPE_RE.test(type) || type.length > 100)
        throw new HttpError(415, { reason: "unsupported_type", error: "Send the file's media type as content-type." });
      const bytes = await ctx.body(START_FILE_MAX_BYTES);
      if (!bytes.length) throw new HttpError(400, { reason: "empty", error: "The file is empty." });
      const bad = filesProblem([{ name, type, size: bytes.length, sha256: "A".repeat(43) }]);
      if (bad) throw new HttpError(400, { reason: "bad_name", error: bad });
      const picture = type in ATTACHMENT_TYPES ? sniffImage(bytes) : null;
      if (type in ATTACHMENT_TYPES && picture?.type !== type)
        throw new HttpError(415, { reason: "not_an_image", error: "This file isn't the picture its type says." });
      const target = state.machine(ctx.url.searchParams.get("machine") ?? "");
      if (target?.remote) {
        const up = d.remoteUpload;
        const r = await forwardRemoteUpload({ bytes, type, name }, up && ((file) => up(file, target)));
        if (r.status !== 201) throw new HttpError(r.status, r.json);
        if (picture) Object.assign(r.json, { width: picture.width, height: picture.height });
        return { status: 201, json: r.json };
      }
      let held: { sha256: string; size: number };
      try {
        held = state.files.put(bytes, type);
      } catch (e) {
        // Only no room is "full": the store's own cap, or a disk with none left. Any other
        // write the system refused (a folder it cannot write, a read-only disk) is the
        // router's 500, logged with its cause.
        if (e instanceof RangeError && e.message === "full")
          throw new HttpError(507, { reason: "full", error: "Too many files are held here; try again tomorrow." });
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOSPC" || code === "EDQUOT")
          throw new HttpError(507, { reason: "full", error: "The disk this board keeps files on is full." });
        throw e;
      }
      const entry: UploadedFile = { name, type, size: held.size, sha256: held.sha256 };
      if (picture) Object.assign(entry, { width: picture.width, height: picture.height });
      return { status: 201, json: entry };
    }),
  );

  // A picture a message sent from here carried, for the page to draw: while a machine may
  // still fetch it, or the page keeps it (30 days, files.ts). Only the four picture types,
  // drawn as nothing else (a page of its own is a sandbox with nothing to run); the
  // machines' own GET {control}/files/:sha is routes.ts's.
  router.get(
    `${base}/files/:sha`,
    guarded((ctx): Reply | undefined => {
      const f = state.files.picture(ctx.params.sha ?? "");
      if (typeof f === "string") throw new HttpError(404, { reason: f });
      ctx.res.writeHead(200, {
        "content-type": f.type,
        "content-length": String(f.size),
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
      });
      // A file that can't be read once the answer has begun (gone meanwhile, made room
      // from) ends that answer, and nothing else.
      createReadStream(f.path)
        .on("error", () => ctx.res.destroy())
        .pipe(ctx.res);
      return undefined;
    }),
  );

  router.get(
    `${base}/activity`,
    guarded((ctx): Reply => {
      const asked = Number(ctx.url.searchParams.get("limit") ?? 100);
      const limit = Number.isFinite(asked) ? Math.max(1, Math.min(1000, Math.floor(asked))) : 100;
      return { status: 200, json: { activity: state.activity(limit) } };
    }),
  );

  router.get(
    `${base}/machines`,
    guarded(
      (): Reply => ({
        status: 200,
        json: {
          machines: state
            .allMachines()
            .filter(isPaired)
            .map((m) => pairedMachine(m, state.machineControl(m))),
        },
      }),
    ),
  );

  // Local only: the row, its token and its queue go; the machine's next poll gets 401
  // and the daemon says so. Keys are never removed one at a time here (CONTROL.md §2).
  router.post(
    `${base}/machines/:id/forget`,
    guarded((ctx): Reply => {
      const id = ctx.params.id ?? "";
      if (!MACHINE_RE.test(id) || !state.removeMachine(id)) throw new HttpError(404, { reason: "not_found" });
      return { status: 204 };
    }),
  );
}
