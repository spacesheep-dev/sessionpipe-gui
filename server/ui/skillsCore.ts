// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. Local Agent Skills library reader/writer compatible with
// `sessionpipe-skills` (~/.agents/skills/<slug>/ and ~/.config/sessionpipe/skills.json),
// plus pure-TS POSIX ustar `.tar.gz` bundle packing and Git collection sync.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  type LocalSkill,
  type LocalSkillDetail,
  type LocalSkillsSnapshot,
  SKILL_HARNESS_IDS,
  SKILL_SLUG_RE,
  type SkillCollection,
  type SkillFileEntry,
  type SkillHarnessId,
  type SkillLinkStatus,
  type SkillSource,
} from "../../shared/api.js";

export interface SkillsEnv {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  skillsDir?: string;
  stateFile?: string;
}

const IGNORED_NAMES = new Set([".git", ".DS_Store", "Thumbs.db", "node_modules", "__pycache__"]);
const MAX_FILES = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;
const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const UNSAFE_PROBLEM_RE = /^(?:symlink |broken symlink|unsafe file path|unsupported file type|exceeds |file )/;

interface ManagedSkillRecord {
  slug: string;
  source: "managed" | "symlink";
  linkedTarget?: string;
  collectionId?: string;
  installedAt: string;
  updatedAt: string;
  hash: string;
  managedCopies?: Partial<Record<SkillHarnessId, string>>;
}

interface SkillsStateFile {
  v: 1;
  collections: SkillCollection[];
  skills: Record<string, ManagedSkillRecord>;
}

interface ScannedFile {
  path: string;
  bytes: Uint8Array;
  size: number;
  executable: boolean;
}

interface HarnessTarget {
  id: SkillHarnessId;
  homeDir: string;
  skillsDir: string;
  readsCanonicalNatively: boolean;
}

export function isSkillHarnessId(v: unknown): v is SkillHarnessId {
  return typeof v === "string" && (SKILL_HARNESS_IDS as readonly string[]).includes(v);
}

export function isValidSlug(slug: string): boolean {
  return SKILL_SLUG_RE.test(slug);
}

function resolveHome(opts?: SkillsEnv): string {
  return opts?.home ?? os.homedir();
}

export function canonicalSkillsDir(opts?: SkillsEnv): string {
  if (opts?.skillsDir) return path.resolve(opts.skillsDir);
  const envDir = (opts?.env ?? process.env).SESSIONPIPE_SKILLS_DIR;
  if (envDir) return path.resolve(envDir);
  return path.join(resolveHome(opts), ".agents", "skills");
}

export function skillsStateFile(opts?: SkillsEnv): string {
  if (opts?.stateFile) return path.resolve(opts.stateFile);
  const env = opts?.env ?? process.env;
  if (env.SESSIONPIPE_SKILLS_STATE) return path.resolve(env.SESSIONPIPE_SKILLS_STATE);
  const home = resolveHome(opts);
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "sessionpipe", "skills.json");
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(xdg, "sessionpipe", "skills.json");
}

function harnessTargets(opts?: SkillsEnv): HarnessTarget[] {
  const home = resolveHome(opts);
  return [
    {
      id: "claude-code",
      homeDir: path.join(home, ".claude"),
      skillsDir: path.join(home, ".claude", "skills"),
      readsCanonicalNatively: false,
    },
    {
      id: "codex",
      homeDir: path.join(home, ".codex"),
      skillsDir: path.join(home, ".codex", "skills"),
      readsCanonicalNatively: true,
    },
    {
      id: "gemini-cli",
      homeDir: path.join(home, ".gemini"),
      skillsDir: path.join(home, ".gemini", "skills"),
      readsCanonicalNatively: false,
    },
    {
      id: "antigravity",
      homeDir: path.join(home, ".gemini", "antigravity-cli"),
      skillsDir: path.join(home, ".gemini", "antigravity-cli", "skills"),
      readsCanonicalNatively: true,
    },
    {
      id: "cursor",
      homeDir: path.join(home, ".cursor"),
      skillsDir: path.join(home, ".cursor", "skills"),
      readsCanonicalNatively: false,
    },
  ];
}

export function detectedHarnesses(opts?: SkillsEnv): SkillHarnessId[] {
  return harnessTargets(opts)
    .filter((t) => existsSync(t.homeDir) || existsSync(t.skillsDir))
    .map((t) => t.id);
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

// The OS's own spelling of a real path (case as stored on disk), for comparing folders.
// Falls back to the plain real path where the native call fails (some Windows virtual drives).
function folderKey(realPath: string): string {
  try {
    return realpathSync.native(realPath);
  } catch {
    return realPath;
  }
}

function readSymlinkTarget(p: string): string | null {
  try {
    if (!lstatSync(p).isSymbolicLink()) return null;
    return path.resolve(path.dirname(p), readlinkSync(p));
  } catch {
    return null;
  }
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.startsWith("\\") || rel.includes("\\") || rel.includes("\0")) return false;
  if (Buffer.byteLength(rel, "utf8") > 512) return false;
  for (const part of rel.split("/")) {
    if (!part || part === "." || part === "..") return false;
  }
  return true;
}

