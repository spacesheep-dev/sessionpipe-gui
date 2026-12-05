// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. Local Agent Skills routes under `/api/ui/skills/*`:
// strictly loopback-only (`ctx.remote.thisComputer`) for real filesystem operations;
// serves an interactive in-memory demo library when demo mode is active.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type LocalSkill,
  type LocalSkillDetail,
  type LocalSkillsSnapshot,
  ROUTES,
  SKILL_HARNESS_IDS,
  type SkillCollection,
  type SkillHarnessId,
  type StartFile,
} from "../../shared/api.js";
import type { Handler, Reply, Router } from "../http/router.js";
import {
  adoptLocalSkill,
  deleteLocalCollection,
  discoverLocalSkills,
  inspectLocalSkill,
  installLocalSkillFromDir,
  isSkillHarnessId,
  isValidSlug,
  linkLocalSkill,
  packLocalSkill,
  removeLocalSkill,
  type SkillsEnv,
  syncLocalGitCollection,
  unlinkLocalSkill,
  upsertLocalCollection,
} from "./skillsCore.js";

export interface SkillsRouteDeps {
  demo: () => boolean;
  /** Deposits a packed `.tar.gz` skill bundle into the receiver's FileStore so a signed
   *  `skill.install` command can reference it immediately via `files`. */
  putFile: (bytes: Buffer, mediaType: string) => { sha256: string; size: number };
  /** Optional environment override for tests. */
  env?: SkillsEnv;
}

/** Deterministic demo hashes shared with `server/demo/machine.ts` so the multi-machine
 *  matrix shows realistic synced, drifted, missing, and script-bearing skills. */
export const DEMO_SKILL_HASHES = {
  "code-review": "1111111111111111111111111111111111111111111111111111111111111111",
  "release-checklist": "2222222222222222222222222222222222222222222222222222222222222222",
  "design-critique": "3333333333333333333333333333333333333333333333333333333333333333",
  "sql-optimizer": "4444444444444444444444444444444444444444444444444444444444444444",
  "sql-optimizer-old": "4444444444444444444444444444444444444444444444444444444444440000",
  "incident-triage": "5555555555555555555555555555555555555555555555555555555555555555",
  "pr-summary": "6666666666666666666666666666666666666666666666666666666666666666",
} as const;

interface DemoEntry {
  skill: LocalSkill;
  skillMd: string;
  files: { path: string; size: number; executable: boolean }[];
}

