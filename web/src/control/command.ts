// SPDX-License-Identifier: Apache-2.0
// Owned by: control-web. A command the way CONTROL.md §3.1 writes it, signed the way §3.2
// signs it (by this page's signer: the passkey and its day key in a browser, the app's
// device key in the native app, signer.ts), sent through POST /api/ui/control/send. The
// string is written once and the signature covers those exact bytes; the server passes it
// on byte for byte.
import {
  type ControlActivity,
  POOL_SESSION,
  type PoolAction,
  type SessionKey,
  SKILLS_SESSION,
  type SkillCommandAction,
  type StartFile,
  type StartPermission,
} from "@shared/api";
import { cleanReason } from "@shared/reason";
import { accountBackend } from "../account/current";
import { noteOwnSend } from "../lib/toasts";
import { ControlError, controlApi, type SendBody, type TrustedKey, UNHEARD_CODE } from "./api";
import { nonce } from "./bytes";
import { remoteHostFor, remoteRpFor } from "./remoteRp";
import { dropGrant, sign, signerKind } from "./signer";

export const COMMAND_TYPE = "sessionpipe.control";
/** The session a `key.add` names: the machine's own key store (CONTROL.md §2). */
export const KEY_STORE_SESSION = "sessionpipe:keys";

export type CommandFields =
  /** `replyTo` (CONTROL.md §3.1 `reply_to`, a handoff): the session on the same machine
   *  the daemon relays the answer into. Inside the signed bytes; only when the machine's
   *  hello said `handoff` (orchestrate/handoff decides). `files`: the pictures sent beside
   *  the message, held by the receiver under their hashes; only when the hello said
   *  `prompt_files` (Attachments.tsx `pictureMode` decides). */
  | { kind: "prompt"; session: string; text: string; files?: StartFile[]; replyTo?: SessionKey }
  | { kind: "permission.answer"; session: string; for: string; decision: "allow" | "deny"; note?: string }
  | { kind: "cancel"; session: string; note?: string }
  /** `files`, `permission` and `model` only when the machine's hello advertised them
   *  (CONTROL.md §2): a daemon that predates a field ignores it. NewSession.tsx decides. */
  | {
      kind: "start";
      session: string;
      text: string;
      cwd: string;
      files?: StartFile[];
      permission?: StartPermission;
      model?: string;
      replyTo?: SessionKey;
    }
  /** A device this browser's passkey vouches for: the machine adds `key` to its store. */
  | { kind: "key.add"; key: TrustedKey; name?: string }
  /** The machine's account pool (DESIGN §2.3), on `POOL_SESSION`: `account` for enable,
   *  disable, remove, refresh and login.complete (there: the pending login id), `order`
   *  for order (every account id), `code` for login.complete (the pasted `code#state`). */
  | { kind: "pool"; action: PoolAction; account?: string; order?: string[]; code?: string }
  /** Agent Skills management (CONTROL.md §6 `skill`), on `SKILLS_SESSION`. */
  | {
      kind: "skill";
      action: SkillCommandAction;
      slug: string;
      harnesses?: string[];
      hash?: string;
      from?: string;
      overwrite?: boolean;
      removeCanonical?: boolean;
      files?: StartFile[];
    };

/** A command's `files` as CONTROL.md §3.1 writes each: its four fields and nothing else an
 *  upload's answer may hold beside them (a picture's pixels, or anything a receiver adds). */
const signedFiles = (files: readonly StartFile[]): StartFile[] =>
  files.map((x) => ({ name: x.name, type: x.type, size: x.size, sha256: x.sha256 }));

