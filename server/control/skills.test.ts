// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SKILLS_SESSION } from "../../shared/api.js";
import { FileStore } from "./files.js";
import { parseHello, parseSkills } from "./parse.js";
import { precheck } from "./precheck.js";
import { looksLikeSkill, parseSkillCommand, verifySkillCommand } from "./skills.js";
import { signCommand, TestDayKey, TestPasskey } from "./testkeys.js";

const MACHINE = "m_skillbox0000000001";
const RP = "localhost";
const HASH = "a".repeat(64);
const BUNDLE = { name: "writer.tar.gz", type: "application/gzip", size: 256, sha256: "A".repeat(43) };
const NONCE = "n".repeat(22);

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function skillStr(fields: Record<string, unknown>): string {
  return JSON.stringify({
    v: 1,
    t: "sessionpipe.control",
    machine: MACHINE,
    kind: "skill",
    session: SKILLS_SESSION,
    nonce: NONCE,
    iat: 1_790_000_000_000,
    ...fields,
  });
}

describe("hello.skills parsing", () => {
  it("parses valid skills inventory and drops malformed items cleanly", () => {
    expect(parseSkills(null)).toBeNull();
    expect(parseSkills({ items: "bad", harnesses: [] })).toBeNull();
    const parsed = parseSkills({
      harnesses: ["claude-code", "codex", "BAD!", "claude-code"],
      items: [
        {
          slug: "code-review",
          name: "Code Review",
          hash: HASH,
          harnesses: ["claude-code", "codex"],
          source: "managed",
          has_scripts: true,
          collections: ["core", "BAD"],
        },
        { slug: "BadSlug", name: "x", hash: HASH, harnesses: [], source: "managed" },
        { slug: "code-review", name: "Dup", hash: HASH, harnesses: [], source: "managed" },
        { slug: "bad-hash", name: "x", hash: "short", harnesses: [], source: "managed" },
        { slug: "bad-source", name: "x", hash: HASH, harnesses: [], source: "unknown" },
      ],
    });
    expect(parsed).toEqual({
      harnesses: ["claude-code", "codex"],
      items: [
        {
          slug: "code-review",
          name: "Code Review",
          hash: HASH,
          harnesses: ["claude-code", "codex"],
          source: "managed",
          hasScripts: true,
          collections: ["core"],
        },
      ],
    });

    const hello = parseHello({
      name: "box",
      harnesses: ["claude-code"],
      modes: ["turn"],
      keys: [],
      version: "0.20.0",
      skills: { harnesses: ["claude-code"], items: [] },
    });
    expect(hello?.skills).toEqual({ harnesses: ["claude-code"], items: [] });
  });
});

describe("skill command parsing, verification, and precheck", () => {
  it("identifies and validates all skill actions and rejects malformed fields", () => {
    expect(looksLikeSkill(skillStr({ skill_action: "remove", skill_slug: "writer" }))).toBe(true);
    expect(looksLikeSkill(JSON.stringify({ kind: "pool" }))).toBe(false);
    expect(looksLikeSkill("not json")).toBe(false);

    expect(
      parseSkillCommand(
        skillStr({
          skill_action: "install",
          skill_slug: "writer",
          files: [BUNDLE],
          skill_hash: HASH,
          skill_harnesses: ["claude-code"],
          skill_overwrite: true,
        }),
      ).ok,
    ).toBe(true);
    expect(
      parseSkillCommand(skillStr({ skill_action: "link", skill_slug: "writer", skill_harnesses: ["claude-code"] })).ok,
    ).toBe(true);
    expect(
      parseSkillCommand(skillStr({ skill_action: "unlink", skill_slug: "writer", skill_harnesses: ["claude-code"] }))
        .ok,
    ).toBe(true);
    expect(
      parseSkillCommand(skillStr({ skill_action: "adopt", skill_slug: "writer", skill_from: "claude-code" })).ok,
    ).toBe(true);
    expect(
      parseSkillCommand(skillStr({ skill_action: "remove", skill_slug: "writer", skill_remove_canonical: true })).ok,
    ).toBe(true);

    expect(parseSkillCommand(skillStr({ skill_action: "install", skill_slug: "writer" }))).toMatchObject({
      ok: false,
      code: "bad_fields",
    });
    expect(parseSkillCommand(skillStr({ skill_action: "link", skill_slug: "writer" }))).toMatchObject({
      ok: false,
      code: "bad_fields",
    });
    expect(
      parseSkillCommand(skillStr({ skill_action: "remove", skill_slug: "writer", files: [BUNDLE] })),
    ).toMatchObject({ ok: false, code: "bad_fields" });
    expect(parseSkillCommand(skillStr({ skill_action: "remove", skill_slug: "writer", extra_field: 1 }))).toMatchObject(
      { ok: false, code: "bad_fields" },
    );
  });

  it("verifies signed skill commands via grant and fresh confirm", async () => {
    const pk = await TestPasskey.create({ rpId: RP, origin: `https://${RP}` });
    const day = await TestDayKey.create();
    const now = Date.now();
    const cmd = skillStr({ skill_action: "remove", skill_slug: "writer", iat: now });

    const viaGrant = await signCommand(pk, day, cmd);
    const v1 = await verifySkillCommand(viaGrant, { machine: MACHINE, rpId: RP, trusted: [pk.key], now });
    expect(v1).toMatchObject({ ok: true, via: "grant" });

    const viaConfirm = await signCommand(pk, day, cmd, { confirm: true });
    const v2 = await verifySkillCommand(viaConfirm, { machine: MACHINE, rpId: RP, trusted: [pk.key], now });
    expect(v2).toMatchObject({ ok: true, via: "confirm" });

    const unsigned = await verifySkillCommand({ cmd }, { machine: MACHINE, rpId: RP, trusted: [pk.key], now });
    expect(unsigned).toMatchObject({ ok: false, code: "unsigned" });
  });

  it("prechecks skills support and held bundle files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sp-gui-skills-files-"));
    tmps.push(dir);
    const files = new FileStore(dir);
    const stored = files.put(Buffer.from("fake-tar-gz"), "application/gzip");
    const heldBundle = { name: "writer.tar.gz", type: "application/gzip", size: stored.size, sha256: stored.sha256 };

    const installCmd = JSON.parse(
      skillStr({ skill_action: "install", skill_slug: "writer", files: [heldBundle] }),
    ) as Record<string, unknown>;
    expect(precheck(installCmd, {}, files)).toMatchObject({ code: "skills_unsupported" });
    expect(precheck(installCmd, { skills: { items: [], harnesses: ["claude-code"] } }, files)).toBeNull();

    const missingCmd = JSON.parse(
      skillStr({ skill_action: "install", skill_slug: "writer", files: [BUNDLE] }),
    ) as Record<string, unknown>;
    expect(precheck(missingCmd, { skills: { items: [], harnesses: ["claude-code"] } }, files)).toMatchObject({
      code: "file",
    });
  });
});