function parseFrontmatter(content: string): { name?: string; description?: string; body: string } {
  const norm = content.replace(/\r\n/g, "\n");
  if (!norm.startsWith("---\n")) return { body: norm };
  const closeIdx = norm.indexOf("\n---", 3);
  if (closeIdx < 0) return { body: norm };
  const lines = norm.slice(4, closeIdx).split("\n");
  const body = norm.slice(closeIdx + 4).replace(/^\n/, "");
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#") || line.startsWith(" ") || line.startsWith("\t")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let val = line.slice(colon + 1).trim();
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      const block: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1]!.startsWith(" ") || lines[i + 1]!.trim() === "")) {
        i++;
        block.push(lines[i]!.replace(/^ {1,4}/, ""));
      }
      val = (val.startsWith(">") ? block.join(" ") : block.join("\n")).trim();
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), body };
}

function hashSkillFiles(files: readonly ScannedFile[]): string {
  const h = createHash("sha256");
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path, "en"));
  for (const f of sorted) {
    h.update(f.path);
    h.update("\0");
    h.update(f.executable ? "1" : "0");
    h.update("\0");
    h.update(f.bytes);
    h.update("\0");
  }
  return h.digest("hex");
}

function scanSkillDir(
  dir: string,
  slug: string,
): {
  meta: {
    name: string;
    description: string;
    hash: string;
    hasScripts: boolean;
    hasReferences: boolean;
    hasAssets: boolean;
    fileCount: number;
    totalBytes: number;
    skillMd: string;
  } | null;
  files: ScannedFile[];
  problems: string[];
} {
  const problems: string[] = [];
  if (!isValidSlug(slug)) problems.push(`invalid skill slug "${slug}"`);
  let rootReal: string;
  try {
    rootReal = realpathSync(dir);
    if (!statSync(rootReal).isDirectory()) return { meta: null, files: [], problems: ["not a directory"] };
  } catch {
    return { meta: null, files: [], problems: ["cannot read skill directory"] };
  }

  const files: ScannedFile[] = [];
  let totalBytes = 0;

  const addFile = (absPath: string, relPath: string, mode: number): void => {
    if (files.length >= MAX_FILES) {
      problems.push(`exceeds maximum file count (${MAX_FILES})`);
      return;
    }
    const bytes = readFileSync(absPath);
    if (bytes.length > MAX_FILE_BYTES) {
      problems.push(`file "${relPath}" exceeds 5 MiB`);
      return;
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      problems.push("exceeds maximum total skill size");
      return;
    }
    files.push({ path: relPath, bytes, size: bytes.length, executable: (mode & 0o111) !== 0 });
  };

  // The walk reads each folder through its real path, so a chain of folder links never
  // builds a path the OS refuses (ELOOP). `onPath` holds the folders on the current descent,
  // keyed by the OS's own spelling (`folderKey`, so `../SUB` and `../sub` match on
  // a case-insensitive disk); a link back to one of them (`a -> .`, `sub/up -> ..`) is
  // reported instead of followed.
  const walk = (realDir: string, key: string, prefix: string, onPath: ReadonlySet<string>): void => {
    const entries = readdirSync(realDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const e of entries) {
      if (IGNORED_NAMES.has(e.name)) continue;
      const absPath = path.join(realDir, e.name);
      const relPath = prefix ? `${prefix}/${e.name}` : e.name;
      if (!isSafeRelPath(relPath)) {
        problems.push(`unsafe file path "${relPath}"`);
        continue;
      }
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink()) {
        const targetReal = safeRealpath(absPath);
        if (!targetReal) {
          problems.push(`broken symlink "${relPath}"`);
          continue;
        }
        if (!isInsideRoot(rootReal, targetReal)) {
          problems.push(`symlink escapes skill directory: "${relPath}"`);
          continue;
        }
        const st = statSync(targetReal);
        if (st.isDirectory()) {
          const targetKey = folderKey(targetReal);
          if (onPath.has(targetKey)) problems.push(`symlink loop "${relPath}"`);
          else walk(targetReal, targetKey, relPath, new Set([...onPath, targetKey]));
        } else addFile(targetReal, relPath, st.mode);
        continue;
      }
      if (lst.isDirectory()) {
        const childKey = path.join(key, e.name);
        walk(absPath, childKey, relPath, new Set([...onPath, childKey]));
      } else if (lst.isFile()) addFile(absPath, relPath, lst.mode);
      else problems.push(`unsupported file type "${relPath}"`);
    }
  };
  const rootKey = folderKey(rootReal);
  walk(rootReal, rootKey, "", new Set([rootKey]));

  const skillMdFile = files.find((f) => f.path === "SKILL.md") ?? files.find((f) => f.path === "skill.md");
  if (!skillMdFile) {
    problems.push("missing SKILL.md");
    return { meta: null, files, problems };
  }
  const skillMd = Buffer.from(skillMdFile.bytes).toString("utf8");
  const fm = parseFrontmatter(skillMd);
  const firstLine =
    fm.body
      .split("\n")
      .find((l) => l.trim().length > 0)
      ?.trim() ?? "";
  const description = (fm.description ?? firstLine).slice(0, 1024);

  return {
    meta: {
      name: (fm.name ?? slug).slice(0, 128),
      description,
      hash: hashSkillFiles(files),
      hasScripts: files.some((f) => {
        if (f.executable) return true;
        const lower = f.path.toLowerCase();
        return !(lower === "skill.md" || lower.startsWith("references/") || lower.startsWith("assets/"));
      }),
      hasReferences: files.some((f) => f.path.startsWith("references/")),
      hasAssets: files.some((f) => f.path.startsWith("assets/")),
      fileCount: files.length,
      totalBytes,
      skillMd,
    },
    files,
    problems,
  };
}

