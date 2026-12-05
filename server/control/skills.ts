// SPDX-License-Identifier: Apache-2.0
// The `skill` control kind (CONTROL.md §3.1, §6 `skill`): a machine-level command on
// `sessionpipe:skills` that installs, links, unlinks, adopts or removes Agent Skills.
// Verifies the exact transmitted bytes using sessionpipe-core's cryptographic primitives
// (grant + day-key signature, or fresh passkey/device confirm), matching verifyCommand so
// the receiver accepts `skill` commands cleanly alongside older sessionpipe-core releases.
import {
  CMD_MAX,
  COMMAND_TYPE,
  fromB64url,
  NOTE_MAX,
  parseGrant,
  RECEIVER_MAX_AGE_MS,
  type RefusalCode,
  type SignedCommand,
  SKEW_MS,
  sha256,
  type TrustedKey,
  verifyAssertion,
} from "sessionpipe-core/control";
import {
  SKILL_ACTIONS,
  SKILL_HARNESSES_MAX,
  SKILL_HASH_RE,
  SKILL_SLUG_RE,
  SKILLS_SESSION,
  type SkillCommandAction,
} from "../../shared/api.js";
import { HARNESS_RE, MACHINE_RE } from "./parse.js";
import { filesProblem } from "./precheck.js";
import type { SkillCommand } from "./rows.js";

export type { SkillCommand };

export type SkillRefusal = RefusalCode | "confirm_required";
export type SkillParsed = { ok: true; cmd: SkillCommand } | { ok: false; code: SkillRefusal; why: string };
export type SkillVerdict =
  | { ok: true; cmd: SkillCommand; via: "grant" | "confirm"; key: string }
  | { ok: false; code: SkillRefusal; why: string };

export interface SkillVerifyOptions {
  machine: string;
  rpId: string;
  trusted: TrustedKey[];
  now: number;
  maxAgeMs?: number;
}

const NONCE_RE = /^[A-Za-z0-9_-]{22,64}$/;
const COMMON_FIELDS = ["v", "t", "machine", "kind", "session", "nonce", "iat", "note"];
export const SKILL_FIELDS = [
  "skill_action",
  "skill_slug",
  "skill_harnesses",
  "skill_hash",
  "skill_from",
  "skill_overwrite",
  "skill_remove_canonical",
  "files",
] as const;

const enc = new TextEncoder();
const bad = (code: SkillRefusal, why: string): { ok: false; code: SkillRefusal; why: string } => ({
  ok: false,
  code,
  why,
});

export function looksLikeSkill(cmd: unknown): boolean {
  if (typeof cmd !== "string" || !cmd || cmd.length > CMD_MAX) return false;
  try {
    const c = JSON.parse(cmd) as { kind?: unknown } | null;
    return !!c && typeof c === "object" && c.kind === "skill";
  } catch {
    return false;
  }
}

export function parseSkillCommand(str: unknown): SkillParsed {
  if (typeof str !== "string" || !str || str.length > CMD_MAX)
    return bad("malformed", "the command is missing or too long");
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(str);
  } catch {
    return bad("malformed", "the command is not JSON");
  }
  if (!c || typeof c !== "object" || Array.isArray(c)) return bad("malformed", "the command is not an object");
  if (c.v !== 1 || c.t !== COMMAND_TYPE) return bad("not_a_command", "not a sessionpipe control command");
  if (typeof c.machine !== "string" || !MACHINE_RE.test(c.machine)) return bad("malformed", "which machine?");
  if (c.kind !== "skill") return bad("unknown_kind", "the command asks for something unknown");
  if (c.session !== SKILLS_SESSION) return bad("bad_session", `a skill command names ${SKILLS_SESSION}`);
  if (typeof c.nonce !== "string" || !NONCE_RE.test(c.nonce))
    return bad("bad_nonce", "the nonce is missing or malformed");
  if (typeof c.iat !== "number" || !Number.isInteger(c.iat) || c.iat <= 0)
    return bad("malformed", "the command has no signing time");

  const action = c.skill_action;
  if (typeof action !== "string" || !(SKILL_ACTIONS as readonly string[]).includes(action))
    return bad("bad_fields", `skill_action is one of ${SKILL_ACTIONS.join(", ")}`);
  const a = action as SkillCommandAction;

  if (typeof c.skill_slug !== "string" || !SKILL_SLUG_RE.test(c.skill_slug))
    return bad("bad_fields", "a skill slug is 1 to 64 lowercase letters, digits and ._-");

  if (a === "install") {
    if (c.files === undefined) return bad("bad_fields", "install carries a skill bundle in files");
    const why = filesProblem(c.files);
    if (why) return bad("bad_fields", why);
    if ((c.files as unknown[]).length !== 1) return bad("bad_fields", "install carries exactly one skill bundle file");
  } else if (c.files !== undefined) {
    return bad("bad_fields", `${a} carries no files`);
  }

  const hasHarnesses = c.skill_harnesses !== undefined;
  if ((a === "link" || a === "unlink") && !hasHarnesses) return bad("bad_fields", `${a} names at least one harness`);
  if (a === "remove" && hasHarnesses) return bad("bad_fields", "remove carries no harnesses");
  if (hasHarnesses) {
    const h = c.skill_harnesses;
    if (!Array.isArray(h) || h.length < 1 || h.length > SKILL_HARNESSES_MAX)
      return bad("bad_fields", `skill_harnesses is 1 to ${SKILL_HARNESSES_MAX} harnesses`);
    if (!h.every((id) => typeof id === "string" && HARNESS_RE.test(id)))
      return bad("bad_fields", "each harness is a lowercase harness id");
    if (new Set(h).size !== h.length) return bad("bad_fields", "skill_harnesses names each harness once");
  }

  if (c.skill_hash !== undefined) {
    if (a !== "install") return bad("bad_fields", `${a} carries no skill_hash`);
    if (typeof c.skill_hash !== "string" || !SKILL_HASH_RE.test(c.skill_hash))
      return bad("bad_fields", "skill_hash is a 64-character lowercase hex SHA-256");
  }
  if (c.skill_from !== undefined) {
    if (a !== "adopt") return bad("bad_fields", `${a} carries no skill_from`);
    if (typeof c.skill_from !== "string" || !HARNESS_RE.test(c.skill_from))
      return bad("bad_fields", "skill_from is a lowercase harness id");
  }
  if (c.skill_overwrite !== undefined) {
    if (a !== "install" && a !== "link") return bad("bad_fields", `${a} carries no skill_overwrite`);
    if (typeof c.skill_overwrite !== "boolean") return bad("bad_fields", "skill_overwrite is a boolean");
  }
  if (c.skill_remove_canonical !== undefined) {
    if (a !== "remove") return bad("bad_fields", `${a} carries no skill_remove_canonical`);
    if (typeof c.skill_remove_canonical !== "boolean") return bad("bad_fields", "skill_remove_canonical is a boolean");
  }

  for (const k of Object.keys(c)) {
    if (!COMMON_FIELDS.includes(k) && !(SKILL_FIELDS as readonly string[]).includes(k))
      return bad("bad_fields", `the command carries a field its kind doesn't have: ${k.slice(0, 40)}`);
  }
  if (c.note !== undefined && (typeof c.note !== "string" || c.note.length > NOTE_MAX))
    return bad("bad_fields", `a note is text, at most ${NOTE_MAX} characters`);

  return { ok: true, cmd: c as unknown as SkillCommand };
}

