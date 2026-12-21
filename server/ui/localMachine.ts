// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. Same-device `sessionpipe` CLI settings (ROUTES.ui.localMachine):
// strictly loopback-only (`ctx.remote.thisComputer`), never reachable from another device
// or through a reverse proxy. Reads and writes via the local `sessionpipe` binary using
// `execFile` (no shell, except for a Windows `.cmd` that names no script; see `cliCommand`)
// so config and daemon reload stay single-source-of-truth.
import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type LocalMachinePatch, type LocalMachineSettings, type MachineMode, ROUTES } from "../../shared/api.js";
import type { Handler, Reply, Router } from "../http/router.js";
import { cliCommand } from "../setup/local.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const FOLDER_MAX = 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escapes and refuse control chars
const ANSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refuse control characters in folder paths
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MODES: ReadonlySet<string> = new Set(["safe", "auto", "inherit"]);

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface LocalMachineDeps {
  /** Locate the `sessionpipe` binary (tests may inject). */
  findBin?: () => string | null;
  /** Execute the `sessionpipe` binary with fixed args (tests may inject). */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<RunResult>;
  /** Command timeout in ms. */
  timeoutMs?: number;
  /** Called after a setting changes (e.g., to refresh remote relay machine facts). */
  onChanged?: () => void;
}

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

function extraBinDirs(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const dirs = [path.dirname(process.execPath)];
  if (platform === "win32") {
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "sessionpipe", "bin"));
    dirs.push(path.join(home, ".local", "bin"));
  } else {
    dirs.push(path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin");
  }
  return dirs;
}

/** Locate the `sessionpipe` CLI on PATH or standard user/Homebrew install directories. */
export function findSessionpipeBin(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs: string[] = [];
  if (env.PATH) dirs.push(...env.PATH.split(path.delimiter).filter(Boolean));
  dirs.push(...extraBinDirs(home, platform, env));
  const names = platform === "win32" ? ["sessionpipe.exe", "sessionpipe.cmd", "sessionpipe"] : ["sessionpipe"];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const full = path.join(dir, name);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

function augmentedEnv(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): NodeJS.ProcessEnv {
  const parts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const d of extraBinDirs(home, process.platform, env)) {
    if (!parts.includes(d)) parts.push(d);
  }
  return { ...env, PATH: parts.join(path.delimiter), NO_COLOR: "1" };
}

/** Run the CLI the way setup does (`cliCommand`): an npm-installed `sessionpipe.cmd` on
 *  Windows runs its script under our node, since node refuses to spawn a `.cmd` without a
 *  shell (EINVAL, CVE-2024-27980). */