function readState(opts?: SkillsEnv): SkillsStateFile {
  const file = skillsStateFile(opts);
  if (!existsSync(file)) return { v: 1, collections: [], skills: {} };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SkillsStateFile>;
    if (raw?.v === 1 && Array.isArray(raw.collections) && raw.skills && typeof raw.skills === "object") {
      return { v: 1, collections: raw.collections, skills: raw.skills };
    }
  } catch {
    // ignore corrupt state
  }
  return { v: 1, collections: [], skills: {} };
}

function writeState(state: SkillsStateFile, opts?: SkillsEnv): void {
  const file = skillsStateFile(opts);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function listDirSlugs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && e.name !== "synced" && isValidSlug(e.name))
      .filter((e) => {
        if (e.isDirectory()) return true;
        if (e.isSymbolicLink()) {
          const r = safeRealpath(path.join(dir, e.name));
          return !!r && existsSync(r) && statSync(r).isDirectory();
        }
        return false;
      })
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, "en"));
  } catch {
    return [];
  }
}

function listClaudeSynced(skillsDir: string): { slug: string; dir: string }[] {
  const syncedRoot = path.join(skillsDir, "synced");
  if (!existsSync(syncedRoot)) return [];
  const out: { slug: string; dir: string }[] = [];
  try {
    for (const bucket of readdirSync(syncedRoot, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const bPath = path.join(syncedRoot, bucket.name);
      for (const entry of readdirSync(bPath, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isValidSlug(entry.name)) continue;
        const skillDir = path.join(bPath, entry.name);
        if (existsSync(path.join(skillDir, "SKILL.md")) || existsSync(path.join(skillDir, "skill.md"))) {
          out.push({ slug: entry.name, dir: skillDir });
        }
      }
    }
  } catch {
    return [];
  }
  return out;
}

export function discoverLocalSkills(opts?: SkillsEnv): LocalSkillsSnapshot {
  const canonDir = canonicalSkillsDir(opts);
  const state = readState(opts);
  const targets = harnessTargets(opts);
  const defaultCanon = path.join(resolveHome(opts), ".agents", "skills");
  const isDefaultCanon = path.resolve(canonDir) === path.resolve(defaultCanon);
  const collectionsFor = (slug: string): string[] =>
    state.collections.filter((c) => c.skills.includes(slug)).map((c) => c.id);

  const bySlug = new Map<string, LocalSkill>();

  for (const slug of listDirSlugs(canonDir)) {
    const abs = path.join(canonDir, slug);
    const scanned = scanSkillDir(abs, slug);
    if (!scanned.meta) continue;
    const symTarget = readSymlinkTarget(abs);
    bySlug.set(slug, {
      slug,
      name: scanned.meta.name,
      description: scanned.meta.description,
      hash: scanned.meta.hash,
      source: symTarget ? "symlink" : "managed",
      canonicalPath: abs,
      ...(symTarget ? { linkedTarget: symTarget } : {}),
      hasScripts: scanned.meta.hasScripts,
      hasReferences: scanned.meta.hasReferences,
      hasAssets: scanned.meta.hasAssets,
      fileCount: scanned.meta.fileCount,
      totalBytes: scanned.meta.totalBytes,
      harnesses: [],
      links: [],
      collections: collectionsFor(slug),
      problems: scanned.problems,
    });
  }

  for (const target of targets) {
    const installed = existsSync(target.homeDir) || existsSync(target.skillsDir);
    for (const slug of listDirSlugs(target.skillsDir)) {
      const entryPath = path.join(target.skillsDir, slug);
      const scanned = scanSkillDir(entryPath, slug);
      if (!scanned.meta) continue;
      const symTarget = readSymlinkTarget(entryPath);
      const entryReal = safeRealpath(entryPath);
      const existing = bySlug.get(slug);

      if (existing?.canonicalPath) {
        const canonReal = safeRealpath(existing.canonicalPath);
        const rec = state.skills[slug];
        let status: SkillLinkStatus["status"];
        if (symTarget && canonReal && entryReal === canonReal) status = "linked";
        else if (rec?.managedCopies?.[target.id] === scanned.meta.hash) status = "copied";
        else if (scanned.meta.hash === existing.hash) status = "unmanaged";
        else status = "conflict";
        existing.links.push({
          harness: target.id,
          status,
          path: entryPath,
          ...(symTarget ? { target: symTarget } : {}),
          hash: scanned.meta.hash,
        });
        existing.harnesses.push(target.id);
      } else if (existing) {
        existing.links.push({
          harness: target.id,
          status: scanned.meta.hash === existing.hash ? "unmanaged" : "conflict",
          path: entryPath,
          ...(symTarget ? { target: symTarget } : {}),
          hash: scanned.meta.hash,
        });
        existing.harnesses.push(target.id);
      } else {
        bySlug.set(slug, {
          slug,
          name: scanned.meta.name,
          description: scanned.meta.description,
          hash: scanned.meta.hash,
          source: (symTarget ? "symlink" : "discovered") as SkillSource,
          ...(symTarget ? { linkedTarget: symTarget } : {}),
          hasScripts: scanned.meta.hasScripts,
          hasReferences: scanned.meta.hasReferences,
          hasAssets: scanned.meta.hasAssets,
          fileCount: scanned.meta.fileCount,
          totalBytes: scanned.meta.totalBytes,
          harnesses: [target.id],
          links: [
            {
              harness: target.id,
              status: "unmanaged",
              path: entryPath,
              ...(symTarget ? { target: symTarget } : {}),
              hash: scanned.meta.hash,
            },
          ],
          collections: collectionsFor(slug),
          problems: scanned.problems,
        });
      }
    }

    if (isDefaultCanon && target.readsCanonicalNatively && installed) {
      for (const skill of bySlug.values()) {
        if (!skill.canonicalPath || skill.links.some((l) => l.harness === target.id)) continue;
        skill.links.push({ harness: target.id, status: "native", path: skill.canonicalPath, hash: skill.hash });
        skill.harnesses.push(target.id);
      }
    }

    if (target.id === "claude-code") {
      for (const synced of listClaudeSynced(target.skillsDir)) {
        if (bySlug.has(synced.slug)) continue;
        const scanned = scanSkillDir(synced.dir, synced.slug);
        if (!scanned.meta) continue;
        bySlug.set(synced.slug, {
          slug: synced.slug,
          name: scanned.meta.name,
          description: scanned.meta.description,
          hash: scanned.meta.hash,
          source: "claude-synced",
          hasScripts: scanned.meta.hasScripts,
          hasReferences: scanned.meta.hasReferences,
          hasAssets: scanned.meta.hasAssets,
          fileCount: scanned.meta.fileCount,
          totalBytes: scanned.meta.totalBytes,
          harnesses: ["claude-code"],
          links: [{ harness: "claude-code", status: "unmanaged", path: synced.dir, hash: scanned.meta.hash }],
          collections: collectionsFor(synced.slug),
          problems: scanned.problems,
        });
      }
    }
  }

  return {
    dir: canonDir,
    available: true,
    detectedHarnesses: detectedHarnesses(opts),
    skills: [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug, "en")),
    collections: state.collections,
  };
}

