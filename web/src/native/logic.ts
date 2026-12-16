// SPDX-License-Identifier: Apache-2.0
// The decisions behind the welcome, the first-run sheet and Settings › App, apart from
// their React so they are tested on their own (logic.test.ts).
import { type PortTaken, parsePortTaken, WINDOWS_ITSELF } from "@shared/portTaken";
import type { AppSettings, NotifyStatus } from "./appState";
import type { UpdateFailure } from "./receiverUpdate";

// ----- the welcome: Start sessionpipe on this Mac -----

export type StartState =
  | { kind: "idle" }
  | { kind: "starting"; message: string }
  | { kind: "needsNode" }
  /** Another install or update is at work from this app: its receiver is waited for
   *  (StartHere.tsx). `line`: the shell's words for it, shown should nothing answer. */
  | { kind: "busy"; line: string }
  /** It ended with no receiver: one sentence. A start that failed has a `detail`, the
   *  shell's raw line (and the log it names), kept folded away; one still loading has none. */
  | { kind: "failed"; sentence: string; detail?: string };

export type StartEvent =
  | { type: "begin" }
  | { type: "progress"; step?: string; message?: string }
  | { type: "error"; error: unknown }
  /** The receiver another install was to bring never answered. */
  | { type: "noAnswer" };

const text = (e: unknown): string =>
  e instanceof Error
    ? e.message
    : typeof e === "string"
      ? e
      : e && typeof e === "object" && "message" in e
        ? String((e as { message: unknown }).message)
        : "";

/** The start's failure for want of Node (no `node` or `npx` on this Mac), by its words:
 *  the shell says it by kind ("noNode"), and this reads what has no kind. */
export const isNoNode = (e: unknown): boolean => {
  if (e && typeof e === "object" && (e as { code?: unknown }).code === "no-node") return true;
  const m = text(e);
  return (
    /\bno-node\b/.test(m) || /\bneeds node\b/i.test(m) || /\bnode\b.*\b(not found|missing|required|needed)\b/i.test(m)
  );
};

/** What `rx_start_local` rejected with: the shell's UpdateFailure (lifecycle/supervisor.rs:
 *  a kind, its line, the log a line names), or words alone (a thrown Error, a string). */
function startFailure(e: unknown): { kind?: UpdateFailure["kind"]; line: string; log?: string } {
  if (e && typeof e === "object" && "kind" in e && "line" in e) return e as UpdateFailure;
  return { line: text(e) };
}

const DID_NOT_START = "It didn't start.";

/** A port another program holds, said as what to do: the program by the name the system
 *  gave (a process name, often lower case, so never the sentence's first word). The ports
 *  tried after it are left to Details: quitting the program is the way out either way, and
 *  the sentence keeps to one line of the welcome's row. */
function portTakenSentence({ port, user }: PortTaken): string {
  // http.sys: another app registered the address with Windows, and Windows doesn't say which.
  if (user.name === WINDOWS_ITSELF)
    return `sessionpipe needs port ${port}, but Windows keeps it for another app. Quit apps you don't need, then try again.`;
  return `sessionpipe needs port ${port}, but ${user.name ?? "another program"} has it. Quit ${user.name ?? "that program"}, then try again.`;
}

/** The CLI's hint, which the app never says: it picks the port itself. */
const TRY_PORT = / \(try --port\)$/;

/** A port another program holds, as the welcome and Settings' Update say it: the sentence,
 *  and the installer's line for Details without the CLI's hint. Null for any other line. */
export function portTakenWords(line: string): { sentence: string; detail: string } | null {
  const taken = parsePortTaken(line);
  return taken ? { sentence: portTakenSentence(taken), detail: line.trim().replace(TRY_PORT, "") } : null;
}

/** A receiver of ours already on the port, refused by a CLI from before `--port-fallback`
 *  (one on PATH that the app falls back to offline). Try again finds it and connects. */
const OURS_ON_PORT = /^(?:sessionpipe-gui: )?(?:would refuse: )?a sessionpipe-gui \S*\s?answers on :\d+/;
/** What that CLI said, without the commands it tells a terminal to run. */
const oursDetail = (line: string) => line.trim().replace(/(?:; stop it first|\. Stop that one).*$/, "");
const OURS_SENTENCE = "sessionpipe is already running. Try again to connect to it.";

