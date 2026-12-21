// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROUTES } from "../../shared/api.js";
import { type Ctx, Router } from "../http/router.js";
import { registerSkills } from "./skills.js";
import {
  adoptLocalSkill,
  discoverLocalSkills,
  inspectLocalSkill,
  installLocalSkillFromDir,
  linkLocalSkill,
  packLocalSkill,
  removeLocalSkill,
  unlinkLocalSkill,
  upsertLocalCollection,
} from "./skillsCore.js";

const tmps: string[] = [];
function makeTmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "sp-gui-skills-ui-"));
  tmps.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeSkill(dir: string, slug: string, opts?: { withScript?: boolean }): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${slug}\ndescription: Desc for ${slug}\n---\nBody.\n`);
  if (opts?.withScript) {
    mkdirSync(path.join(dir, "scripts"), { recursive: true });
    writeFileSync(path.join(dir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
  }
  return dir;
}

function fakeCtx(
  _method: string,
  pathname: string,
  o: { body?: unknown; thisComputer?: boolean } = {},
): { ctx: Ctx; match: ReturnType<Router["match"]> } {
  const url = new URL(`http://127.0.0.1${pathname}`);
  const ctx: Ctx = {
    req: {} as Ctx["req"],
    res: {} as Ctx["res"],
    url,
    params: {},
    remote: { ip: "127.0.0.1", loopback: !!o.thisComputer, forwarded: false, thisComputer: o.thisComputer ?? true },
    body: async () => Buffer.from(JSON.stringify(o.body ?? {})),
    json: async <T = unknown>() => (o.body ?? {}) as T,
    bearer: () => undefined,
    cookies: () => ({}),
  };
  return { ctx, match: null };
}

describe("skillsCore local library", () => {
  it("installs, discovers, inspects, links/unlinks, adopts without clobbering, packs, and manages collections", () => {
    const home = makeTmp();
    const env = { home, env: {} };
    mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
    mkdirSync(path.join(home, ".cursor", "skills"), { recursive: true });

    const src = writeSkill(path.join(home, "src", "writer"), "writer", { withScript: true });
    const afterAdd = installLocalSkillFromDir(src, { ...env, harnesses: ["claude-code"] });
    expect(afterAdd.skills).toHaveLength(1);
    expect(afterAdd.skills[0]?.hasScripts).toBe(true);
    expect(afterAdd.skills[0]?.harnesses).toEqual(["claude-code"]);

    const detail = inspectLocalSkill("writer", env);
    expect(detail?.skillMd).toContain("Desc for writer");
    expect(detail?.files.map((f) => f.path)).toContain("scripts/run.sh");

    const afterLink = linkLocalSkill("writer", ["cursor"], env);
    expect(afterLink.skills[0]?.harnesses).toEqual(["claude-code", "cursor"]);

    const afterUnlink = unlinkLocalSkill("writer", ["cursor"], env);
    expect(afterUnlink.skills[0]?.harnesses).toEqual(["claude-code"]);

    const packed = packLocalSkill("writer", env);
    expect(packed.hasScripts).toBe(true);
    expect(packed.bytes.length).toBeGreaterThan(20);
    expect(packed.hash).toMatch(/^[a-f0-9]{64}$/);

    upsertLocalCollection({ id: "core", name: "Core", source: { kind: "local" }, skills: ["writer"] }, env);
    expect(discoverLocalSkills(env).collections).toHaveLength(1);

    // Unmanaged skill in Claude + conflicting copy in Cursor: adopt preserves Cursor conflict
    writeSkill(path.join(home, ".claude", "skills", "solo"), "solo");
    writeSkill(path.join(home, ".cursor", "skills", "solo"), "solo", { withScript: true });
    const afterAdopt = adoptLocalSkill("solo", { ...env, fromHarness: "claude-code" });
    const solo = afterAdopt.skills.find((s) => s.slug === "solo")!;
    expect(solo.source).toBe("managed");
    expect(solo.links.find((l) => l.harness === "cursor")?.status).toBe("conflict");

    const afterRm = removeLocalSkill("writer", { ...env, removeCanonical: true });
    expect(afterRm.skills.find((s) => s.slug === "writer")).toBeUndefined();
  });
});