export function runSessionpipe(
  bin: string,
  args: string[],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform: NodeJS.Platform = process.platform,
): Promise<RunResult> {
  const c = cliCommand(bin, args, platform);
  // windowsHide: node.exe is a console program, so a GUI server with no console would
  // otherwise flash a window for each of these reads.
  const opts = { timeout: timeoutMs, maxBuffer: 512 * 1024, env: augmentedEnv(), shell: c.shell, windowsHide: true };
  return new Promise((resolve, reject) => {
    execFile(c.file, c.args, opts, (err, stdout, stderr) => {
      if (err) {
        const msg = stripAnsi(stderr || stdout || err.message).trim();
        reject(new Error(msg || `sessionpipe ${args[0] ?? ""} failed`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

const stripAnsi = (s: string): string => s.replace(ANSI_RE, "");

export function parseModeOutput(stdout: string): MachineMode | undefined {
  const m = /^\s*mode:\s*(auto|safe|inherit)\b/im.exec(stripAnsi(stdout));
  return m ? (m[1]!.toLowerCase() as MachineMode) : undefined;
}

export function parseFoldersOutput(stdout: string): string[] {
  const clean = stripAnsi(stdout);
  const lines = clean.split(/\r?\n/);
  const out: string[] = [];
  let inList = false;
  for (const raw of lines) {
    if (/sessions you message may run in/i.test(raw)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^(usage:|none\b|no folders\b)/i.test(trimmed)) break;
    if (trimmed.startsWith("/") || trimmed.startsWith("~") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
      if (!out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

export function parseAskOutput(stdout: string): boolean | undefined {
  const m = /^\s*ask:\s*(on|off)\b/im.exec(stripAnsi(stdout));
  return m ? m[1]!.toLowerCase() === "on" : undefined;
}

export function parseTitlesOutput(stdout: string): boolean | undefined {
  const clean = stripAnsi(stdout);
  if (/session names come from this machine's files only/i.test(clean)) return false;
  if (/take claude\.ai's name/i.test(clean)) return true;
  const m = /^\s*titles:\s*(on|off)\b/im.exec(clean);
  return m ? m[1]!.toLowerCase() === "on" : undefined;
}

/** Validate an incoming POST body as a LocalMachinePatch, or return null when malformed. */
export function parseLocalMachinePatch(raw: unknown): LocalMachinePatch | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  switch (o.kind) {
    case "mode":
      return typeof o.mode === "string" && MODES.has(o.mode) ? { kind: "mode", mode: o.mode as MachineMode } : null;
    case "ask":
      return typeof o.on === "boolean" ? { kind: "ask", on: o.on } : null;
    case "titles":
      return typeof o.on === "boolean" ? { kind: "titles", on: o.on } : null;
    case "autoUpdate":
      return typeof o.on === "boolean" ? { kind: "autoUpdate", on: o.on } : null;
    case "folder.add":
    case "folder.remove": {
      if (typeof o.folder !== "string") return null;
      const folder = o.folder.trim();
      if (!folder || folder.length > FOLDER_MAX || CONTROL_RE.test(folder) || folder.startsWith("-")) return null;
      return { kind: o.kind, folder };
    }
    default:
      return null;
  }
}

export function argsForPatch(patch: LocalMachinePatch): string[] {
  switch (patch.kind) {
    case "mode":
      return ["control", "mode", patch.mode];
    case "ask":
      return ["ask", patch.on ? "on" : "off"];
    case "titles":
      return ["titles", patch.on ? "on" : "off"];
    case "autoUpdate":
      return ["update", patch.on ? "on" : "off"];
    case "folder.add":
      return ["control", "folders", "add", patch.folder];
    case "folder.remove":
      return ["control", "folders", "remove", patch.folder];
  }
}

export async function readLocalMachine(deps: LocalMachineDeps = {}): Promise<LocalMachineSettings> {
  const bin = (deps.findBin ?? findSessionpipeBin)();
  if (!bin) return { installed: false };
  const run = deps.run ?? runSessionpipe;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const safe = (args: string[]): Promise<string | null> =>
    run(bin, args, timeoutMs)
      .then((r) => r.stdout)
      .catch(() => null);

  const [statusOut, modeOut, foldersOut, askOut, titlesOut] = await Promise.all([
    safe(["status", "--json"]),
    safe(["control", "mode"]),
    safe(["control", "folders"]),
    safe(["ask", "status"]),
    safe(["titles"]),
  ]);

  let machine: string | undefined;
  let version: string | undefined;
  let controlRunning: boolean | undefined;
  let autoUpdate: boolean | undefined;
  if (statusOut) {
    try {
      const s = JSON.parse(statusOut) as {
        machine?: unknown;
        version?: unknown;
        control?: { running?: unknown };
        update?: { auto?: unknown };
      };
      if (typeof s.machine === "string" && s.machine) machine = s.machine;
      if (typeof s.version === "string" && s.version) version = s.version;
      if (typeof s.control?.running === "boolean") controlRunning = s.control.running;
      if (typeof s.update?.auto === "boolean") autoUpdate = s.update.auto;
    } catch {
      /* ignore malformed status output */
    }
  }

  const mode = modeOut ? parseModeOutput(modeOut) : undefined;
  const folders = foldersOut !== null ? parseFoldersOutput(foldersOut) : undefined;
  const ask = askOut ? parseAskOutput(askOut) : undefined;
  const titles = titlesOut ? parseTitlesOutput(titlesOut) : undefined;

  return {
    installed: true,
    ...(machine !== undefined ? { machine } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(controlRunning !== undefined ? { controlRunning } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(folders !== undefined ? { folders } : {}),
    ...(ask !== undefined ? { ask } : {}),
    ...(titles !== undefined ? { titles } : {}),
    ...(autoUpdate !== undefined ? { autoUpdate } : {}),
  };
}

export function registerLocalMachine(
  router: Router,
  guard: (h: Handler) => Handler,
  deps: LocalMachineDeps = {},
): void {
  const findBin = deps.findBin ?? findSessionpipeBin;
  const run = deps.run ?? runSessionpipe;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  router.get(
    ROUTES.ui.localMachine,
    guard(async (ctx): Promise<Reply> => {
      if (!ctx.remote.thisComputer) return { status: 403, json: { reason: "loopback_only" } };
      const settings = await readLocalMachine(deps);
      return { status: 200, json: settings, headers: { "cache-control": "no-store" } };
    }),
  );

  router.post(
    ROUTES.ui.localMachine,
    guard(async (ctx): Promise<Reply> => {
      if (!ctx.remote.thisComputer) return { status: 403, json: { reason: "loopback_only" } };
      let body: unknown;
      try {
        body = await ctx.json<unknown>(4096);
      } catch {
        return { status: 400, json: { reason: "malformed" } };
      }
      const patch = parseLocalMachinePatch(body);
      if (!patch) return { status: 400, json: { reason: "malformed" } };
      const bin = findBin();
      if (!bin) {
        return {
          status: 404,
          json: { reason: "not_installed", error: "sessionpipe CLI was not found on this machine." },
        };
      }
      try {
        await run(bin, argsForPatch(patch), timeoutMs);
      } catch (e) {
        return {
          status: 500,
          json: { reason: "cli_failed", error: (e as Error).message || "sessionpipe command failed." },
        };
      }
      deps.onChanged?.();
      const settings = await readLocalMachine(deps);
      return { status: 200, json: settings, headers: { "cache-control": "no-store" } };
    }),
  );
}