export function startStep(prev: StartState, ev: StartEvent): StartState {
  switch (ev.type) {
    case "begin":
      return { kind: "starting", message: "Starting sessionpipe…" };
    case "progress":
      if (prev.kind !== "starting") return prev;
      if (ev.step === "no-node") return { kind: "needsNode" };
      return { kind: "starting", message: ev.message?.trim() || prev.message };
    case "error": {
      const f = startFailure(ev.error);
      if (f.kind === "noNode" || isNoNode(ev.error)) return { kind: "needsNode" };
      // It did start, and its board is still loading: not a failure, and nothing to unfold.
      if (f.kind === "timeout") return { kind: "failed", sentence: "Give it a minute to load, then try again." };
      // Starting it again would only be refused.
      if (f.kind === "busy" || f.kind === "stillRunning") return { kind: "busy", line: f.line };
      const log = f.log && !f.line.includes(f.log) ? `\n${f.log}` : "";
      const taken = portTakenWords(f.line);
      if (taken) return { kind: "failed", sentence: taken.sentence, detail: taken.detail + log };
      if (OURS_ON_PORT.test(f.line.trim()))
        return { kind: "failed", sentence: OURS_SENTENCE, detail: oursDetail(f.line) + log };
      return { kind: "failed", sentence: DID_NOT_START, detail: f.line + log };
    }
    case "noAnswer":
      return prev.kind === "busy" ? { kind: "failed", sentence: DID_NOT_START, detail: prev.line } : prev;
  }
}

/** A pasted address or phone link, as `rx_add` takes it; null when it is not one. The
 *  link's `?k=` stays (it is the UI key the shell keeps in the Keychain). */
export function parseAddress(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    return u.href;
  } catch {
    return null;
  }
}

// ----- the first-run sheet -----

/** Where a permission is changed: the Mac's System Settings, Windows' and the phone's Settings. */
export const SETTINGS_APP = "System Settings";
export const settingsApp = (platform: string | null): string =>
  platform === "ios" || platform === "android" || platform === "windows" ? "Settings" : SETTINGS_APP;

/** Where the tray icon lives: the Mac's menu bar, the system tray on Windows and Linux. */
export const trayPlace = (platform: string | null): string =>
  platform === "windows" || platform === "linux" ? "system tray" : "menu bar";

export const FIRST_RUN_KEY = "sessionpipe-gui.native.firstRun";

/** Once: when the shell says it was seen (firstRunDone), or this device remembers it. */
export function firstRunDue(settings: AppSettings | null, seenHere: boolean): boolean {
  if (settings?.firstRunDone !== undefined) return !settings.firstRunDone;
  return !seenHere;
}

/** Turning notifications on asks for permission then, never before; a refusal leaves the
 *  switch off and says where to change it. */
export async function notifyToggle(
  on: boolean,
  ask: () => Promise<NotifyStatus | null>,
  where = SETTINGS_APP,
): Promise<{ enabled: boolean; note: string | null }> {
  if (!on) return { enabled: false, note: null };
  const status = await ask();
  if (status === "granted") return { enabled: true, note: null };
  if (status === "denied") return { enabled: false, note: `Notifications are off for sessionpipe in ${where}.` };
  return { enabled: false, note: null };
}

// ----- one sound per prompt -----

/** Whether the Mac's own notification plays the sound for a new prompt of this kind (an
 *  attention's `kind`), so the page's toast for it plays none. The shell's rule, kept
 *  alike (apps/desktop macos/notify.rs on_needs_you, notifications.rs kind_on and content):
 *  the switch on, allowed by macOS, not paused, the window not in front, that kind on,
 *  and a kind macOS sounds for: a permission request or a question. An error and
 *  "Finished" are posted silently, so their toast keeps its sound. */
export function systemSounds(
  settings: AppSettings | null,
  status: NotifyStatus | null,
  kind: string,
  focused: boolean,
  now = Date.now(),
): boolean {
  const n = settings?.notifications;
  if (!n?.enabled || status !== "granted" || focused) return false;
  if (n.pausedUntil && Date.parse(n.pausedUntil) > now) return false;
  if (kind === "permission") return n.kinds?.permission ?? true;
  if (kind === "question" || kind === "elicitation") return n.kinds?.question ?? true;
  return false;
}

/** The suggested New session shortcut (NATIVE-SPEC §3.5). */
export const DEFAULT_HOTKEY = "Control+Alt+N";

// ----- Settings › App: the shortcut recorder -----

/** A global shortcut from a key press: at least one of ⌃ ⌥ ⌘ and a letter, digit or F-key
 *  (a bare key or ⇧ alone would take the key from every other app). */
export function hotkeyFrom(e: {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): string | null {
  const key = /^Key[A-Z]$/.test(e.code)
    ? e.code.slice(3).toLowerCase()
    : /^Digit[0-9]$/.test(e.code)
      ? e.code.slice(5)
      : /^F([1-9]|1[0-9])$/.test(e.key)
        ? e.key.toLowerCase()
        : e.code === "Space"
          ? "space"
          : null;
  if (!key) return null;
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return null;
  const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Command"].filter(
    Boolean,
  );
  return [...mods, key.length === 1 ? key.toUpperCase() : key === "space" ? "Space" : key.toUpperCase()].join("+");
}

/** An accelerator ("Control+Alt+N", "CmdOrCtrl+Shift+K") as the computer writes it: ⌃⌥N
 *  on a Mac, Ctrl+Alt+N on Windows and Linux, where ⌃⌥ means nothing (the order and the
 *  names are formatChord's in lib/shortcuts.ts). */