async function verifyCsig(cmd: string, csig: unknown, pub: string): Promise<boolean> {
  const sig = fromB64url(csig);
  const spki = fromB64url(pub);
  if (sig?.length !== 64 || !spki) return false;
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      spki as Uint8Array<ArrayBuffer>,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      sig as Uint8Array<ArrayBuffer>,
      enc.encode(cmd),
    );
  } catch {
    return false;
  }
}

export async function verifySkillCommand(
  s: SignedCommand | null | undefined,
  o: SkillVerifyOptions,
): Promise<SkillVerdict> {
  if (!s || typeof s !== "object") return bad("malformed", "nothing to verify");
  const p = parseSkillCommand(s.cmd);
  if (!p.ok) return p;
  const c = p.cmd;
  if (c.machine !== o.machine) return bad("wrong_machine", "the command is for another machine");

  let via: "grant" | "confirm" | null = null;
  let keyId = "";
  let refusal: { code: SkillRefusal; why: string } | null = null;

  if (s.grant && s.csig) {
    const g = parseGrant(s.grant.str, o.rpId);
    if (!g.ok) refusal = { code: "bad_grant", why: g.why };
    else {
      const key = o.trusted.find((k) => k && k.id === s.grant?.cred);
      if (!key) refusal = { code: "untrusted_key", why: "the grant was signed with a key this machine doesn't trust" };
      else {
        const a = await verifyAssertion(await sha256(s.grant.str), s.grant, key, o.rpId, "grant");
        if (!a.ok) refusal = { code: "bad_assertion", why: a.why };
        else if (!(await verifyCsig(s.cmd, s.csig, g.grant.pub)))
          refusal = { code: "bad_csig", why: "the command's signature doesn't verify" };
        else if (c.iat < g.grant.iat - SKEW_MS || c.iat > g.grant.exp)
          refusal = { code: "outside_grant", why: "the command was signed outside its grant's window" };
        else {
          via = "grant";
          keyId = key.id;
        }
      }
    }
  }

  if (!via && s.confirm) {
    const key = o.trusted.find((k) => k && k.id === s.confirm?.cred);
    if (!key) refusal = { code: "untrusted_key", why: "confirmed with a key this machine doesn't trust" };
    else {
      const a = await verifyAssertion(await sha256(s.cmd), s.confirm, key, o.rpId, "confirm");
      if (a.ok) {
        via = "confirm";
        keyId = key.id;
      } else refusal = { code: "bad_assertion", why: a.why };
    }
  }

  if (!via) return refusal ? bad(refusal.code, refusal.why) : bad("unsigned", "the command isn't signed");
  if (c.iat > o.now + SKEW_MS) return bad("future", "the command is dated in the future");
  if (o.now - c.iat > (o.maxAgeMs ?? RECEIVER_MAX_AGE_MS)) return bad("too_old", "the command was signed too long ago");
  return { ok: true, cmd: c, via, key: keyId };
}