export function inspectLocalSkill(slug: string, opts?: SkillsEnv): LocalSkillDetail | null {
  if (!isValidSlug(slug)) return null;
  const snap = discoverLocalSkills(opts);
  const skill = snap.skills.find((s) => s.slug === slug);
  if (!skill) return null;
  const dir = skill.canonicalPath ?? skill.links[0]?.path;
  if (!dir) return null;
  const scanned = scanSkillDir(dir, slug);
  if (!scanned.meta) return null;
  const files: SkillFileEntry[] = scanned.files.map((f) => ({
    path: f.path,
    size: f.size,
    executable: f.executable,
  }));
  return { skill, skillMd: scanned.meta.skillMd, files };
}

function projectToHarness(canonPath: string, destPath: string, platform: NodeJS.Platform): "linked" | "copied" {
  mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    symlinkSync(canonPath, destPath, platform === "win32" ? "junction" : "dir");
    return "linked";
  } catch {
    cpSync(canonPath, destPath, { recursive: true });
    return "copied";
  }
}

function writeValidatedFiles(files: readonly ScannedFile[], dest: string): void {
  mkdirSync(path.dirname(dest), { recursive: true });
  const stage = `${dest}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  mkdirSync(stage, { recursive: true });
  for (const f of files) {
    const target = path.join(stage, ...f.path.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, f.bytes);
    if (f.executable) chmodSync(target, 0o755);
  }
  rmSync(dest, { recursive: true, force: true });
  renameSync(stage, dest);
}

function ensureRecord(
  state: SkillsStateFile,
  slug: string,
  source: "managed" | "symlink",
  hash: string,
  extra?: { linkedTarget?: string; collectionId?: string },
): ManagedSkillRecord {
  const now = new Date().toISOString();
  const prev = state.skills[slug];
  const rec: ManagedSkillRecord = {
    slug,
    source,
    hash,
    installedAt: prev?.installedAt ?? now,
    updatedAt: now,
    ...(extra?.linkedTarget ? { linkedTarget: extra.linkedTarget } : {}),
    ...(extra?.collectionId
      ? { collectionId: extra.collectionId }
      : prev?.collectionId
        ? { collectionId: prev.collectionId }
        : {}),
    ...(prev?.managedCopies ? { managedCopies: prev.managedCopies } : {}),
  };
  state.skills[slug] = rec;
  return rec;
}

export function linkLocalSkill(
  slug: string,
  harnesses: readonly SkillHarnessId[],
  opts?: SkillsEnv & { force?: boolean },
): LocalSkillsSnapshot {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const canonDir = canonicalSkillsDir(opts);
  const canonPath = path.join(canonDir, slug);
  const scanned = scanSkillDir(canonPath, slug);
  if (!scanned.meta) throw new Error(`skill "${slug}" is not in ${canonDir}`);

  const targets = harnessTargets(opts);
  const state = readState(opts);
  const rec = ensureRecord(state, slug, readSymlinkTarget(canonPath) ? "symlink" : "managed", scanned.meta.hash);
  const platform = opts?.platform ?? process.platform;
  const canonReal = nativeRealpath(canonPath);
  const defaultCanon = path.join(resolveHome(opts), ".agents", "skills");
  const isDefaultCanon = path.resolve(canonDir) === path.resolve(defaultCanon);

  for (const h of harnesses) {
    const target = targets.find((t) => t.id === h);
    if (!target) throw new Error(`unknown harness "${h}"`);
    if (isDefaultCanon && target.readsCanonicalNatively) {
      mkdirSync(target.homeDir, { recursive: true });
      continue;
    }
    const dest = path.join(target.skillsDir, slug);
    const destSym = readSymlinkTarget(dest);
    const destReal = nativeRealpath(dest);
    // Already in place: the harness entry is a link to the library folder, or the library entry is a
    // link to this harness folder or a folder inside it (a link-only install from there). Removing
    // the folder would delete the skill.
    if (canonReal && destReal && (destReal === canonReal || (!destSym && isInsideRoot(destReal, canonReal)))) {
      // A real folder here holds the library's own source, not a copy this harness manages.
      if (!destSym && rec.managedCopies?.[h]) delete rec.managedCopies[h];
      continue;
    }
    if (existsSync(dest) || destSym !== null) {
      if (!rec.managedCopies?.[h] && !opts?.force) {
        throw new Error(`refusing to overwrite unmanaged skill at ${dest} (pass force to replace)`);
      }
      rmSync(dest, { recursive: true, force: true });
    }
    const mode = projectToHarness(canonPath, dest, platform);
    if (mode === "copied") {
      rec.managedCopies = { ...rec.managedCopies, [h]: scanned.meta.hash };
    } else if (rec.managedCopies?.[h]) {
      delete rec.managedCopies[h];
    }
  }
  writeState(state, opts);
  return discoverLocalSkills(opts);
}

export function unlinkLocalSkill(
  slug: string,
  harnesses: readonly SkillHarnessId[],
  opts?: SkillsEnv,
): LocalSkillsSnapshot {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const canonDir = canonicalSkillsDir(opts);
  const canonDirReal = nativeRealpath(canonDir);
  const canonReal = nativeRealpath(path.join(canonDir, slug));
  const targets = harnessTargets(opts);
  const state = readState(opts);
  const rec = state.skills[slug];

  for (const h of harnesses) {
    const target = targets.find((t) => t.id === h);
    if (!target) continue;
    const dest = path.join(target.skillsDir, slug);
    const destSym = readSymlinkTarget(dest);
    if (destSym === null && !existsSync(dest)) continue;
    // The harness skills folder is the library folder itself (a link to it): this is the library entry.
    if (canonDirReal && nativeRealpath(target.skillsDir) === canonDirReal) {
      if (rec?.managedCopies?.[h]) delete rec.managedCopies[h];
      continue;
    }
    const destReal = nativeRealpath(dest);
    // A real folder the library entry resolves to, or that holds it, is the skill itself (the source
    // of a link-only install), not a copy: keep it, and forget a managed-copy record left for it.
    if (!destSym && canonReal && destReal && isInsideRoot(destReal, canonReal)) {
      if (rec?.managedCopies?.[h]) delete rec.managedCopies[h];
      continue;
    }
    const isLinkedToCanon = !!destSym && !!canonReal && destReal === canonReal;
    const isManagedCopy = !!rec?.managedCopies?.[h];
    if (!isLinkedToCanon && !isManagedCopy) continue;
    rmSync(dest, { recursive: true, force: true });
    if (rec?.managedCopies?.[h]) delete rec.managedCopies[h];
  }
  writeState(state, opts);
  return discoverLocalSkills(opts);
}

export function adoptLocalSkill(
  slug: string,
  opts?: SkillsEnv & {
    fromHarness?: SkillHarnessId;
    harnesses?: readonly SkillHarnessId[];
    collectionId?: string;
    force?: boolean;
  },
): LocalSkillsSnapshot {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const targets = harnessTargets(opts);
  const candidates = opts?.fromHarness ? targets.filter((t) => t.id === opts.fromHarness) : targets;
  let foundPath: string | null = null;
  let foundHarness: SkillHarnessId | null = null;
  let fromClaudeSynced = false;
  for (const t of candidates) {
    const p = path.join(t.skillsDir, slug);
    if (existsSync(p) && scanSkillDir(p, slug).meta) {
      foundPath = p;
      foundHarness = t.id;
      break;
    }
  }
  if (!foundPath && (!opts?.fromHarness || opts.fromHarness === "claude-code")) {
    const syncedHit = listClaudeSynced(resolveHome(opts)).find((s) => s.slug === slug);
    if (syncedHit && scanSkillDir(syncedHit.dir, slug).meta) {
      foundPath = syncedHit.dir;
      foundHarness = "claude-code";
      fromClaudeSynced = true;
    }
  }
  if (!foundPath || !foundHarness) throw new Error(`skill "${slug}" not found in any harness`);

  const scanned = scanSkillDir(foundPath, slug);
  if (!scanned.meta || scanned.problems.some((p) => UNSAFE_PROBLEM_RE.test(p))) {
    throw new Error(`cannot adopt skill "${slug}": ${scanned.problems.join("; ")}`);
  }

  const symTarget = readSymlinkTarget(foundPath);
  const canonRoot = canonicalSkillsDir(opts);
  const canonPath = path.join(canonRoot, slug);
  mkdirSync(canonRoot, { recursive: true });
  const canonReal = nativeRealpath(canonPath);
  const foundReal = nativeRealpath(foundPath);
  // The library entry already resolves to this folder or into it (a link-only install from there).
  const alreadyCanonical =
    symTarget === canonPath || (canonReal !== null && foundReal !== null && isInsideRoot(foundReal, canonReal));

  let recordSource: "managed" | "symlink";
  let recordTarget: string | undefined;
  if (alreadyCanonical) {
    const canonSym = readSymlinkTarget(canonPath);
    recordSource = canonSym ? "symlink" : "managed";
    recordTarget = canonSym ?? undefined;
  } else {
    const canonExists = existsSync(canonPath) || readSymlinkTarget(canonPath) !== null;
    if (canonExists && !opts?.force) {
      throw new Error(`skill "${slug}" already exists in ${canonRoot} (pass force to replace)`);
    }
    const platform = opts?.platform ?? process.platform;
    if (symTarget && !fromClaudeSynced) {
      rmSync(canonPath, { recursive: true, force: true });
      symlinkSync(symTarget, canonPath, platform === "win32" ? "junction" : "dir");
      rmSync(foundPath, { recursive: true, force: true });
      recordSource = "symlink";
      recordTarget = symTarget;
    } else {
      writeValidatedFiles(scanned.files, canonPath);
      if (!fromClaudeSynced) rmSync(foundPath, { recursive: true, force: true });
      recordSource = "managed";
    }
  }

  const state = readState(opts);
  ensureRecord(state, slug, recordSource, scanned.meta.hash, {
    ...(recordTarget ? { linkedTarget: recordTarget } : {}),
    ...(opts?.collectionId ? { collectionId: opts.collectionId } : {}),
  });
  if (opts?.collectionId) {
    const col = state.collections.find((c) => c.id === opts.collectionId);
    if (col && !col.skills.includes(slug)) col.skills.push(slug);
  }
  writeState(state, opts);

  const linkTargets = opts?.harnesses ?? [...new Set([...detectedHarnesses(opts), foundHarness])];
  for (const h of linkTargets) {
    if ((h === foundHarness && !fromClaudeSynced) || opts?.force) {
      linkLocalSkill(slug, [h], { ...opts, force: true });
    } else {
      const dest = path.join(targets.find((t) => t.id === h)!.skillsDir, slug);
      if (!existsSync(dest) && readSymlinkTarget(dest) === null) {
        linkLocalSkill(slug, [h], { ...opts, force: false });
      }
    }
  }
  return discoverLocalSkills(opts);
}

// The real path as the OS spells it, for comparing folders. On macOS and Windows that is the case as
// stored on disk; Linux's realpath keeps the case as typed.
function nativeRealpath(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return safeRealpath(p);
  }
}

export function installLocalSkillFromDir(
  sourceDir: string,
  opts?: SkillsEnv & {
    slug?: string;
    harnesses?: readonly SkillHarnessId[];
    linkOnly?: boolean;
    overwrite?: boolean;
    forceHarnesses?: boolean;
    collectionId?: string;
  },
): LocalSkillsSnapshot {
  const absSource = path.resolve(sourceDir);
  const slug = opts?.slug ?? path.basename(absSource).toLowerCase();
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const scanned = scanSkillDir(absSource, slug);
  if (!scanned.meta || scanned.problems.some((p) => UNSAFE_PROBLEM_RE.test(p))) {
    throw new Error(`invalid skill at ${absSource}: ${scanned.problems.join("; ")}`);
  }
  const canonRoot = canonicalSkillsDir(opts);
  const dest = path.join(canonRoot, slug);
  mkdirSync(canonRoot, { recursive: true });
  const destExists = existsSync(dest) || readSymlinkTarget(dest) !== null;
  if (destExists && !opts?.overwrite) {
    throw new Error(`skill "${slug}" already exists (pass overwrite to replace)`);
  }
  let linkTarget = absSource;
  if (opts?.linkOnly) {
    // A link-only install removes the library entry, then links it to the source. When the source
    // resolves into that entry (the library folder itself, a folder inside it, or a harness link to
    // it), removing a real folder deletes the source, and linking the path as typed leaves a link
    // to itself. A source holding the whole library would link a folder into itself. The native
    // real path spells each name as the disk does on macOS and Windows, so FOO still matches foo there.
    const sourceReal = nativeRealpath(absSource);
    const rootReal = nativeRealpath(canonRoot);
    const destReal = destExists ? nativeRealpath(dest) : null;
    if (sourceReal && rootReal && isInsideRoot(sourceReal, rootReal)) {
      throw new Error(`refusing to link skill "${slug}" to ${absSource}: it holds the skills library ${canonRoot}`);
    }
    if (sourceReal && destReal && isInsideRoot(destReal, sourceReal)) {
      if (readSymlinkTarget(dest) === null) {
        throw new Error(
          `refusing to link skill "${slug}" to itself: ${absSource} resolves to ${sourceReal}, the library folder ${dest} or a folder inside it; link a folder outside the library`,
        );
      }
      // The entry is already a link to the folder the source resolves to: link that real folder,
      // not a path that leads back through the entry.
      linkTarget = sourceReal;
    }
    if (destExists) rmSync(dest, { recursive: true, force: true });
    symlinkSync(linkTarget, dest, (opts?.platform ?? process.platform) === "win32" ? "junction" : "dir");
  } else {
    writeValidatedFiles(scanned.files, dest);
  }

  const state = readState(opts);
  ensureRecord(state, slug, opts?.linkOnly ? "symlink" : "managed", scanned.meta.hash, {
    ...(opts?.linkOnly ? { linkedTarget: linkTarget } : {}),
    ...(opts?.collectionId ? { collectionId: opts.collectionId } : {}),
  });
  if (opts?.collectionId) {
    const col = state.collections.find((c) => c.id === opts.collectionId);
    if (col && !col.skills.includes(slug)) col.skills.push(slug);
  }
  writeState(state, opts);

  // Keep canonical overwrite separate from harness force: never rm -rf unmanaged harness folders
  // unless forceHarnesses is explicitly requested; leave conflicting harnesses intact for the user.
  const harnesses = opts?.harnesses ?? detectedHarnesses(opts);
  const forceHarnesses = opts?.forceHarnesses === true;
  for (const h of harnesses) {
    try {
      linkLocalSkill(slug, [h], { ...opts, force: forceHarnesses });
    } catch {
      if (forceHarnesses) throw new Error(`failed to link "${slug}" into ${h}`);
    }
  }
  return discoverLocalSkills(opts);
}

export function removeLocalSkill(
  slug: string,
  opts?: SkillsEnv & { removeCanonical?: boolean; force?: boolean },
): LocalSkillsSnapshot {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  unlinkLocalSkill(slug, SKILL_HARNESS_IDS, opts);
  const canonPath = path.join(canonicalSkillsDir(opts), slug);
  if (opts?.removeCanonical && (existsSync(canonPath) || readSymlinkTarget(canonPath) !== null)) {
    const state = readState(opts);
    const isManaged = !!state.skills[slug] || lstatSync(canonPath).isSymbolicLink();
    if (!isManaged && !opts.force) {
      throw new Error(`refusing to remove unmanaged canonical skill "${slug}" (pass force to remove)`);
    }
    rmSync(canonPath, { recursive: true, force: true });
    delete state.skills[slug];
    for (const c of state.collections) c.skills = c.skills.filter((s) => s !== slug);
    writeState(state, opts);
  }
  return discoverLocalSkills(opts);
}

export function upsertLocalCollection(col: SkillCollection, opts?: SkillsEnv): LocalSkillsSnapshot {
  if (!isValidSlug(col.id)) throw new Error(`invalid collection id "${col.id}"`);
  if (!col.name.trim()) throw new Error("collection name cannot be empty");
  const state = readState(opts);
  const idx = state.collections.findIndex((c) => c.id === col.id);
  const cleaned: SkillCollection = {
    ...col,
    name: col.name.trim().slice(0, 80),
    skills: [...new Set(col.skills.filter(isValidSlug))],
  };
  if (idx >= 0) state.collections[idx] = cleaned;
  else state.collections.push(cleaned);
  writeState(state, opts);
  return discoverLocalSkills(opts);
}

export function deleteLocalCollection(id: string, opts?: SkillsEnv): LocalSkillsSnapshot {
  const state = readState(opts);
  const before = state.collections.length;
  state.collections = state.collections.filter((c) => c.id !== id);
  if (state.collections.length === before) throw new Error(`collection "${id}" not found`);
  writeState(state, opts);
  return discoverLocalSkills(opts);
}

function trimChar(s: string, ch: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === ch) start++;
  while (end > start && s[end - 1] === ch) end--;
  return s.slice(start, end);
}

function normalizeGitRepo(input: string): string {
  const raw = input.trim();
  if (!raw || raw.startsWith("-") || /[\s\0]/.test(raw)) throw new Error(`invalid git repository "${input}"`);
  if (GITHUB_SHORTHAND_RE.test(raw) && !existsSync(raw)) return `https://github.com/${raw}.git`;
  return raw;
}