/** The command string, fields in the spec's order, no field a kind does not own. */
export function commandString(machine: string, f: CommandFields): string {
  const session =
    f.kind === "key.add"
      ? KEY_STORE_SESSION
      : f.kind === "pool"
        ? POOL_SESSION
        : f.kind === "skill"
          ? SKILLS_SESSION
          : f.session;
  const o: Record<string, unknown> = { v: 1, t: COMMAND_TYPE, machine, kind: f.kind, session };
  switch (f.kind) {
    case "prompt":
      o.text = f.text;
      // Never an empty list: `files` absent is no files, an empty one is malformed.
      if (f.files?.length) o.files = signedFiles(f.files);
      if (f.replyTo) o.reply_to = f.replyTo;
      break;
    case "permission.answer":
      o.for = f.for;
      o.decision = f.decision;
      if (f.note) o.note = f.note;
      break;
    case "cancel":
      if (f.note) o.note = f.note;
      break;
    case "start":
      o.text = f.text;
      o.cwd = f.cwd;
      if (f.files?.length) o.files = signedFiles(f.files);
      if (f.permission) o.permission = f.permission;
      if (f.model) o.model = f.model;
      if (f.replyTo) o.reply_to = f.replyTo;
      break;
    case "key.add":
      // The key whole: a device key's type, store and uv are inside the signed bytes, or
      // the machine would store it as a passkey (CONTROL.md §2).
      o.key =
        f.key.type === "device"
          ? { id: f.key.id, alg: f.key.alg, spki: f.key.spki, type: f.key.type, store: f.key.store, uv: f.key.uv }
          : { id: f.key.id, alg: f.key.alg, spki: f.key.spki };
      if (f.name) o.name = f.name;
      break;
    case "pool":
      o.pool_action = f.action;
      if (f.account) o.pool_account = f.account;
      if (f.order) o.pool_order = [...f.order];
      if (f.code) o.pool_code = f.code;
      break;
    case "skill":
      o.skill_action = f.action;
      o.skill_slug = f.slug;
      if (f.harnesses?.length) o.skill_harnesses = [...f.harnesses];
      if (f.hash) o.skill_hash = f.hash;
      if (f.from) o.skill_from = f.from;
      if (f.overwrite !== undefined) o.skill_overwrite = f.overwrite;
      if (f.removeCanonical !== undefined) o.skill_remove_canonical = f.removeCanonical;
      if (f.files?.length) o.files = signedFiles(f.files);
      break;
  }
  o.nonce = nonce();
  o.iat = Date.now();
  return JSON.stringify(o);
}

export interface SendOptions {
  /** Sign with one confirm over sha256(cmd) (a passkey tap, or Touch ID) instead of the day grant. */
  confirm?: boolean;
  /** Fires right before a prompt, so the page can say what the tap is for. */
  onTap?: () => void;
  /** Sign with the grant already held, never a prompt (signer.ts NoGrantError when none);
   *  a grant the machine refused is dropped, not replaced. The workflows runner's way. */
  noPrompt?: boolean;
  expiresInS?: number;
  /** The session whose page sends it (`SendBody.from`): unsigned, the receiver's own note
   *  on the activity, so the page shows the ask at once while the events are on their way. */
  from?: SessionKey;
}

/** Sign `cmd` for `rp` with the day grant (one passkey tap, or one Touch ID, a day), or with a confirm. */
export async function signCommand(
  rp: string,
  cmd: string,
  o: SendOptions & { fresh?: boolean } = {},
): Promise<Omit<SendBody, "machineId">> {
  return sign(rp, cmd, o);
}

/** The grant did not satisfy the verifier: a fresh tap is worth one more try. */
const GRANT_FAULTS = new Set(["bad_grant", "outside_grant", "bad_csig", "bad_assertion"]);
/** The verifier's `code` on a 422, whichever door answered (ControlError from /send, the
 *  workflow route's error for a step's command); undefined for anything else. */
const faultCode = (e: unknown): string | undefined =>
  e && typeof e === "object" && (e as { status?: unknown }).status === 422 ? (e as { code?: string }).code : undefined;

/** A send the receiver's second look held for a fresh confirm (CONTROL.md §3.2: "a
 *  receiver's second look may ask for one"). spacesheep holds a message to a machine paired
 *  there when its safety check is unsure it is its owner's (server/control/ui.ts
 *  forwardSend), and a confirm skips that check: so nothing here confirms on its own. The
 *  page shows `why` (the receiver's own words) where the person pressed, and `confirm` runs
 *  only from a press on that notice: it builds the command again (same fields, a new nonce
 *  and `iat`), signs it once with a confirm and sends that alone. A caller that may not
 *  prompt never gets one of these: it gets the refusal as `deliver` threw it. */
export class HeldForConfirm<T> extends ControlError {
  constructor(
    held: unknown,
    /** What the receiver said about why, as text. */
    readonly why: string,
    /** What was held: the fields as they were signed, the only ones a confirm sends. */
    readonly fields: CommandFields,
    /** The machine it was for. */
    readonly machineId: string,
    /** Who held it: the host of the spacesheep a machine paired there is reached through
     *  (remoteRp.ts), or null for this receiver itself. */
    readonly from: string | null,
    /** Sign the same send again with one confirm and deliver it; call from a press only. */
    readonly confirm: (o?: Pick<SendOptions, "onTap">) => Promise<T>,
  ) {
    const e = held as { status?: number; reason?: unknown; code?: string; detail?: unknown };
    super(
      e.status ?? 422,
      typeof e.reason === "string" ? e.reason : "confirm_required",
      e.code ?? "confirm_required",
      typeof e.detail === "string" ? e.detail : undefined,
    );
    this.name = "HeldForConfirm";
  }
}

