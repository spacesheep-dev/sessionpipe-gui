// SPDX-License-Identifier: Apache-2.0
// Owned by: platform. `sessionpipe-gui <kind> add|link|remove|list` for every kind of
// extension (views, skins, plugins): `add` takes a folder (copied), a .tgz/.zip file or
// URL (downloaded, extracted with tar / unzip), or an npm spec (package name, git URL,
// file:…) which goes through `npm install` into <dir>/.npm and is copied from there. The
// id always comes from the package's own manifest; the installed copy records `source`.
// On Windows, which has no unzip and whose npm is a .cmd that spawn cannot run without a
// shell, archives go through the tar.exe Windows ships and npm runs as its own script
// under this node; `link` makes a junction where a symlink needs Developer Mode.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { type BaseManifest, EXTENSION_ID_RE, type ExtensionKind, readManifestOf } from "./kind.js";

export class InstallError extends Error {}

export interface InstallResult<M extends BaseManifest = BaseManifest> {
  manifest: M;
  dir: string;
  /** What happened, one line for the terminal. */
  message: string;
  replaced: boolean;
}

const isUrl = (s: string): boolean => /^https?:\/\//i.test(s);
/** A local path by its spelling (absolute, ./, ../, ~), as opposed to a package name. */
const looksLikePath = (s: string): boolean => path.isAbsolute(s) || /^(\.\.?[\\/]|\.\.?$|~)/.test(s);
const isArchive = (s: string): boolean => /\.(tgz|tar\.gz|zip)(\?.*)?$/i.test(s);