function deriveCollectionId(repo: string, subpath?: string): string {
  let trimmed = repo.replace(/\.git$/i, "");
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  const base = trimmed.split(/[/:]/).pop() ?? "git-skills";
  const raw = subpath ? `${base}-${path.basename(subpath)}` : base;
  const slug = trimChar(raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"), "-").slice(0, 64);
  return isValidSlug(slug) ? slug : "git-skills";
}

function findGitSkillDirs(root: string, fallbackSlug: string): { slug: string; dir: string }[] {
  const found: { slug: string; dir: string }[] = [];
  if (existsSync(path.join(root, "SKILL.md")) || existsSync(path.join(root, "skill.md"))) {
    const scanned = scanSkillDir(root, fallbackSlug);
    if (scanned.meta) {
      const fromName = scanned.meta.name.trim().toLowerCase();
      return [{ slug: isValidSlug(fromName) ? fromName : fallbackSlug, dir: root }];
    }
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > 3) return;
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      if (!e.isDirectory() || e.name.startsWith(".") || IGNORED_NAMES.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (existsSync(path.join(abs, "SKILL.md")) || existsSync(path.join(abs, "skill.md"))) {
        const slug = e.name.toLowerCase();
        if (isValidSlug(slug) && scanSkillDir(abs, slug).meta) {
          found.push({ slug, dir: abs });
          continue;
        }
      }
      walk(abs, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

export function syncLocalGitCollection(
  repoInput: string,
  opts?: SkillsEnv & {
    ref?: string;
    subpath?: string;
    collectionId?: string;
    collectionName?: string;
    harnesses?: readonly SkillHarnessId[];
    overwrite?: boolean;
  },
): { snapshot: LocalSkillsSnapshot; commit: string; installedSlugs: string[]; collectionId: string } {
  const repo = normalizeGitRepo(repoInput);
  if (opts?.ref && (!SAFE_REF_RE.test(opts.ref) || opts.ref.startsWith("-") || opts.ref.includes(".."))) {
    throw new Error(`invalid git ref "${opts.ref}"`);
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sp-gui-skills-git-"));
  try {
    const cloneArgs = ["clone", "--depth", "1"];
    if (opts?.ref) cloneArgs.push("--branch", opts.ref);
    cloneArgs.push("--", repo, tmp);
    execFileSync("git", cloneArgs, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf8" }).trim();
    const searchRoot = opts?.subpath ? path.resolve(tmp, opts.subpath) : tmp;
    if (!searchRoot.startsWith(tmp) || !existsSync(searchRoot)) {
      throw new Error(`subpath "${opts?.subpath}" not found in repository`);
    }
    const collectionId = opts?.collectionId ?? deriveCollectionId(repo, opts?.subpath);
    const dirs = findGitSkillDirs(searchRoot, collectionId);
    if (dirs.length === 0) throw new Error(`no valid SKILL.md folders found in ${repo}`);

    const prevState = readState(opts);
    const existing = prevState.collections.find((c) => c.id === collectionId);
    const importedSlugs = dirs.map((d) => d.slug);
    const preserveLocal = existing?.source.kind === "local";
    upsertLocalCollection(
      {
        id: collectionId,
        name: opts?.collectionName ?? existing?.name ?? collectionId,
        ...(existing?.description ? { description: existing.description } : {}),
        ...(existing?.color ? { color: existing.color } : {}),
        ...(opts?.harnesses
          ? { defaultHarnesses: [...opts.harnesses] }
          : existing?.defaultHarnesses
            ? { defaultHarnesses: existing.defaultHarnesses }
            : {}),
        ...(existing?.autoSyncMachines ? { autoSyncMachines: existing.autoSyncMachines } : {}),
        source: preserveLocal
          ? existing.source
          : {
              kind: "git",
              repo,
              ...(opts?.ref ? { ref: opts.ref } : {}),
              ...(opts?.subpath ? { subpath: opts.subpath } : {}),
              commit,
              lastSyncedAt: new Date().toISOString(),
            },
        skills: preserveLocal ? [...new Set([...existing.skills, ...importedSlugs])] : importedSlugs,
      },
      opts,
    );

    for (const d of dirs) {
      const sameCollection = prevState.skills[d.slug]?.collectionId === collectionId;
      installLocalSkillFromDir(d.dir, {
        ...opts,
        slug: d.slug,
        collectionId,
        overwrite: opts?.overwrite ?? sameCollection,
      });
    }
    return {
      snapshot: discoverLocalSkills(opts),
      commit,
      installedSlugs: dirs.map((d) => d.slug),
      collectionId,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Pure-TS POSIX ustar `.tar.gz` packer matching `packages/skills/src/archive.ts`
const TAR_BLOCK = 512;

function tarHeader(relPath: string, size: number, mode: number): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK);
  const pathBytes = Buffer.from(relPath, "utf8");
  let nameBytes: Uint8Array;
  let prefixBytes: Uint8Array = new Uint8Array(0);
  if (pathBytes.length <= 100) {
    nameBytes = pathBytes;
  } else {
    const slash = relPath.lastIndexOf("/", 155);
    if (slash <= 0 || Buffer.byteLength(relPath.slice(slash + 1), "utf8") > 100) {
      throw new Error(`path too long for ustar tar: "${relPath}"`);
    }
    prefixBytes = Buffer.from(relPath.slice(0, slash), "utf8");
    nameBytes = Buffer.from(relPath.slice(slash + 1), "utf8");
  }
  header.set(nameBytes, 0);
  header.set(Buffer.from(`${mode.toString(8).padStart(7, "0")}\0`), 100);
  header.set(Buffer.from("0000000\0"), 108);
  header.set(Buffer.from("0000000\0"), 116);
  header.set(Buffer.from(`${size.toString(8).padStart(11, "0")}\0`), 124);
  header.set(Buffer.from("00000000000\0"), 136);
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.set(Buffer.from("ustar\0"), 257);
  header.set(Buffer.from("00"), 263);
  header.set(prefixBytes, 345);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += header[i]!;
  header.set(Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
  return header;
}

export function packLocalSkill(
  slug: string,
  opts?: SkillsEnv,
): { bytes: Buffer; hash: string; hasScripts: boolean; fileCount: number } {
  if (!isValidSlug(slug)) throw new Error(`invalid skill slug "${slug}"`);
  const snap = discoverLocalSkills(opts);
  const skill = snap.skills.find((s) => s.slug === slug);
  if (!skill) throw new Error(`skill "${slug}" not found`);
  const dir = skill.canonicalPath ?? skill.links[0]?.path;
  if (!dir) throw new Error(`skill "${slug}" has no readable folder`);
  const scanned = scanSkillDir(dir, slug);
  if (!scanned.meta || scanned.problems.some((p) => UNSAFE_PROBLEM_RE.test(p))) {
    throw new Error(`cannot pack skill "${slug}": ${scanned.problems.join("; ")}`);
  }
  const chunks: Uint8Array[] = [];
  const sorted = [...scanned.files].sort((a, b) => a.path.localeCompare(b.path, "en"));
  for (const f of sorted) {
    chunks.push(tarHeader(f.path, f.bytes.length, f.executable ? 0o755 : 0o644));
    chunks.push(f.bytes);
    const rem = f.bytes.length % TAR_BLOCK;
    if (rem !== 0) chunks.push(new Uint8Array(TAR_BLOCK - rem));
  }
  chunks.push(new Uint8Array(TAR_BLOCK * 2));
  const tar = Buffer.concat(chunks);
  const gz = gzipSync(tar, { level: 6 });
  return {
    bytes: gz,
    hash: scanned.meta.hash,
    hasScripts: scanned.meta.hasScripts,
    fileCount: scanned.files.length,
  };
}