/** The receiver's reason for a hold, cleaned (shared/reason.ts): its detail (spacesheep's
 *  `why`, carried by forwardSend), else its reason. Also for a confirm held again. */
export const heldWhy = (e: unknown): string => {
  const x = (e ?? {}) as { detail?: unknown; reason?: unknown };
  return cleanReason(x.detail) || cleanReason(x.reason);
};

/** Sign one command for `machineId` and hand the signed body to `deliver`: /send for the
 *  page's own commands (sendCommand), the run's PATCH for a workflow step (useRunner.ts),
 *  which queues it only once the server has seen the step is still this tab's. A refusal
 *  of the cached grant drops it and tries once more with a new one; a send the receiver
 *  holds for a confirm is thrown as HeldForConfirm (never confirmed here); any other
 *  refusal is thrown as `deliver` threw it. */
export async function signAndDeliver<T>(
  rp: string,
  machineId: string,
  fields: CommandFields,
  deliver: (body: SendBody) => Promise<T>,
  o: SendOptions = {},
): Promise<T> {
  const cmd = commandString(machineId, fields);
  // A machine paired on spacesheep (remoteRp.ts) takes a signature for that rp id.
  const rpUse = remoteRpFor(machineId) ?? rp;
  const attempt = async (fresh = false): Promise<T> => {
    const signed = await signCommand(rpUse, cmd, { ...o, fresh });
    const body: SendBody = { machineId, ...signed };
    if (o.expiresInS) body.expires_in_s = o.expiresInS;
    if (o.from) body.from = o.from;
    return deliver(body);
  };
  // Held for a confirm: the caller says so and offers one; a send that was a confirm
  // already, or a caller that may not prompt, gets the refusal itself.
  const held = (e: unknown): unknown =>
    !o.confirm && !o.noPrompt && faultCode(e) === "confirm_required"
      ? new HeldForConfirm<T>(e, heldWhy(e), fields, machineId, remoteHostFor(machineId) ?? null, (c = {}) =>
          signAndDeliver(rp, machineId, fields, deliver, { ...o, onTap: c.onTap, confirm: true }),
        )
      : e;
  try {
    return await attempt();
  } catch (e) {
    const code = faultCode(e);
    // A key the machine does not trust is no fault of the grant: nothing is signed again.
    // On a spacesheep account its machines are read again, so the page knows the key list
    // spacesheep checked the send against, and offers nothing else that would be refused.
    const account = code === "untrusted_key" ? accountBackend() : null;
    if (account) void account.machinesNow().catch(() => {});
    if (!o.confirm && code && GRANT_FAULTS.has(code)) {
      await dropGrant(rpUse);
      // A caller that may not prompt (the workflows runner) stops here: the grant is
      // gone, every useGrant on the page reads so, and the page the person is on asks.
      if (o.noPrompt) throw e;
      // The app's signer gets one fresh grant after a refusal (it rate-limits the rest).
      try {
        return await attempt(signerKind() === "device");
      } catch (again) {
        throw held(again);
      }
    }
    throw held(e);
  }
}

/** A send nobody heard the answer to: thrown where a send's row would be returned, with the
 *  id of the row that is followed in its place, so the caller can tell what became of it. */
export class UnheardSend extends ControlError {
  constructor(
    readonly id: string,
    words: string,
  ) {
    super(504, words, UNHEARD_CODE, words);
    this.name = "UnheardSend";
  }
}

/** Build, sign and send one command to `machineId`. A refusal of the cached grant drops
 *  it and tries once more with a new one; a hold is thrown as HeldForConfirm; any other
 *  refusal is thrown as ControlError. */
export function sendCommand(
  rp: string,
  machineId: string,
  fields: CommandFields,
  o: SendOptions = {},
): Promise<ControlActivity> {
  return signAndDeliver(
    rp,
    machineId,
    fields,
    async (body) => {
      const carried = await controlApi.send(body);
      // Nobody heard its answer (a page on a spacesheep account, account/unheard.ts): not
      // sent as far as this caller may say, and never "not sent". The row is followed.
      if (carried.unheard?.state === "asking") throw new UnheardSend(carried.id, carried.detail ?? "");
      noteOwnSend(carried.id);
      return carried;
    },
    o,
  );
}