/** Install from a folder, an archive (path or URL) or an npm spec. */
export async function addExtension<M extends BaseManifest>(
  kind: ExtensionKind<M>,
  source: string,
): Promise<InstallResult<M>> {
  if (!source)
    throw new InstallError(`${kind.noun} add needs a source: a folder, a .tgz/.zip, an npm package or a git URL`);
  const tmp = mkdtempSync(path.join(os.tmpdir(), `spgui-${kind.noun}-`));
  try {
    if (!isUrl(source) && !source.startsWith("file:") && existsSync(source)) {
      const abs = path.resolve(source);
      if (lstatSync(abs).isDirectory()) return installFrom(kind, abs, abs, "folder");
      if (isArchive(abs)) return installFrom(kind, extract(abs, tmp), abs, "archive");
      throw new InstallError(`${source} is neither a folder nor a .tgz/.zip`);
    }
    if (looksLikePath(source)) throw new InstallError(`${source} does not exist`);
    if (isUrl(source) && isArchive(source)) {
      const file = await download(source, tmp);
      return installFrom(kind, extract(file, tmp), source, "archive");
    }
    if (!isUrl(source) || /^(git\+)?https?:\/\/.*\.git$/i.test(source) || /^https?:\/\/github\.com\//i.test(source)) {
      return installFrom(kind, npmInstall(kind, source), `npm:${source}`, "npm");
    }
    throw new InstallError(`cannot install from ${source}: give a folder, a .tgz/.zip, an npm package or a git URL`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Symlink a folder for development: edits show on the next load. */
export function linkExtension<M extends BaseManifest>(kind: ExtensionKind<M>, folder: string): InstallResult<M> {
  const abs = path.resolve(folder);
  if (!existsSync(abs) || !lstatSync(abs).isDirectory()) throw new InstallError(`${folder} is not a folder`);
  const manifest = readManifestOrThrow(kind, abs);
  mkdirSync(kind.dir, { recursive: true });
  const dest = path.join(kind.dir, manifest.id);
  const replaced = removeDir(dest);
  linkFolder(abs, dest);
  return {
    manifest,
    dir: dest,
    replaced,
    message: `${replaced ? "replaced" : "linked"} ${manifest.id} (${manifest.name} ${manifest.version}) → ${abs}`,
  };
}

export function removeExtension(kind: ExtensionKind, id: string): { dir: string; message: string } {
  const dest = path.join(kind.dir, id);
  if (!EXTENSION_ID_RE.test(id) || (!existsSync(dest) && !isSymlink(dest))) {
    throw new InstallError(`no ${kind.noun} "${id}" in ${kind.dir}`);
  }
  const linked = isSymlink(dest);
  removeDir(dest);
  return { dir: dest, message: `removed ${id}${linked ? " (the link; the folder it pointed to is untouched)" : ""}` };
}

/** One line per entry, for `<kind> list`. */
export function formatEntries(
  kind: ExtensionKind,
  entries: {
    id: string;
    name: string;
    version: string;
    dir: string;
    source?: string;
    error?: string;
    flags?: string[];
  }[],
): string {
  if (entries.length === 0) return `no ${kind.noun}s installed in ${kind.dir}\n`;
  const lines = entries.map((t) => {
    const flags = (t.flags ?? []).filter(Boolean);
    const head = t.error
      ? `${t.id.padEnd(20)} (broken: ${t.error})`
      : `${t.id.padEnd(20)} ${t.name} ${t.version}${flags.length ? `  [${flags.join(", ")}]` : ""}`;
    const tail = t.source ? `  ← ${t.source}` : "";
    return `${head}${tail}\n    ${t.dir}`;
  });
  return `${lines.join("\n")}\n`;
}

// ---------- pieces ----------

function installFrom<M extends BaseManifest>(
  kind: ExtensionKind<M>,
  from: string,
  source: string,
  how: "folder" | "archive" | "npm",
): InstallResult<M> {
  const root = findRoot(kind, from);
  const manifest = readManifestOrThrow(kind, root);
  mkdirSync(kind.dir, { recursive: true });
  const dest = path.join(kind.dir, manifest.id);
  if (realpathSafe(root) === realpathSafe(dest)) {
    throw new InstallError(`${root} is already the installed copy of ${manifest.id}`);
  }
  // The new copy is made in a dot-folder beside the installed one, which the lists skip,
  // and swapped in only once it is whole: the installed copy is renamed aside, the new one
  // renamed into its place, and the old one renamed back if that fails. A rename moves a
  // folder whole or not at all, so a copy or a swap that fails (an unreadable file, a full
  // disk, a file Windows holds open) leaves the installed copy as it was. Nothing is ever
  // renamed onto a folder that exists, which Windows refuses.
  const installed: M = { ...manifest, source };
  const replaced = existsSync(dest) || isSymlink(dest);
  const kept = replaced ? `${manifest.id} is unchanged` : "nothing was installed";
  let staging: string;
  try {
    staging = mkdtempSync(path.join(kind.dir, `.add-${manifest.id}-`));
  } catch (e) {
    throw new InstallError(`cannot write to ${kind.dir}: ${(e as Error).message}; ${kept}`);
  }
  const aside = `${staging}.old`;
  try {
    try {
      cpSync(root, staging, { recursive: true, dereference: true, filter: (p) => path.basename(p) !== "node_modules" });
      writeFileSync(path.join(staging, kind.manifestFile), `${JSON.stringify(installed, null, 2)}\n`);
      // mkdtemp makes the folder 0700; give it the source folder's mode, as a plain copy did.
      chmodSync(staging, statSync(root).mode & 0o7777);
    } catch (e) {
      throw new InstallError(`cannot copy ${root}: ${(e as Error).message}; ${kept}`);
    }
    if (replaced) {
      try {
        renameWithRetry(dest, aside);
      } catch (e) {
        throw new InstallError(`cannot move ${dest} aside: ${(e as Error).message}; ${kept}`);
      }
    }
    try {
      renameWithRetry(staging, dest);
    } catch (e) {
      let restored = !replaced;
      if (replaced) {
        try {
          renameWithRetry(aside, dest);
          restored = true;
        } catch {}
      }
      throw new InstallError(
        `cannot move the new copy into ${dest}: ${(e as Error).message}; ${restored ? kept : `the old copy is in ${aside}`}`,
      );
    }
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {}
  }
  // The old copy goes once the new one is in.
  try {
    if (replaced) removeDir(aside);
  } catch {}
  const verb = replaced ? "replaced" : "installed";
  return {
    manifest: installed,
    dir: dest,
    replaced,
    message: `${verb} ${manifest.id} (${manifest.name} ${manifest.version}) from ${how === "folder" ? from : source.replace(/^npm:/, "")}\n    ${dest}`,
  };
}

function readManifestOrThrow<M extends BaseManifest>(kind: ExtensionKind<M>, dir: string): M {
  try {
    return readManifestOf(kind, dir);
  } catch (e) {
    throw new InstallError(`${dir}: ${(e as Error).message}`);
  }
}

/** The manifest at the top, or one folder down (an archive's `package/`, a zip's
 *  `my-theme/`), or two down. */
function findRoot(kind: ExtensionKind, dir: string): string {
  const queue: [string, number][] = [[dir, 0]];
  while (queue.length) {
    const [d, depth] = queue.shift()!;
    if (existsSync(path.join(d, kind.manifestFile))) return d;
    if (depth >= 2) continue;
    for (const name of readdirSync(d).sort()) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const sub = path.join(d, name);
      try {
        if (lstatSync(sub).isDirectory()) queue.push([sub, depth + 1]);
      } catch {}
    }
  }
  throw new InstallError(`no ${kind.manifestFile} found in ${dir}`);
}

async function download(url: string, tmp: string): Promise<string> {
  const name = path.basename(new URL(url).pathname) || "package.tgz";
  const file = path.join(tmp, name);
  let res: Response;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new InstallError(`download failed: ${(e as Error).message}`);
  }
  if (!res.ok) throw new InstallError(`download failed: ${res.status} ${res.statusText} for ${url}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

/** Link `dest` to the folder `abs` with a directory symlink. Windows allows one only with
 *  Developer Mode or admin rights; without them (EPERM) the link is a junction, which
 *  needs neither and which list and remove see as a symlink too. The symlink goes first
 *  because a junction to a network share is made but cannot be followed. */
export function linkFolder(
  abs: string,
  dest: string,
  platform: NodeJS.Platform = process.platform,
  symlink: (target: string, path: string, type: "dir" | "junction") => void = symlinkSync,
): void {
  try {
    symlink(abs, dest, "dir");
  } catch (e) {
    if (platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    const refused = `cannot link ${abs}: Windows allows a symlink only with Developer Mode on or as an administrator`;
    try {
      symlink(abs, dest, "junction");
    } catch (j) {
      throw new InstallError(`${refused}, and a junction failed too (${(j as Error).message})`);
    }
    // A junction to a network folder is made but cannot be followed: take it away again.
    if (!existsSync(dest)) {
      try {
        rmdirSync(dest);
      } catch {}
      throw new InstallError(`${refused}, and a junction cannot reach a network folder`);
    }
  }
}

/** The command that unpacks an archive. Windows has no unzip; it ships bsdtar as
 *  %SystemRoot%\System32\tar.exe, which reads a .zip too. That one is named in full, as
 *  a GNU tar from Git earlier on PATH would take `C:\…` for a remote host. */
export function extractCommand(
  file: string,
  out: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): [string, string[]] {
  const zip = /\.zip$/i.test(file);
  if (platform === "win32") {
    const tar = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    return [tar, [zip ? "-xf" : "-xzf", file, "-C", out]];
  }
  return zip ? ["unzip", ["-q", "-o", file, "-d", out]] : ["tar", ["-xzf", file, "-C", out]];
}

/** How to run npm. On Windows npm is npm.cmd, which spawn cannot run without a shell, so
 *  npm's own script runs under this node instead: npm-cli.js beside node.exe (where Node's
 *  installer puts it), else beside an npm on PATH. `where` is what was looked for when
 *  neither is there. */
export function npmCommand(
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): { cmd: string; args: string[] } | { where: string } {
  if (platform !== "win32") return { cmd: "npm", args: [] };
  const cli = (dir: string) => path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
  const beside = cli(path.dirname(execPath));
  if (existsSync(beside)) return { cmd: execPath, args: [beside] };
  const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const dir of (env.PATH ?? "").split(";").map((d) => d.replace(/"/g, ""))) {
    if (!dir || !exts.some((e) => existsSync(path.join(dir, `npm${e.toLowerCase()}`)))) continue;
    if (existsSync(cli(dir))) return { cmd: execPath, args: [cli(dir)] };
  }
  return { where: `${beside}, or beside an npm on PATH` };
}

function extract(file: string, tmp: string): string {
  const out = path.join(tmp, "unpacked");
  mkdirSync(out, { recursive: true });
  const [cmd, args] = extractCommand(file, out);
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new InstallError(`${cmd} is not installed; it is needed to extract ${path.basename(file)}`);
  }
  if (r.status !== 0) throw new InstallError(`${cmd} failed on ${file}: ${(r.stderr || r.stdout).trim()}`);
  return out;
}

/** npm install into <dir>/.npm, then the package's folder in node_modules. */
function npmInstall(kind: ExtensionKind, spec: string): string {
  const prefix = path.join(kind.dir, ".npm");
  mkdirSync(prefix, { recursive: true });
  const pkgFile = path.join(prefix, "package.json");
  if (!existsSync(pkgFile)) writeFileSync(pkgFile, `{ "name": "sessionpipe-gui-${kind.noun}s", "private": true }\n`);
  const before = depsOf(pkgFile);
  const npm = npmCommand();
  const missing = "npm is not installed; it is needed to install a package or a git URL";
  if ("where" in npm) throw new InstallError(`${missing} (looked for ${npm.where})`);
  const args = [
    "install",
    "--prefix",
    prefix,
    spec,
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "--no-package-lock",
  ];
  const r = spawnSync(npm.cmd, [...npm.args, ...args], {
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: "production" },
    windowsHide: true,
  });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") throw new InstallError(missing);
  if (r.status !== 0) throw new InstallError(`npm install ${spec} failed:\n${(r.stderr || r.stdout).trim()}`);
  const after = depsOf(pkgFile);
  const added = Object.keys(after).filter((k) => !(k in before));
  const bare = /^(@[^/@]+\/)?[^/@]+(?=@|$)/.exec(spec)?.[0];
  const name =
    added.length === 1 ? added[0]! : bare && existsSync(path.join(prefix, "node_modules", bare)) ? bare : null;
  if (name) return path.join(prefix, "node_modules", name);
  const candidates = Object.keys(after).filter((k) =>
    existsSync(path.join(prefix, "node_modules", k, kind.manifestFile)),
  );
  if (candidates.length === 1) return path.join(prefix, "node_modules", candidates[0]!);
  throw new InstallError(`npm installed ${spec} but which package it is could not be told (${candidates.join(", ")})`);
}

function depsOf(pkgFile: string): Record<string, string> {
  try {
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { dependencies?: Record<string, string> };
    return pkg.dependencies ?? {};
  } catch {
    return {};
  }
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Remove an installed folder, or just the link when it is one. Returns whether anything was there. */
function removeDir(dest: string): boolean {
  if (isSymlink(dest)) {
    unlinkSync(dest);
    return true;
  }
  if (!existsSync(dest)) return false;
  rmSync(dest, { recursive: true, force: true });
  return true;
}

/** Win32 refuses a rename while another program (an indexer, an antivirus) holds a file in
 *  the folder open for a moment: tried again a few times before it counts, as writePrivate
 *  does in config.ts. */
function renameWithRetry(from: string, to: string): void {
  for (let i = 1; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || i >= 6 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * i);
    }
  }
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