function makeDemoState(): { collections: SkillCollection[]; entries: Map<string, DemoEntry> } {
  const collections: SkillCollection[] = [
    {
      id: "core-engineering",
      name: "Core Engineering",
      description: "Everyday review, SQL, and release workflows shared across every Mac.",
      color: "blue",
      source: {
        kind: "git",
        repo: "https://github.com/acme/agent-skills.git",
        ref: "main",
        subpath: "skills",
        commit: "a4e91c0b2234f8e1a9d0b1c2d3e4f5061728394a",
        lastSyncedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      },
      skills: ["code-review", "release-checklist", "sql-optimizer"],
      defaultHarnesses: ["claude-code", "codex", "gemini-cli", "antigravity"],
    },
    {
      id: "design-craft",
      name: "Design & QA",
      description: "Visual hierarchy, layout polish, and accessibility review skills.",
      color: "purple",
      source: { kind: "local" },
      skills: ["design-critique"],
      defaultHarnesses: ["claude-code", "codex", "cursor"],
    },
    {
      id: "ops-runbooks",
      name: "Ops & On-Call",
      description: "Incident triage checklists and safe read-only diagnostic helpers.",
      color: "amber",
      source: { kind: "local" },
      skills: ["incident-triage"],
      defaultHarnesses: ["claude-code", "antigravity"],
    },
  ];

  const items: DemoEntry[] = [
    {
      skill: {
        slug: "code-review",
        name: "Code Review",
        description: "Structured diff audit checking security boundaries, edge cases, and test coverage before merge.",
        hash: DEMO_SKILL_HASHES["code-review"],
        source: "managed",
        canonicalPath: "~/.agents/skills/code-review",
        hasScripts: false,
        hasReferences: true,
        hasAssets: false,
        fileCount: 2,
        totalBytes: 2480,
        harnesses: ["claude-code", "codex", "gemini-cli", "antigravity", "cursor"],
        links: [
          {
            harness: "claude-code",
            status: "linked",
            path: "~/.claude/skills/code-review",
            target: "~/.agents/skills/code-review",
            hash: DEMO_SKILL_HASHES["code-review"],
          },
          {
            harness: "codex",
            status: "native",
            path: "~/.agents/skills/code-review",
            hash: DEMO_SKILL_HASHES["code-review"],
          },
          {
            harness: "gemini-cli",
            status: "linked",
            path: "~/.gemini/skills/code-review",
            target: "~/.agents/skills/code-review",
            hash: DEMO_SKILL_HASHES["code-review"],
          },
          {
            harness: "antigravity",
            status: "native",
            path: "~/.agents/skills/code-review",
            hash: DEMO_SKILL_HASHES["code-review"],
          },
          {
            harness: "cursor",
            status: "linked",
            path: "~/.cursor/skills/code-review",
            target: "~/.agents/skills/code-review",
            hash: DEMO_SKILL_HASHES["code-review"],
          },
        ],
        collections: ["core-engineering"],
        problems: [],
      },
      skillMd: `---\nname: Code Review\ndescription: Structured diff audit checking security boundaries, edge cases, and test coverage before merge.\n---\n\n# Code Review\n\nWhen reviewing a pull request or local diff:\n\n1. Verify every external boundary validates input strictly.\n2. Check error paths for partial state writes or leaked handles.\n3. Confirm new behaviour has deterministic unit coverage.\n4. Summarize blocking issues separately from style nits.\n`,
      files: [
        { path: "SKILL.md", size: 420, executable: false },
        { path: "references/security-checklist.md", size: 2060, executable: false },
      ],
    },
    {
      skill: {
        slug: "release-checklist",
        name: "Release Checklist",
        description:
          "Verifies version bumps, changelog entries, signing keys, and clean tags before cutting a release.",
        hash: DEMO_SKILL_HASHES["release-checklist"],
        source: "managed",
        canonicalPath: "~/.agents/skills/release-checklist",
        hasScripts: true,
        hasReferences: false,
        hasAssets: false,
        fileCount: 2,
        totalBytes: 1840,
        harnesses: ["claude-code", "codex", "antigravity"],
        links: [
          {
            harness: "claude-code",
            status: "linked",
            path: "~/.claude/skills/release-checklist",
            target: "~/.agents/skills/release-checklist",
            hash: DEMO_SKILL_HASHES["release-checklist"],
          },
          {
            harness: "codex",
            status: "native",
            path: "~/.agents/skills/release-checklist",
            hash: DEMO_SKILL_HASHES["release-checklist"],
          },
          {
            harness: "antigravity",
            status: "native",
            path: "~/.agents/skills/release-checklist",
            hash: DEMO_SKILL_HASHES["release-checklist"],
          },
        ],
        collections: ["core-engineering"],
        problems: [],
      },
      skillMd: `---\nname: Release Checklist\ndescription: Verifies version bumps, changelog entries, signing keys, and clean tags before cutting a release.\n---\n\n# Release Checklist\n\nRun \`scripts/verify-release.sh\` before tagging:\n\n- Confirm \`package.json\`, lockfile, and native manifests share the same version.\n- Ensure \`CHANGELOG.md\` has a dated section for the target version.\n- Verify CI is green on \`main\`.\n`,
      files: [
        { path: "SKILL.md", size: 390, executable: false },
        { path: "scripts/verify-release.sh", size: 1450, executable: true },
      ],
    },
    {
      skill: {
        slug: "design-critique",
        name: "Design Critique",
        description:
          "Evaluates optical alignment, spacing rhythm, contrast, and responsive hierarchy across desktop and mobile.",
        hash: DEMO_SKILL_HASHES["design-critique"],
        source: "symlink",
        canonicalPath: "~/.agents/skills/design-critique",
        linkedTarget: "~/code/design-skills/design-critique",
        hasScripts: false,
        hasReferences: true,
        hasAssets: true,
        fileCount: 3,
        totalBytes: 4120,
        harnesses: ["claude-code", "codex", "antigravity", "cursor"],
        links: [
          {
            harness: "claude-code",
            status: "linked",
            path: "~/.claude/skills/design-critique",
            target: "~/.agents/skills/design-critique",
            hash: DEMO_SKILL_HASHES["design-critique"],
          },
          {
            harness: "codex",
            status: "native",
            path: "~/.agents/skills/design-critique",
            hash: DEMO_SKILL_HASHES["design-critique"],
          },
          {
            harness: "antigravity",
            status: "native",
            path: "~/.agents/skills/design-critique",
            hash: DEMO_SKILL_HASHES["design-critique"],
          },
          {
            harness: "cursor",
            status: "linked",
            path: "~/.cursor/skills/design-critique",
            target: "~/.agents/skills/design-critique",
            hash: DEMO_SKILL_HASHES["design-critique"],
          },
        ],
        collections: ["design-craft"],
        problems: [],
      },
      skillMd: `---\nname: Design Critique\ndescription: Evaluates optical alignment, spacing rhythm, contrast, and responsive hierarchy across desktop and mobile.\n---\n\n# Design Critique\n\nAudit screenshots at 1440px, 1024px, and 390px viewports:\n\n- Check button padding and icon optical stroke consistency.\n- Ensure no overlapping controls, clipped badges, or double scrollbars.\n- Confirm WCAG AA contrast in both dark and light themes.\n`,
      files: [
        { path: "SKILL.md", size: 460, executable: false },
        { path: "references/tokens.md", size: 1920, executable: false },
        { path: "assets/grid-overlay.svg", size: 1740, executable: false },
      ],
    },
    {
      skill: {
        slug: "sql-optimizer",
        name: "SQL Optimizer",
        description:
          "Inspects EXPLAIN ANALYZE plans to catch sequential scans, bad join orders, and missing composite indexes.",
        hash: DEMO_SKILL_HASHES["sql-optimizer"],
        source: "managed",
        canonicalPath: "~/.agents/skills/sql-optimizer",
        hasScripts: false,
        hasReferences: true,
        hasAssets: false,
        fileCount: 2,
        totalBytes: 3190,
        harnesses: ["claude-code", "codex", "gemini-cli", "antigravity"],
        links: [
          {
            harness: "claude-code",
            status: "linked",
            path: "~/.claude/skills/sql-optimizer",
            target: "~/.agents/skills/sql-optimizer",
            hash: DEMO_SKILL_HASHES["sql-optimizer"],
          },
          {
            harness: "codex",
            status: "native",
            path: "~/.agents/skills/sql-optimizer",
            hash: DEMO_SKILL_HASHES["sql-optimizer"],
          },
          {
            harness: "gemini-cli",
            status: "conflict",
            path: "~/.gemini/skills/sql-optimizer",
            hash: DEMO_SKILL_HASHES["sql-optimizer-old"],
          },
          {
            harness: "antigravity",
            status: "native",
            path: "~/.agents/skills/sql-optimizer",
            hash: DEMO_SKILL_HASHES["sql-optimizer"],
          },
        ],
        collections: ["core-engineering"],
        problems: [],
      },
      skillMd: `---\nname: SQL Optimizer\ndescription: Inspects EXPLAIN ANALYZE plans to catch sequential scans, bad join orders, and missing composite indexes.\n---\n\n# SQL Optimizer\n\n1. Always start with \`EXPLAIN (ANALYZE, BUFFERS)\`.\n2. Look for high shared buffer reads and row estimation drift.\n3. Propose minimal covering indexes before rewriting queries.\n`,
      files: [
        { path: "SKILL.md", size: 370, executable: false },
        { path: "references/postgres-patterns.md", size: 2820, executable: false },
      ],
    },
    {
      skill: {
        slug: "incident-triage",
        name: "Incident Triage",
        description: "Step-by-step triage runbook for latency spikes, elevated 5xx rates, and stuck background queues.",
        hash: DEMO_SKILL_HASHES["incident-triage"],
        source: "managed",
        canonicalPath: "~/.agents/skills/incident-triage",
        hasScripts: true,
        hasReferences: false,
        hasAssets: false,
        fileCount: 2,
        totalBytes: 2260,
        harnesses: ["claude-code", "codex", "antigravity"],
        links: [
          {
            harness: "claude-code",
            status: "linked",
            path: "~/.claude/skills/incident-triage",
            target: "~/.agents/skills/incident-triage",
            hash: DEMO_SKILL_HASHES["incident-triage"],
          },
          {
            harness: "codex",
            status: "native",
            path: "~/.agents/skills/incident-triage",
            hash: DEMO_SKILL_HASHES["incident-triage"],
          },
          {
            harness: "antigravity",
            status: "native",
            path: "~/.agents/skills/incident-triage",
            hash: DEMO_SKILL_HASHES["incident-triage"],
          },
        ],
        collections: ["ops-runbooks"],
        problems: [],
      },
      skillMd: `---\nname: Incident Triage\ndescription: Step-by-step triage runbook for latency spikes, elevated 5xx rates, and stuck background queues.\n---\n\n# Incident Triage\n\n- Confirm blast radius and recent deploys first.\n- Capture read-only metrics with \`scripts/collect-health.sh\` before restarting services.\n- Document timeline and mitigation steps.\n`,
      files: [
        { path: "SKILL.md", size: 360, executable: false },
        { path: "scripts/collect-health.sh", size: 1900, executable: true },
      ],
    },
    {
      skill: {
        slug: "pr-summary",
        name: "PR Summary",
        description: "Writes crisp, scannable pull request descriptions with verification steps and risk notes.",
        hash: DEMO_SKILL_HASHES["pr-summary"],
        source: "discovered",
        hasScripts: false,
        hasReferences: false,
        hasAssets: false,
        fileCount: 1,
        totalBytes: 410,
        harnesses: ["claude-code"],
        links: [
          {
            harness: "claude-code",
            status: "unmanaged",
            path: "~/.claude/skills/pr-summary",
            hash: DEMO_SKILL_HASHES["pr-summary"],
          },
        ],
        collections: [],
        problems: [],
      },
      skillMd: `---\nname: PR Summary\ndescription: Writes crisp, scannable pull request descriptions with verification steps and risk notes.\n---\n\n# PR Summary\n\nDraft a concise summary with What Changed, Why, and Verification bullets.\n`,
      files: [{ path: "SKILL.md", size: 410, executable: false }],
    },
  ];

  return { collections, entries: new Map(items.map((e) => [e.skill.slug, e])) };
}