export function hotkeyLabel(h: string | null, platform: string | null = "macos"): string {
  if (!h) return "";
  const parts = h.split("+");
  const key = (parts.pop() ?? "").replace(/^Key(?=[A-Z]$)|^Digit(?=[0-9]$)/, "");
  const last = key.toLowerCase() === "space" ? "Space" : key.toUpperCase();
  if (platform === "windows" || platform === "linux") {
    // Command and Super are the Windows key (Super on Linux); CmdOrCtrl is Ctrl off a Mac.
    const meta = platform === "windows" ? "Win" : "Super";
    const word: Record<string, string> = {
      control: "Ctrl",
      ctrl: "Ctrl",
      cmdorctrl: "Ctrl",
      commandorcontrol: "Ctrl",
      alt: "Alt",
      option: "Alt",
      shift: "Shift",
      command: meta,
      cmd: meta,
      super: meta,
    };
    const order = ["Ctrl", "Alt", "Shift", meta];
    const mods = [...new Set(parts.map((p) => word[p.toLowerCase()] ?? ""))]
      .filter(Boolean)
      .sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return [...mods, last].join("+");
  }
  const sym: Record<string, string> = {
    control: "⌃",
    ctrl: "⌃",
    alt: "⌥",
    option: "⌥",
    shift: "⇧",
    command: "⌘",
    cmd: "⌘",
    super: "⌘",
    cmdorctrl: "⌘",
    commandorcontrol: "⌘",
  };
  const order = "⌃⌥⇧⌘";
  const mods = parts
    .map((p) => sym[p.toLowerCase()] ?? "")
    .sort((a, b) => order.indexOf(a) - order.indexOf(b))
    .join("");
  return mods + last;
}

/** A rejection the person caused (Cancel in the shell's own sheet): not an error to show. */
export const isCancel = (e: unknown): boolean => (e instanceof Error ? e.message : String(e)) === "cancelled";

// ----- Settings › About: the app's own update -----

export interface UpdateWords {
  state: string;
  version?: string;
  lastChecked?: string;
  error?: string;
  progress?: number;
}

/** The update row's one sentence. `appVersion` is said only where nothing beside the row
 *  says it (About's head does, and passes ""). A failure that kept its version was a
 *  download or an install; a check that failed has none. */
export function updateLine(appVersion: string, u: UpdateWords): string {
  switch (u.state) {
    case "checking":
      return "Checking…";
    case "downloading": {
      const pct = typeof u.progress === "number" ? ` ${Math.round(u.progress)}%` : "";
      return u.version ? `Downloading ${u.version}…${pct}` : `Downloading the update…${pct}`;
    }
    case "ready":
      return u.version ? `${u.version} is ready` : "An update is ready";
    case "error":
      return u.version ? `Couldn't update to ${u.version}` : "Couldn't check for updates";
    default:
      // Nothing has looked yet (the first seconds of a launch, or the automatic check off).
      if (!u.lastChecked) return "Not checked yet";
      return appVersion ? `Up to date · ${appVersion}` : "Up to date";
  }
}

/** "Checked just now" … "Checked 3 days ago", or "" before the first check. */
export function lastCheckedLine(iso: string | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((now - t) / 60_000));
  if (m < 1) return "Checked just now";
  if (m < 60) return `Checked ${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `Checked ${h} ${h === 1 ? "hour" : "hours"} ago`;
  const d = Math.floor(h / 24);
  return `Checked ${d === 1 ? "yesterday" : `${d} days ago`}`;
}

/** The caption under the update row: when it last looked, what the downloaded version
 *  brings (the words of a link, `updateNotes`), or why it failed. None while it works. */
export function updateHint(u: UpdateWords, now = Date.now()): string {
  switch (u.state) {
    case "checking":
    case "downloading":
      return "";
    case "ready":
      return u.version ? `What's new in ${u.version}` : "";
    case "error":
      return u.error ?? "";
    default: {
      const last = lastCheckedLine(u.lastChecked, now);
      return last ? `${last}.` : "";
    }
  }
}

/** The downloaded version's release notes, which the ready row's caption links to. */
export const updateNotes = (u: UpdateWords): string | null =>
  u.state === "ready" && u.version
    ? `https://github.com/spacesheep-dev/sessionpipe-gui/releases/tag/v${encodeURIComponent(u.version)}`
    : null;

/** The row's one button, or null while there is nothing to press: a check and a download
 *  end by themselves. Try again checks again (a failed download left nothing to install). */
export function updateButton(u: UpdateWords): "Check now" | "Try again" | "Install and relaunch" | null {
  switch (u.state) {
    case "checking":
    case "downloading":
      return null;
    case "ready":
      return "Install and relaunch";
    case "error":
      return "Try again";
    default:
      return "Check now";
  }
}