// Symlinks need extra rights on Windows, so these run on macOS and Linux only.
describe.skipIf(process.platform === "win32")("skillsCore symlink loops", () => {
  function homeWithLoop(link: string, target: string) {
    const home = makeTmp();
    const canon = path.join(home, ".agents", "skills");
    writeSkill(path.join(canon, "good"), "good");
    const loop = writeSkill(path.join(canon, "loop"), "loop");
    mkdirSync(path.dirname(path.join(loop, link)), { recursive: true });
    symlinkSync(target, path.join(loop, link), "dir");
    return { env: { home, env: {} }, loop };
  }

  it.each([
    ["a link to the skill folder itself", "a", "."],
    ["a link to its own parent folder", "sub/up", ".."],
  ])("lists the other skills and reports %s as a problem", (_label, link, target) => {
    const { env } = homeWithLoop(link, target);
    const snap = discoverLocalSkills(env);
    expect(snap.skills.map((s) => s.slug).sort()).toEqual(["good", "loop"]);
    expect(snap.skills.find((s) => s.slug === "good")?.problems).toEqual([]);
    expect(snap.skills.find((s) => s.slug === "loop")?.problems).toEqual([`symlink loop "${link}"`]);
    expect(inspectLocalSkill("loop", env)?.files.map((f) => f.path)).toEqual(["SKILL.md"]);
    expect(() => packLocalSkill("loop", env)).toThrow(/symlink loop/);
  });

  it("follows a long chain of folder links that never loops", () => {
    const { env, loop } = homeWithLoop("d0/next", "../d1");
    for (let i = 1; i <= 40; i++) mkdirSync(path.join(loop, `d${i}`));
    for (let i = 1; i < 40; i++) symlinkSync(`../d${i + 1}`, path.join(loop, `d${i}`, "next"), "dir");
    writeFileSync(path.join(loop, "d40", "end.md"), "end\n");
    const skill = discoverLocalSkills(env).skills.find((s) => s.slug === "loop");
    expect(skill?.problems).toEqual([]);
    const files = inspectLocalSkill("loop", env)?.files.map((f) => f.path) ?? [];
    expect(files).toContain(`d0/${"next/".repeat(40)}end.md`);
  });

  it("catches a loop whose link spells the folder in another case", (ctx) => {
    const { env, loop } = homeWithLoop("sub/x", "../SUB");
    writeFileSync(path.join(loop, "sub", "f.md"), "f\n");
    if (!existsSync(path.join(loop, "SUB"))) ctx.skip(); // case-sensitive disk: the link is just broken
    expect(discoverLocalSkills(env).skills.find((s) => s.slug === "loop")?.problems).toEqual([`symlink loop "sub/x"`]);
    expect(inspectLocalSkill("loop", env)?.files.map((f) => f.path)).toEqual(["SKILL.md", "sub/f.md"]);
  });

  it("still follows a link to a sibling folder inside the skill", () => {
    const { env, loop } = homeWithLoop("alias", "refs");
    mkdirSync(path.join(loop, "refs"));
    writeFileSync(path.join(loop, "refs", "note.md"), "note\n");
    const snap = discoverLocalSkills(env);
    const skill = snap.skills.find((s) => s.slug === "loop");
    expect(skill?.problems).toEqual([]);
    expect(inspectLocalSkill("loop", env)?.files.map((f) => f.path)).toEqual([
      "alias/note.md",
      "refs/note.md",
      "SKILL.md",
    ]);
  });
});

describe("registerSkills HTTP routes", () => {
  async function invoke(
    router: Router,
    method: string,
    pathname: string,
    o: { body?: unknown; thisComputer?: boolean } = {},
  ) {
    const m = router.match(method, pathname);
    expect(m).not.toBeNull();
    const { ctx } = fakeCtx(method, pathname, o);
    ctx.params = m!.params;
    return (await m!.handler(ctx))!;
  }

  it("enforces loopback-only for local mutations and supports full demo mode lifecycle", async () => {
    const home = makeTmp();
    let demo = false;
    const router = new Router();
    registerSkills(router, (h) => h, {
      demo: () => demo,
      putFile: (bytes) => ({ sha256: "B".repeat(43), size: bytes.length }),
      env: { home, env: {} },
    });

    // Remote browser gets available:false on GET and 403 on mutations
    const remoteGet = await invoke(router, "GET", ROUTES.ui.skills, { thisComputer: false });
    expect(remoteGet.status).toBe(200);
    expect((remoteGet.json as { available: boolean }).available).toBe(false);

    const remoteMut = await invoke(router, "POST", `${ROUTES.ui.skills}/link`, {
      thisComputer: false,
      body: { slug: "writer", harnesses: ["claude-code"] },
    });
    expect(remoteMut.status).toBe(403);

    // Demo mode serves interactive fixtures even from non-loopback
    demo = true;
    const demoGet = await invoke(router, "GET", ROUTES.ui.skills, { thisComputer: false });
    expect(demoGet.status).toBe(200);
    const snap = demoGet.json as { demo: boolean; skills: { slug: string }[]; collections: { id: string }[] };
    expect(snap.demo).toBe(true);
    expect(snap.skills.length).toBeGreaterThanOrEqual(6);
    expect(snap.collections.length).toBeGreaterThanOrEqual(3);

    const detail = await invoke(router, "GET", `${ROUTES.ui.skills}/code-review`);
    expect(detail.status).toBe(200);
    expect((detail.json as { skillMd: string }).skillMd).toContain("Code Review");

    const packed = await invoke(router, "POST", `${ROUTES.ui.skills}/pack`, { body: { slug: "release-checklist" } });
    expect(packed.status).toBe(200);
    expect((packed.json as { hasScripts: boolean }).hasScripts).toBe(true);

    const adopted = await invoke(router, "POST", `${ROUTES.ui.skills}/adopt`, { body: { slug: "pr-summary" } });
    expect(adopted.status).toBe(200);

    const created = await invoke(router, "POST", `${ROUTES.ui.skills}/collections`, {
      body: { id: "my-pack", name: "My Pack", skills: ["code-review"] },
    });
    expect(created.status).toBe(200);

    const deleted = await invoke(router, "DELETE", `${ROUTES.ui.skills}/collections/my-pack`);
    expect(deleted.status).toBe(200);
  });
});