function demoSnapshot(state: { collections: SkillCollection[]; entries: Map<string, DemoEntry> }): LocalSkillsSnapshot {
  const skills = [...state.entries.values()]
    .map((e) => ({
      ...e.skill,
      collections: state.collections.filter((c) => c.skills.includes(e.skill.slug)).map((c) => c.id),
    }))
    .sort((a, b) => a.slug.localeCompare(b.slug, "en"));
  return {
    dir: "~/.agents/skills",
    available: true,
    demo: true,
    detectedHarnesses: [...SKILL_HARNESS_IDS],
    skills,
    collections: state.collections,
  };
}

function parseHarnessList(raw: unknown): SkillHarnessId[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) return null;
  if (!raw.every(isSkillHarnessId)) return null;
  return [...new Set(raw)];
}

export function registerSkills(router: Router, guard: (h: Handler) => Handler, deps: SkillsRouteDeps): void {
  const base = ROUTES.ui.skills;
  const demoState = makeDemoState();
  const isDemo = () => deps.demo();

  const localOrDemo = (h: Handler): Handler =>
    guard((ctx) => {
      if (!isDemo() && !ctx.remote.thisComputer) {
        return {
          status: 403,
          json: {
            reason: "local_only",
            error: "Local skills library actions are only available from this computer.",
          },
        };
      }
      return h(ctx);
    });

  // GET /api/ui/skills
  router.get(
    base,
    guard((ctx): Reply => {
      if (isDemo()) return { status: 200, json: demoSnapshot(demoState) };
      if (!ctx.remote.thisComputer) {
        return {
          status: 200,
          json: {
            dir: "",
            available: false,
            detectedHarnesses: [],
            skills: [],
            collections: [],
          } satisfies LocalSkillsSnapshot,
        };
      }
      return { status: 200, json: discoverLocalSkills(deps.env) };
    }),
  );

  // GET /api/ui/skills/:slug
  router.get(
    `${base}/:slug`,
    localOrDemo((ctx): Reply => {
      const slug = ctx.params.slug ?? "";
      if (!isValidSlug(slug)) return { status: 400, json: { reason: "bad_request", error: "Invalid skill slug." } };
      if (isDemo()) {
        const entry = demoState.entries.get(slug);
        if (!entry) return { status: 404, json: { reason: "not_found", error: `Skill "${slug}" not found.` } };
        const detail: LocalSkillDetail = {
          skill: {
            ...entry.skill,
            collections: demoState.collections.filter((c) => c.skills.includes(slug)).map((c) => c.id),
          },
          skillMd: entry.skillMd,
          files: entry.files,
        };
        return { status: 200, json: detail };
      }
      const detail = inspectLocalSkill(slug, deps.env);
      if (!detail) return { status: 404, json: { reason: "not_found", error: `Skill "${slug}" not found.` } };
      return { status: 200, json: detail };
    }),
  );

  // POST /api/ui/skills/link
  router.post(
    `${base}/link`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const slug = typeof body?.slug === "string" ? body.slug : "";
      const harnesses = parseHarnessList(body?.harnesses);
      if (!isValidSlug(slug) || !harnesses) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a valid slug and harnesses list." } };
      }
      if (isDemo()) {
        const entry = demoState.entries.get(slug);
        if (!entry) return { status: 404, json: { reason: "not_found", error: `Skill "${slug}" not found.` } };
        for (const h of harnesses) {
          entry.skill.links = entry.skill.links.filter((l) => l.harness !== h);
          entry.skill.links.push({
            harness: h,
            status: h === "codex" || h === "antigravity" ? "native" : "linked",
            path: h === "codex" || h === "antigravity" ? `~/.agents/skills/${slug}` : `~/.${h}/skills/${slug}`,
            ...(h === "codex" || h === "antigravity" ? {} : { target: `~/.agents/skills/${slug}` }),
            hash: entry.skill.hash,
          });
          if (!entry.skill.harnesses.includes(h)) entry.skill.harnesses.push(h);
        }
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        return {
          status: 200,
          json: linkLocalSkill(slug, harnesses, { ...deps.env, force: body?.force === true }),
        };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/unlink
  router.post(
    `${base}/unlink`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const slug = typeof body?.slug === "string" ? body.slug : "";
      const harnesses = parseHarnessList(body?.harnesses);
      if (!isValidSlug(slug) || !harnesses) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a valid slug and harnesses list." } };
      }
      if (isDemo()) {
        const entry = demoState.entries.get(slug);
        if (!entry) return { status: 404, json: { reason: "not_found", error: `Skill "${slug}" not found.` } };
        for (const h of harnesses) {
          if (h === "codex" || h === "antigravity") continue;
          entry.skill.links = entry.skill.links.filter((l) => l.harness !== h);
          entry.skill.harnesses = entry.skill.harnesses.filter((x) => x !== h);
        }
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        return { status: 200, json: unlinkLocalSkill(slug, harnesses, deps.env) };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/adopt
  router.post(
    `${base}/adopt`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const slug = typeof body?.slug === "string" ? body.slug : "";
      if (!isValidSlug(slug)) return { status: 400, json: { reason: "bad_request", error: "Invalid skill slug." } };
      const fromHarness = isSkillHarnessId(body?.fromHarness) ? body.fromHarness : undefined;
      const harnesses = body?.harnesses !== undefined ? (parseHarnessList(body.harnesses) ?? undefined) : undefined;
      const collectionId =
        typeof body?.collectionId === "string" && isValidSlug(body.collectionId) ? body.collectionId : undefined;
      if (isDemo()) {
        const entry = demoState.entries.get(slug);
        if (!entry) return { status: 404, json: { reason: "not_found", error: `Skill "${slug}" not found.` } };
        entry.skill.source = "managed";
        entry.skill.canonicalPath = `~/.agents/skills/${slug}`;
        const targets = harnesses ?? [...SKILL_HARNESS_IDS];
        entry.skill.harnesses = [...targets];
        entry.skill.links = targets.map((h) => ({
          harness: h,
          status: h === "codex" || h === "antigravity" ? "native" : "linked",
          path: h === "codex" || h === "antigravity" ? `~/.agents/skills/${slug}` : `~/.${h}/skills/${slug}`,
          hash: entry.skill.hash,
        }));
        if (collectionId) {
          const col = demoState.collections.find((c) => c.id === collectionId);
          if (col && !col.skills.includes(slug)) col.skills.push(slug);
        }
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        return {
          status: 200,
          json: adoptLocalSkill(slug, {
            ...deps.env,
            ...(fromHarness ? { fromHarness } : {}),
            ...(harnesses ? { harnesses } : {}),
            ...(collectionId ? { collectionId } : {}),
            force: body?.force === true,
          }),
        };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/add (local folder OR Git repo)
  router.post(
    `${base}/add`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const source = typeof body?.source === "string" ? body.source.trim() : "";
      if (!source || source.length > 512) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a local path or Git repository." } };
      }
      const harnesses = body?.harnesses !== undefined ? (parseHarnessList(body.harnesses) ?? undefined) : undefined;
      const collectionId =
        typeof body?.collectionId === "string" && isValidSlug(body.collectionId) ? body.collectionId : undefined;
      if (isDemo()) {
        const slugBase =
          source
            .split(/[/:]/)
            .pop()
            ?.replace(/\.git$/i, "")
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-") || "imported-skill";
        const slug = isValidSlug(slugBase) ? slugBase : "imported-skill";
        const hash = "7777777777777777777777777777777777777777777777777777777777777777";
        const targets = harnesses ?? ["claude-code", "codex", "antigravity"];
        demoState.entries.set(slug, {
          skill: {
            slug,
            name: slug,
            description: `Imported from ${source}`,
            hash,
            source: "managed",
            canonicalPath: `~/.agents/skills/${slug}`,
            hasScripts: false,
            hasReferences: false,
            hasAssets: false,
            fileCount: 1,
            totalBytes: 240,
            harnesses: [...targets],
            links: targets.map((h) => ({
              harness: h,
              status: h === "codex" || h === "antigravity" ? "native" : "linked",
              path: `~/.agents/skills/${slug}`,
              hash,
            })),
            collections: collectionId ? [collectionId] : [],
            problems: [],
          },
          skillMd: `---\nname: ${slug}\ndescription: Imported from ${source}\n---\n\n# ${slug}\n\nImported into the local skills library.\n`,
          files: [{ path: "SKILL.md", size: 240, executable: false }],
        });
        if (collectionId) {
          const col = demoState.collections.find((c) => c.id === collectionId);
          if (col && !col.skills.includes(slug)) col.skills.push(slug);
        }
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        const homeDir = deps.env?.home ?? os.homedir();
        const expandedSource =
          source === "~"
            ? homeDir
            : source.startsWith("~/") || source.startsWith("~\\")
              ? path.join(homeDir, source.slice(2))
              : source;
        const isLocal = existsSync(path.resolve(expandedSource)) && !source.endsWith(".git");
        if (isLocal) {
          const slug = typeof body?.slug === "string" && isValidSlug(body.slug) ? body.slug : undefined;
          return {
            status: 200,
            json: installLocalSkillFromDir(expandedSource, {
              ...deps.env,
              ...(slug ? { slug } : {}),
              ...(harnesses ? { harnesses } : {}),
              ...(collectionId ? { collectionId } : {}),
              linkOnly: body?.linkOnly === true,
              overwrite: body?.overwrite === true,
              forceHarnesses: body?.forceHarnesses === true,
            }),
          };
        }
        const ref = typeof body?.ref === "string" && body.ref.trim() ? body.ref.trim() : undefined;
        const subpath = typeof body?.subpath === "string" && body.subpath.trim() ? body.subpath.trim() : undefined;
        const collectionName =
          typeof body?.collectionName === "string" && body.collectionName.trim()
            ? body.collectionName.trim()
            : undefined;
        const res = syncLocalGitCollection(source, {
          ...deps.env,
          ...(ref ? { ref } : {}),
          ...(subpath ? { subpath } : {}),
          ...(collectionId ? { collectionId } : {}),
          ...(collectionName ? { collectionName } : {}),
          ...(harnesses ? { harnesses } : {}),
          ...(body?.overwrite === true ? { overwrite: true } : {}),
        });
        return { status: 200, json: res.snapshot };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/remove
  router.post(
    `${base}/remove`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const slug = typeof body?.slug === "string" ? body.slug : "";
      if (!isValidSlug(slug)) return { status: 400, json: { reason: "bad_request", error: "Invalid skill slug." } };
      if (isDemo()) {
        if (body?.removeCanonical === true) {
          demoState.entries.delete(slug);
          for (const c of demoState.collections) c.skills = c.skills.filter((s) => s !== slug);
        } else {
          const entry = demoState.entries.get(slug);
          if (entry) {
            entry.skill.links = entry.skill.links.filter((l) => l.status === "native");
            entry.skill.harnesses = entry.skill.links.map((l) => l.harness);
          }
        }
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        return {
          status: 200,
          json: removeLocalSkill(slug, {
            ...deps.env,
            removeCanonical: body?.removeCanonical === true,
            force: body?.force === true,
          }),
        };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/pack — pack local skill `.tar.gz` and stage in FileStore for remote push
  router.post(
    `${base}/pack`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const slug = typeof body?.slug === "string" ? body.slug : "";
      if (!isValidSlug(slug)) return { status: 400, json: { reason: "bad_request", error: "Invalid skill slug." } };
      if (isDemo()) {
        const entry = demoState.entries.get(slug);
        if (!entry) return { status: 404, json: { reason: "not_found", error: `Skill "${slug}" not found.` } };
        const fakeBytes = Buffer.from(entry.skillMd, "utf8");
        const stored = deps.putFile(fakeBytes, "application/gzip");
        const file: StartFile = {
          name: `${slug}.tar.gz`,
          type: "application/gzip",
          size: stored.size,
          sha256: stored.sha256,
        };
        return {
          status: 200,
          json: { file, hash: entry.skill.hash, hasScripts: entry.skill.hasScripts, fileCount: entry.files.length },
        };
      }
      try {
        const packed = packLocalSkill(slug, deps.env);
        const stored = deps.putFile(packed.bytes, "application/gzip");
        const file: StartFile = {
          name: `${slug}.tar.gz`,
          type: "application/gzip",
          size: stored.size,
          sha256: stored.sha256,
        };
        return {
          status: 200,
          json: { file, hash: packed.hash, hasScripts: packed.hasScripts, fileCount: packed.fileCount },
        };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/collections — create or update a collection
  router.post(
    `${base}/collections`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const body = (await ctx.json()) as Record<string, unknown> | null;
      const id = typeof body?.id === "string" ? body.id.trim().toLowerCase() : "";
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!isValidSlug(id) || !name) {
        return { status: 400, json: { reason: "bad_request", error: "Provide a valid collection id and name." } };
      }
      const skills = Array.isArray(body?.skills)
        ? body.skills.filter((s): s is string => typeof s === "string" && isValidSlug(s))
        : [];
      const defaultHarnesses =
        body?.defaultHarnesses !== undefined ? (parseHarnessList(body.defaultHarnesses) ?? undefined) : undefined;
      const description =
        typeof body?.description === "string" && body.description.trim()
          ? body.description.trim().slice(0, 240)
          : undefined;
      const color = typeof body?.color === "string" && body.color.trim() ? body.color.trim().slice(0, 24) : undefined;

      const existing = (isDemo() ? demoState.collections : discoverLocalSkills(deps.env).collections).find(
        (c) => c.id === id,
      );
      const col: SkillCollection = {
        id,
        name: name.slice(0, 80),
        ...(description ? { description } : existing?.description ? { description: existing.description } : {}),
        ...(color ? { color } : existing?.color ? { color: existing.color } : {}),
        source: existing?.source ?? { kind: "local" },
        skills: [...new Set(skills)],
        ...(defaultHarnesses
          ? { defaultHarnesses }
          : existing?.defaultHarnesses
            ? { defaultHarnesses: existing.defaultHarnesses }
            : {}),
      };
      if (isDemo()) {
        const idx = demoState.collections.findIndex((c) => c.id === id);
        if (idx >= 0) demoState.collections[idx] = col;
        else demoState.collections.push(col);
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        return { status: 200, json: upsertLocalCollection(col, deps.env) };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // DELETE /api/ui/skills/collections/:id
  router.add(
    "DELETE",
    `${base}/collections/:id`,
    localOrDemo((ctx): Reply => {
      const id = ctx.params.id ?? "";
      if (!isValidSlug(id)) return { status: 400, json: { reason: "bad_request", error: "Invalid collection id." } };
      if (isDemo()) {
        const before = demoState.collections.length;
        demoState.collections = demoState.collections.filter((c) => c.id !== id);
        if (demoState.collections.length === before) {
          return { status: 404, json: { reason: "not_found", error: `Collection "${id}" not found.` } };
        }
        return { status: 200, json: demoSnapshot(demoState) };
      }
      try {
        return { status: 200, json: deleteLocalCollection(id, deps.env) };
      } catch (e) {
        return { status: 404, json: { reason: "not_found", error: (e as Error).message } };
      }
    }),
  );

  // POST /api/ui/skills/collections/:id/sync
  router.post(
    `${base}/collections/:id/sync`,
    localOrDemo(async (ctx): Promise<Reply> => {
      const id = ctx.params.id ?? "";
      if (!isValidSlug(id)) return { status: 400, json: { reason: "bad_request", error: "Invalid collection id." } };
      const body = (await ctx.json().catch(() => null)) as Record<string, unknown> | null;
      if (isDemo()) {
        const col = demoState.collections.find((c) => c.id === id);
        if (col?.source.kind !== "git") {
          return { status: 404, json: { reason: "not_found", error: `Git collection "${id}" not found.` } };
        }
        col.source.lastSyncedAt = new Date().toISOString();
        return { status: 200, json: demoSnapshot(demoState) };
      }
      const col = discoverLocalSkills(deps.env).collections.find((c) => c.id === id);
      if (col?.source.kind !== "git") {
        return { status: 404, json: { reason: "not_found", error: `Git collection "${id}" not found.` } };
      }
      try {
        const res = syncLocalGitCollection(col.source.repo, {
          ...deps.env,
          collectionId: col.id,
          collectionName: col.name,
          ...(col.source.ref ? { ref: col.source.ref } : {}),
          ...(col.source.subpath ? { subpath: col.source.subpath } : {}),
          ...(col.defaultHarnesses ? { harnesses: col.defaultHarnesses } : {}),
          ...(body?.overwrite === true ? { overwrite: true } : {}),
        });
        return { status: 200, json: res.snapshot };
      } catch (e) {
        return { status: 400, json: { reason: "skill_error", error: (e as Error).message } };
      }
    }),
  );

  // Reset helper for demo transitions (kept internal via closure if demo is toggled off/on)
  void demoState;
}
