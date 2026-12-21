// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core. `npx sessionpipe-gui`: start the receiver, print where to
// open it (with a QR code for a phone) and the one line that connects another
// machine. Ctrl-C stops it cleanly.
import { execFileSync, spawn } from "node:child_process";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { NODE_FLOOR, nodeSupported } from "../scripts/node-floor.mjs";
import { DEFAULT_PORT, type ExtraEntry, ROUTES, UI_KEY_PARAM } from "../shared/api.js";
import { type App, createApp } from "./app.js";
import {
  ConfigError,
  defaultStateDir,
  packageVersion,
  readGuiConfig,
  setDisabled,
  setEnabled,
  setTlsPreference,
} from "./config.js";
import { findExtra, formatCatalog, installableExtras } from "./extensions/catalog.js";
import { extraInstalled, installExtra } from "./extensions/extras.js";
import { InstallError } from "./extensions/install.js";
import { bundledDirs } from "./extensions/kind.js";
import { hostOf, notOpenedBy } from "./http/guard.js";
import { lanAddresses } from "./http/net.js";
import { runKeyCommand } from "./keyCommand.js";
import { DEFAULT_HOST, listenErrorMessage } from "./listen-error.js";
import { addPlugin, formatPluginList, linkPlugin, listPlugins, removePlugin } from "./plugins/index.js";
import { readRunFile, releaseRunFile, writeRunFile } from "./runfile.js";
import { processEnv, runService, type Verb } from "./service/index.js";
import { sameMachine } from "./setup/index.js";
import { addSkin, formatSkinList, linkSkin, listSkins, removeSkin } from "./skins/index.js";
import { addTheme, formatList, linkTheme, listThemes, removeTheme } from "./themes/index.js";
import { certsProblem, ensureCerts, localHostname, readCerts, resetCerts, TlsError } from "./tls/certs.js";

// Before anything else: an old Node fails somewhere deep with a stack trace; say it plainly.
// (Imports are hoisted above this line, but the two external ones load on any Node.)
if (!nodeSupported(process.versions.node)) {
  process.stderr.write(`sessionpipe-gui needs ${NODE_FLOOR} (you have v${process.versions.node})\n`);
  process.exit(1);
}

const HELP = `sessionpipe-gui ${packageVersion()} — a sessionpipe receiver with a live board

usage: sessionpipe-gui [options]

  --port N          listen on port N (default ${DEFAULT_PORT})
  --host H          bind address (default 0.0.0.0: this machine and the LAN)
  --state DIR       where events and config live (default ~/.local/state/sessionpipe-gui)
  --no-outbox       do not tail this machine's sessionpipe outbox
  --outbox DIR      tail a sessionpipe state dir other than the default one
  --keep-days N     events older than N days keep a shorter preview in memory (default 14; 0 = whole)
  --demo            generate synthetic sessions so the board is never empty
  --replay FILE     replay a sessionpipe JSONL file (--speed N: 0 = at once, 1 = real time; idle gaps capped at 10 s)
  --speed N         demo / replay speed
  --tls             TLS mode: the same port also answers https with a certificate from
                    the GUI's own local CA, so passkeys work from a phone (needs openssl);
                    remembered in config.json until --no-tls
  --no-tls          turn TLS mode off again (remembered)
  --rp-id HOST      WebAuthn rp id control passkeys are made for (default localhost;
                    with --tls, this machine's <name>.local; with --public-url, its host)
  --public-url URL  reached from anywhere: the https origin a reverse proxy on this
                    machine serves (Tailscale: "tailscale serve --bg 7373", then
                    https://<name>.<tailnet>.ts.net); remembered until --no-public-url.
                    Passkeys are made for its host; the proxy's X-Forwarded-* are trusted
  --no-public-url   forget the public url (remembered)
  --allow-host NAME another name this machine is opened by from itself (its hostname, an
                    /etc/hosts alias, a name your network's DNS gives it); may be
                    repeated. localhost, any address and the <name>.local name of --tls
                    are known already
  --test-door       loopback-only test door for the conformance runner
  --themes-dir DIR  where views (themes) are installed (default <state>/themes)
  --plugins-dir DIR where plugins are installed (default <state>/plugins)
  --skins-dir DIR   where skins are installed (default <state>/skins)
  --bundled-dir DIR where the views that ship with the GUI are (default dist/bundled/views);
                    the bundled skins and plugins are in skins/ and plugins/ beside it
  --search-home DIR session search reads agent history (~/.claude*, ~/.codex, ~/.gemini)
                    under DIR instead of your home; also SPGUI_SEARCH_HOME. With --demo and
                    neither, no history is read (demos and screenshots stay synthetic)
  --open            open the board in the browser
  --quiet           no banner
  --version         print the version
  --help            this

views (themes: pages kept outside the GUI, loaded by the board at runtime):

  sessionpipe-gui view list                  installed views
  sessionpipe-gui view add <source>          install: a folder, a .tgz/.zip (path or URL),
                                             an npm package name or a git URL
  sessionpipe-gui view link <folder>         link a folder in place, for development
  sessionpipe-gui view remove <id>           uninstall
  sessionpipe-gui view disable|enable <id>   hide a view (Canvas and Office ship bundled and
                                             cannot be removed) or show it again
  "theme" is an alias of "view". --state DIR / --themes-dir DIR apply to these too.

plugins (server-side code that reacts to events: notifications, suggested answers):

  sessionpipe-gui plugin list|add|link|remove  the same verbs; folders under <state>/plugins,
                                             settings on the Views page; --plugins-dir DIR
  sessionpipe-gui plugin enable|disable <id> turn one on or off. ping-a-human ships bundled
                                             and is off until you enable it (then set its
                                             Telegram token on the Views page)

skins (tokens, fonts, radius, density and an optional stylesheet; no code):

  sessionpipe-gui skin list|add|link|remove    the same verbs; folders under <state>/skins,
                                             picked in the page's quick settings; --skins-dir DIR
  sessionpipe-gui skin disable|enable <id>   hide an installed skin from the popover or
                                             show it again
  Plain color-theme JSON files in <state>/color-themes/*.json still work and are listed
  with the skins; see docs/skin-authoring.md and docs/color-theme.example.json.

extras (the official views, skins and plugins; every one ships inside the GUI):

  sessionpipe-gui extras list                catalogue: id, kind, one line, size, state
  sessionpipe-gui extras add <id|all>        nothing to do today: all of them are bundled
  The same list is on the Views page. \`npm run bundle:sync\` in a checkout refreshes the
  bundled copies from the themes repo beside it.

A view is code running in the board page with access to everything it shows. A plugin
is code running in the receiver process with everything this machine has. Only install
what you trust, from people you trust. A skin runs no code.

search (every session's prompts, replies and tool calls; works offline, no browser):

  sessionpipe-gui search "<query>" [--agent a] [--machine m] [--repo r] [--since 7d]
                         [--until d] [--in f] [--source s] [--newest] [--limit n] [--json]
                                             "a phrase", -without, pre*, and the same filters
                                             as the page (agent: machine: repo: since: …);
                                             exit 0 with results, 1 with none
  sessionpipe-gui index [--rebuild] [--status] [--verify]
                                             bring the search index up to date (asks the
                                             running GUI when there is one)

service (the receiver in the background: started at login; on macOS and Linux also
         restarted if it stops):

  sessionpipe-gui service install            a LaunchAgent (macOS, dev.spacesheep.sessionpipe-gui),
                                             a systemd --user unit (Linux) or a scheduled
                                             task at your logon (Windows, under \\sessionpipe\\
                                             in Task Scheduler; no admin) running this
                                             node and this sessionpipe-gui; --port N,
                                             --state DIR and --host H as for the receiver,
                                             receiver options after -- passed on. A service
                                             of ours already there is upgraded in place (its
                                             options kept unless flags say otherwise, then
                                             restarted), and so is one still running another
                                             version of this same install; one that runs
                                             something else, a receiver on the port that
                                             isn't the service's, or another program there,
                                             is refused. A newer one that runs from elsewhere,
                                             or a developer's checkout, is kept (a newer one
                                             unless --downgrade); --if-installed never
                                             installs one and never moves one back.
                                             --port-fallback (what the desktop app passes):
                                             a sessionpipe-gui already running on the port,
                                             or named by a run.json, is used as it is (exit
                                             0, nothing installed); a port another program
                                             holds is passed over for the next free one, up
                                             to 26 ports on, and the service keeps it (as
                                             with --port). Exit 4: it stopped the old
                                             receiver and the new one isn't running; exit 5
                                             (--if-installed): it did nothing. One install
                                             or uninstall at a time (a lock in the default
                                             state folder)
  sessionpipe-gui service uninstall          stop it and remove it
  sessionpipe-gui service status             the label, pid, running version, port and url
                                             (exit 3: not running)
  --dry-run prints the file and the commands and changes nothing. Logs go to
  <state>/service.log.
  A running receiver writes <state>/run.json (port, pid, version, url) so the desktop
  app finds it on any port; it is removed when the receiver stops.

key (the board's key: what the phone link, the QR code and a browser's cookie carry):

  sessionpipe-gui key renew                  a new key for the board in this state folder:
                                             the receiver serving it takes it at once; with
                                             none, config.json holds it for the next start.
                                             Phones and browsers that came in by the old
                                             link are asked for the new one, which Connect
                                             shows. It prints no key, and changes nothing in
                                             a folder with no board. --state DIR and --port N
                                             as for the receiver

tls (passkeys from a phone; README "Passkeys from a phone"):

  sessionpipe-gui tls status                 hostname, names in the certificate, expiry,
                                             the CA fingerprint and the file paths; for a
                                             broken set, the file at fault and what the
                                             next --tls start does about it (exit 2)
  sessionpipe-gui tls trust                  macOS: add the CA to your login keychain
                                             (security add-trusted-cert; asks for your password)
  sessionpipe-gui tls reset                  delete the CA and the certificate; the next
                                             --tls start makes new ones (phones trust again)
  With --tls the rp id is <name>.local and passkeys work only on https://<name>.local:PORT,
  on the phone and on this machine; http://localhost still serves everything else. The
  name is mDNS: macOS advertises it itself, Linux needs avahi-daemon, Windows 10+ resolves it.
`;

interface Args {
  port?: number;
  host?: string;
  state?: string;
  outbox: boolean;
  outboxPath?: string;
  keepDays?: number;
  demo: boolean;
  replay?: string;
  speed?: number;
  rpId?: string;
  /** `--public-url URL` a string; `--no-public-url` null; neither undefined (the remembered one). */
  publicUrl?: string | null;
  testDoor: boolean;
  /** `--allow-host NAME`, each one. */
  allowHosts?: string[];
  open: boolean;
  quiet: boolean;
  themesDir?: string;
  pluginsDir?: string;
  skinsDir?: string;
  bundledDir?: string;
  /** --search-home DIR: where session search reads agent history. */
  searchHome?: string;
  /** `view|theme|plugin|skin <verb> [arg]`: a subcommand instead of the server. */
  ext?: { kind: "view" | "plugin" | "skin"; verb: string; arg?: string };
  /** `extras list|add <id|all>`: a subcommand instead of the server. */
  extras?: { verb: string; arg?: string };
  /** `--tls` true, `--no-tls` false, neither: whatever config.json remembers. */
  tls?: boolean;
  /** `tls <verb>`: a subcommand instead of the server. */
  tlsCommand?: string;
  /** `key <verb>`: a subcommand instead of the server. */
  keyCommand?: string;
  /** `service install|uninstall|status`: a subcommand instead of the server. */
  service?: Verb;
  /** `[flags] search|index …`: session search, given the flags before the verb and the
   *  words after it (main() sends `search`/`index` as the first word straight there). */
  search?: { sub: "search" | "index"; argv: string[] };
  dryRun: boolean;
  /** `service install --downgrade`: an older CLI may replace a newer service. */
  downgrade: boolean;
  /** `service install --if-installed`: upgrade a service of ours, install none. */
  ifInstalled: boolean;
  /** `service install --port-fallback`: use a receiver of ours as it is; move past another
   *  program's port. */
  portFallback: boolean;
  /** After `--` (service install only): passed on to the service's receiver. */
  extra?: string[];
}

/** Digits only: Number() reads "" and "  " as 0 (a random port, keep whole) and "0x1F90"
 *  or "1e4" as numbers other than the ones typed. Anything else is NaN, which the range
 *  check after it refuses. */
const digits = (v: string): number => (/^\d+$/.test(v) ? Number(v) : Number.NaN);

/** `--rp-id`: a host name alone. Passkeys are made for it and the origin is
 *  https://<rp id>:<port>, so "https://host", "host:7373", "host/x" or "user@host" would
 *  start a receiver no browser makes a passkey for. An IP address is taken as given (the
 *  caller checks isIP first). The URL parse refuses what is not a host at all. */
function bareHost(v: string): boolean {
  if (/[\s/\\?#@]|:\d*$/.test(v)) return false;
  try {
    new URL(`https://${v}`);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv: string[]): Args | "help" | "version" {
  const a: Args = {
    outbox: true,
    demo: false,
    testDoor: false,
    open: false,
    quiet: false,
    dryRun: false,
    downgrade: false,
    ifInstalled: false,
    portFallback: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!;
    const next = (): string => {
      const v = argv[++i];
      // `--host --no-tls` (or `--port "$UNSET" --state …` read by a script) is a flag
      // missing its value, not a host called "--no-tls".
      if (v === undefined || v.startsWith("--")) fail(`${f} needs a value`);
      return v;
    };
    switch (f) {
      case "--help":
      case "-h":
        return "help";
      case "--version":
      case "-v":
        return "version";
      case "--port":
        a.port = digits(next());
        if (!Number.isInteger(a.port) || a.port < 0 || a.port > 65535) fail("--port needs a number 0–65535");
        break;
      case "--host":
        a.host = next();
        break;
      case "--state":
        a.state = next();
        break;
      case "--no-outbox":
        a.outbox = false;
        break;
      case "--outbox":
        a.outboxPath = next();
        break;
      case "--keep-days":
        a.keepDays = digits(next());
        if (!Number.isInteger(a.keepDays) || a.keepDays < 0) fail("--keep-days needs a whole number of days");
        break;
      case "--demo":
        a.demo = true;
        break;
      case "--replay":
        a.replay = next();
        break;
      case "--speed":
        a.speed = Number(next());
        if (!Number.isFinite(a.speed) || a.speed < 0) fail("--speed needs a number ≥ 0");
        break;
      case "--public-url":
        a.publicUrl = next();
        break;
      case "--no-public-url":
        a.publicUrl = null;
        break;
      case "--rp-id":
        a.rpId = next();
        if (!a.rpId.trim()) fail("--rp-id needs a host name");
        if (!isIP(a.rpId) && !bareHost(a.rpId)) fail(`--rp-id is a host name, no scheme, port or path: ${a.rpId}`);
        break;
      case "--allow-host": {
        // Compared as the guard reads a Host header (guard.ts hostName): a port and case
        // are dropped, so "studio.lan:8443" is taken; "https://studio.lan", "*.lan",
        // "a.lan,b.lan", 0.0.0.0 or "" would start a receiver that never answers to it.
        const v = next();
        if (!v.trim()) fail("--allow-host needs a host name");
        // A bare IPv6 address is read in brackets, as a Host header carries it.
        const h = hostOf(isIP(v.trim()) === 6 ? `[${v.trim()}]` : v);
        if (!h || !/^[a-z0-9._:-]+$/.test(h) || notOpenedBy(h))
          fail(`--allow-host is a name this machine is opened by, a port at most: ${v}`);
        a.allowHosts = [...(a.allowHosts ?? []), v];
        break;
      }
      case "--tls":
        a.tls = true;
        break;
      case "--no-tls":
        a.tls = false;
        break;
      case "tls":
        if (a.tlsCommand !== undefined) fail("one tls command at a time");
        a.tlsCommand = argv[++i] ?? "";
        break;
      case "key":
        if (a.keyCommand !== undefined) fail("one key command at a time");
        a.keyCommand = argv[++i] ?? "";
        break;
      case "--test-door":
        a.testDoor = true;
        break;
      case "--themes-dir":
        a.themesDir = next();
        break;
      case "--plugins-dir":
        a.pluginsDir = next();
        break;
      case "--skins-dir":
        a.skinsDir = next();
        break;
      case "--bundled-dir":
        a.bundledDir = next();
        break;
      case "--search-home":
        a.searchHome = path.resolve(next());
        break;
      case "theme":
      case "view":
      case "plugin":
      case "skin":
        if (a.ext) fail("one view / plugin / skin command at a time");
        a.ext = { kind: f === "plugin" || f === "skin" ? f : "view", verb: argv[++i] ?? "" };
        if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) a.ext.arg = argv[++i];
        break;
      case "extras":
        if (a.extras) fail("one extras command at a time");
        a.extras = { verb: argv[++i] ?? "list" };
        if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) a.extras.arg = argv[++i];
        break;
      case "service": {
        if (a.service) fail("one service command at a time");
        const verb = argv[++i] ?? "status";
        if (verb !== "install" && verb !== "uninstall" && verb !== "status")
          fail(`unknown service command "${verb}" (install, uninstall, status)`);
        a.service = verb;
        break;
      }
      case "search":
      case "index": {
        // After another command (`tls status search`) it is a stray word, as it always was.
        if (a.ext || a.extras || a.tlsCommand !== undefined || a.keyCommand !== undefined || a.service)
          fail(`unknown option ${f} (try --help)`);
        // Before it (`--state DIR search q`) only --state and --search-home mean anything to
        // search; each was read above with its value, so any other word here is a flag.
        for (let j = 0; j < i; j += 2)
          if (argv[j] !== "--state" && argv[j] !== "--search-home") fail(`unknown option ${argv[j]} (try ${f} --help)`);
        // The last one given wins, as for every other verb: one after the verb over one before.
        const rest = argv.slice(i + 1);
        const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
        const before = (name: string, v: string | undefined) =>
          v !== undefined && !own.includes(name) ? [name, v] : [];
        a.search = {
          sub: f,
          argv: [...before("--state", a.state), ...before("--search-home", a.searchHome), ...rest],
        };
        i = argv.length;
        break;
      }
      case "--dry-run":
        a.dryRun = true;
        break;
      case "--downgrade":
        a.downgrade = true;
        break;
      case "--if-installed":
        a.ifInstalled = true;
        break;
      case "--port-fallback":
        a.portFallback = true;
        break;
      case "--":
        if (a.service !== "install") fail("-- is only for `service install` (receiver options for the service)");
        a.extra = argv.slice(i + 1);
        i = argv.length;
        break;
      case "--open":
        a.open = true;
        break;
      case "--quiet":
      case "-q":
        a.quiet = true;
        break;
      default:
        fail(`unknown option ${f} (try --help)`);
    }
  }
  return a;
}

function fail(msg: string): never {
  process.stderr.write(`sessionpipe-gui: ${msg}\n`);
  process.exit(2);
}

async function banner(app: App): Promise<string> {
  const info = app.info();
  const lines: string[] = [];
  lines.push(`sessionpipe-gui ${info.version} · ${app.stateDir}`);
  lines.push("");
  // Not set up yet (no event, no TLS mode, or this machine's daemon not paired): the
  // setup page first, since that is where a first run should go.
  const pairedHere = [...app.control.machines().keys()].some((n) => sameMachine(n, os.hostname()));
  if (app.store.stats().events === 0 || !info.tls || !pairedHere) {
    lines.push(`  setup   ${info.urls.local}/setup   (first run: your sessions, https, pairing, your phone)`);
  }
  lines.push(`  local   ${info.urls.local}`);
  for (const u of info.urls.lan) lines.push(`  network ${u}/?${UI_KEY_PARAM}=${info.uiKey}`);
  if (info.tls) {
    lines.push(
      `  https   ${info.tls.httpsUrl}/?${UI_KEY_PARAM}=${info.uiKey}   (passkeys; rp id ${info.control.rpId})`,
    );
    lines.push(`  trust   ${info.urls.lan[0] ?? info.urls.local}${ROUTES.trust}   CA ${info.tls.caFingerprint}`);
  }
  if (info.remote) {
    lines.push(
      `  anywhere ${info.remote.url}/?${UI_KEY_PARAM}=${info.uiKey}   (through your proxy; passkeys; rp id ${info.control.rpId})`,
    );
  }
  // With TLS on the QR opens the trust page (plain http), which installs the CA and then
  // forwards to the https origin: a fresh phone never meets a certificate warning first.
  const phoneUrl = info.urls.lan[0]
    ? `${info.urls.lan[0]}${info.tls ? ROUTES.trust : "/"}?${UI_KEY_PARAM}=${info.uiKey}`
    : null;
  if (phoneUrl) {
    lines.push("");
    lines.push(
      info.tls
        ? "  on a phone, scan this (same Wi-Fi; it starts with the trust steps):"
        : "  on a phone, scan this (same Wi-Fi):",
    );
    const qr = await QRCode.toString(phoneUrl, { type: "terminal", small: true });
    for (const l of qr.split("\n")) lines.push(`  ${l}`);
  }
  // No LAN URL (a loopback --host, or no network): the sink command reaches this machine only.
  lines.push(info.urls.lan.length ? "  from another machine:" : "  from this machine:");
  lines.push(`    ${info.sinkCommand}`);
  if (info.remote) {
    lines.push("  from a machine anywhere (through the proxy):");
    lines.push(`    ${info.remote.sinkCommand}`);
    lines.push(`    ${info.remote.connectCommand}`);
  }
  lines.push("");
  if (info.sources.outbox) {
    lines.push(`  outbox  tailing ${info.sources.outbox.path} (${info.sources.outbox.sessions} sessions)`);
  } else lines.push("  outbox  not tailed (--no-outbox)");
  if (info.sources.demo) lines.push("  demo    on");
  if (!info.tls) lines.push("  tls     off (passkeys from a phone need it: --tls)");
  lines.push("");
  lines.push("  Ctrl-C to stop");
  return `${lines.join("\n")}\n`;
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  } catch {}
}

/** `sessionpipe-gui view|theme|plugin|skin list|add|link|remove`. Prints what it did; exits 1 on a problem. */
async function extensionCommand(parsed: Args): Promise<void> {
  const { kind, verb, arg } = parsed.ext!;
  const stateDir = parsed.state ?? defaultStateDir();
  const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
  const bundled = bundledDirs(parsed.bundledDir);
  const disabled = () => readGuiConfig(stateDir).disabled ?? [];
  const pluginOpts = () => ({ bundledDir: bundled.plugin, lists: () => readGuiConfig(stateDir) });
  const skinOpts = () => ({ bundledDir: bundled.skin, disabled });
  const viewOpts = () => ({ bundledDir: bundled.view, disabled });
  const ops =
    kind === "plugin"
      ? {
          noun: "plugin",
          dir: parsed.pluginsDir ?? path.join(stateDir, "plugins"),
          list: (dir: string) => formatPluginList(dir, listPlugins(dir, pluginOpts())),
          ids: (dir: string) => listPlugins(dir, pluginOpts()).map((p) => p.id),
          add: addPlugin,
          link: linkPlugin,
          remove: (dir: string, id: string) => removePlugin(dir, id, pluginOpts()),
          off: (id: string) => `${id} is off: it will not run; \`plugin enable ${id}\` turns it on`,
          on: (id: string) => `${id} is on: it starts with the receiver (a running one picks it up on Reload plugins)`,
        }
      : kind === "skin"
        ? {
            noun: "skin",
            dir: parsed.skinsDir ?? path.join(stateDir, "skins"),
            list: (dir: string) => formatSkinList(dir, listSkins(dir, skinOpts())),
            ids: (dir: string) => listSkins(dir, skinOpts()).map((s) => s.id),
            add: addSkin,
            link: linkSkin,
            remove: (dir: string, id: string) => removeSkin(dir, id, skinOpts()),
            off: (id: string) =>
              `${id} is off: hidden from the appearance popover; \`skin enable ${id}\` brings it back`,
            on: (id: string) => `${id} is on`,
          }
        : {
            noun: "view",
            dir: parsed.themesDir ?? path.join(stateDir, "themes"),
            list: (dir: string) => formatList(dir, listThemes(dir, viewOpts())),
            ids: (dir: string) => listThemes(dir, viewOpts()).map((t) => t.id),
            add: addTheme,
            link: linkTheme,
            remove: (dir: string, id: string) => removeTheme(dir, id, viewOpts()),
            off: (id: string) => `${id} is off: hidden from the rail; \`view enable ${id}\` brings it back`,
            on: (id: string) => `${id} is on`,
          };
  try {
    switch (verb) {
      case "disable":
      case "enable": {
        if (!arg) fail(`${ops.noun} ${verb} needs an id (see \`${ops.noun} list\`)`);
        if (!ops.ids(ops.dir).includes(arg)) fail(`no ${ops.noun} "${arg}" (see \`${ops.noun} list\`)`);
        const cfg = readGuiConfig(stateDir);
        const key = `${ops.noun}:${arg}`;
        // A view keeps its `disabled` entry alone; a plugin or skin goes through both lists,
        // since a bundled plugin is off until `enabled` names it.
        if (kind === "view") setDisabled(stateDir, cfg, key, verb === "disable");
        else setEnabled(stateDir, cfg, key, verb === "enable");
        out(verb === "disable" ? ops.off(arg) : ops.on(arg));
        return;
      }
      case "list":
      case "ls":
        out(ops.list(ops.dir));
        return;
      case "add":
      case "install":
        if (!arg) fail(`${ops.noun} add needs a source: a folder, a .tgz/.zip, an npm package or a git URL`);
        out((await ops.add(ops.dir, arg)).message);
        return;
      case "link":
        if (!arg) fail(`${ops.noun} link needs a folder`);
        out(ops.link(ops.dir, arg).message);
        return;
      case "remove":
      case "rm":
        if (!arg) fail(`${ops.noun} remove needs an id (see \`${ops.noun} list\`)`);
        out(ops.remove(ops.dir, arg).message);
        return;
      default:
        fail(`unknown ${ops.noun} command "${verb}" (list, add, link, remove, disable, enable)`);
    }
  } catch (e) {
    if (e instanceof InstallError) {
      process.stderr.write(`sessionpipe-gui: ${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }
}

/** `sessionpipe-gui extras list|add <id|all>`: the catalogue; `add` installs an entry that
 *  is not bundled, of which there are none today. */
async function extrasCommand(parsed: Args): Promise<void> {
  const { verb, arg } = parsed.extras!;
  const stateDir = parsed.state ?? defaultStateDir();
  const dirs = {
    themes: parsed.themesDir ?? path.join(stateDir, "themes"),
    skins: parsed.skinsDir ?? path.join(stateDir, "skins"),
    plugins: parsed.pluginsDir ?? path.join(stateDir, "plugins"),
    bundled: parsed.bundledDir,
  };
  const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
  switch (verb) {
    case "list":
    case "ls":
      out(formatCatalog((e) => extraInstalled(dirs, e)));
      out(
        installableExtras().length
          ? "`extras add <id>` installs one from npm; `extras add all` every one that is not bundled."
          : "Every one ships inside the GUI: nothing to install. ping-a-human is off until `plugin enable ping-a-human`.",
      );
      return;
    case "add":
    case "install": {
      if (!arg) fail("extras add needs an id from `extras list`, or `all`");
      if (arg === "all" && installableExtras().length === 0) {
        out("Every extra ships inside the GUI already: nothing to install.");
        out("Skins are in the appearance popover; `plugin enable ping-a-human` turns the Telegram plugin on.");
        return;
      }
      const wanted = arg === "all" ? installableExtras() : [findExtra(arg)];
      if (wanted[0] === undefined) fail(`no extra "${arg}" (see \`extras list\`)`);
      let failed = 0;
      for (const entry of wanted as ExtraEntry[]) {
        if (entry.bundled) {
          out(
            entry.kind === "plugin"
              ? `${entry.id}: bundled with the GUI, nothing to install; \`plugin enable ${entry.id}\` turns it on`
              : `${entry.id}: bundled with the GUI, nothing to install`,
          );
          continue;
        }
        out(`${entry.id}: installing ${entry.npm}…`);
        try {
          out((await installExtra(dirs, entry)).message);
        } catch (e) {
          if (!(e instanceof InstallError)) throw e;
          failed++;
          process.stderr.write(`sessionpipe-gui: ${entry.id}: ${e.message}\n`);
        }
      }
      if (failed) process.exit(1);
      out("A skin shows in the appearance popover after Reload; a plugin on the Views page after Reload plugins.");
      return;
    }
    default:
      fail(`unknown extras command "${verb}" (list, add)`);
  }
}

/** `sessionpipe-gui tls status|trust|reset`. */
function tlsCommand(parsed: Args): void {
  const verb = parsed.tlsCommand!;
  const stateDir = parsed.state ?? defaultStateDir();
  const dir = path.join(stateDir, "tls");
  const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
  const hostname = localHostname();
  switch (verb) {
    case "status": {
      const cfg = readGuiConfig(stateDir);
      out(`tls mode   ${cfg.tls ? "on (remembered; --no-tls turns it off)" : "off (start with --tls)"}`);
      out(`hostname   ${hostname}`);
      // A set that is there but broken is named, not reported as "none yet" (and an
      // unreadable file is not read again below, where it would throw).
      const broken = certsProblem(dir);
      if (broken) {
        const reset = `\`sessionpipe-gui tls reset\`${parsed.state ? " (with the same --state)" : ""}`;
        const next = {
          ca: "The next --tls start makes a new CA and server certificate; phones must trust the new CA again.",
          server: "The next --tls start makes a new server certificate from the same CA; phones need nothing new.",
          folder: "The next --tls start makes the folder readable again (mode 700) and checks the files in it.",
          "by-hand": `Fix it by hand, or run ${reset} and the next --tls start makes a new CA, which phones must trust again.`,
        }[broken.repair];
        fail(`the certificates under ${dir} cannot be used: ${broken.problem}. ${next}`);
      }
      const m = readCerts(dir);
      if (!m) {
        out(`certs      none yet under ${dir} (made on the first --tls start)`);
        return;
      }
      out(`names      ${m.sans.join(", ")}`);
      if (!m.sans.includes(`DNS:${hostname}`)) {
        out(`           (the certificate was made for ${m.hostname}; it is re-issued at the next start)`);
      }
      out(`expires    server ${m.serverExpiresAt.slice(0, 10)} · CA ${m.caExpiresAt.slice(0, 10)}`);
      out(`CA sha256  ${m.caFingerprint}`);
      out(`files      ${m.caCertPath}`);
      out(`           ${m.caKeyPath}`);
      out(`           ${m.serverCertPath}`);
      out(`           ${m.serverKeyPath}`);
      return;
    }
    case "trust": {
      let m = readCerts(dir);
      if (!m) {
        try {
          m = ensureCerts(dir, { addresses: lanAddresses() });
        } catch (e) {
          if (e instanceof TlsError) fail(e.message);
          throw e;
        }
      }
      if (process.platform === "win32") {
        out(`On Windows add the CA by hand: ${m.caCertPath}`);
        out(`  certutil -user -addstore Root "${m.caCertPath}"   (Windows asks once; Edge and Chrome read this store)`);
        out("  or open ca.crt → Install Certificate… → Current User → Trusted Root Certification Authorities.");
        out("  Firefox keeps its own store: Settings → Privacy & Security → Certificates → Authorities → Import.");
        return;
      }
      if (process.platform !== "darwin") {
        out(`On this platform add the CA by hand: ${m.caCertPath}`);
        out(
          "  Debian/Ubuntu: sudo cp ca.crt /usr/local/share/ca-certificates/sessionpipe-gui.crt && sudo update-ca-certificates",
        );
        out("  Fedora/RHEL:   sudo trust anchor ca.crt");
        out("  Firefox and Chrome keep their own store: Settings → Certificates → Authorities → Import.");
        return;
      }
      const keychain = path.join(process.env.HOME ?? "~", "Library", "Keychains", "login.keychain-db");
      out(`Adding "sessionpipe-gui local CA · ${m.hostname}" to ${keychain} (macOS asks for your password)…`);
      try {
        // The user trust domain (no -d): -d is the admin domain, which needs sudo and
        // otherwise imports the certificate without any trust setting.
        execFileSync(
          "security",
          ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-p", "basic", "-k", keychain, m.caCertPath],
          { stdio: "inherit" },
        );
        const dump = execFileSync("security", ["dump-trust-settings"], { encoding: "utf8" });
        if (!dump.includes("sessionpipe-gui local CA"))
          fail(
            `The certificate was imported but has no trust setting. By hand: open ${m.caCertPath} in Keychain Access and set "Always Trust" for SSL.`,
          );
      } catch {
        fail(
          `security add-trusted-cert did not finish. By hand: open ${m.caCertPath} in Keychain Access and set "Always Trust" for SSL.`,
        );
      }
      out(`Trusted. Open https://${m.hostname}:${parsed.port ?? DEFAULT_PORT}/ in this Mac's browser.`);
      return;
    }
    case "reset": {
      out(
        resetCerts(dir)
          ? `Deleted ${dir}; the next --tls start makes a new CA (phones must trust it again).`
          : `Nothing under ${dir}.`,
      );
      return;
    }
    default:
      fail(`unknown tls command "${verb}" (status, trust, reset)`);
  }
}

/** `search …` / `index …`: session search from a terminal (server/search/cli.ts). */
async function searchCommand(sub: "search" | "index", rest: string[]): Promise<void> {
  const { runIndexCli, runSearchCli } = await import("./search/cli.js");
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const home = flag("--search-home") ?? process.env.SPGUI_SEARCH_HOME;
  const io = {
    stdout: process.stdout,
    stderr: process.stderr,
    stateDir: path.resolve(flag("--state") ?? defaultStateDir()),
    home: home ? path.resolve(home) : undefined,
  };
  const code = await (sub === "search" ? runSearchCli : runIndexCli)(rest, io);
  process.exitCode = code;
  // Nothing should hold the loop open now; if something does, do not hang the terminal.
  setTimeout(() => process.exit(code), 2000).unref();
}

async function main(): Promise<void> {
  const sub = process.argv[2];
  if (sub === "search" || sub === "index") return searchCommand(sub, process.argv.slice(3));
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (parsed === "version") {
    process.stdout.write(`${packageVersion()}\n`);
    return;
  }
  if (parsed.search) return searchCommand(parsed.search.sub, parsed.search.argv);
  if (parsed.ext) return extensionCommand(parsed);
  if (parsed.extras) return extrasCommand(parsed);
  if (parsed.tlsCommand !== undefined) return tlsCommand(parsed);
  if (parsed.keyCommand !== undefined) {
    process.exitCode = await runKeyCommand(parsed.keyCommand, {
      stateDir: parsed.state ?? defaultStateDir(),
      stdout: process.stdout,
      stderr: process.stderr,
      ...(parsed.port !== undefined ? { probePort: parsed.port } : {}),
    });
    return;
  }
  const installOnly = [
    parsed.downgrade && "--downgrade",
    parsed.ifInstalled && "--if-installed",
    parsed.portFallback && "--port-fallback",
  ].find(Boolean);
  if (installOnly && parsed.service !== "install") fail(`${installOnly} is only for \`service install\``);
  if (parsed.service) {
    process.exitCode = await runService(
      {
        verb: parsed.service,
        port: parsed.port,
        host: parsed.host,
        state: parsed.state,
        extra: parsed.extra,
        dryRun: parsed.dryRun,
        downgrade: parsed.downgrade,
        ifInstalled: parsed.ifInstalled,
        portFallback: parsed.portFallback,
      },
      processEnv(defaultStateDir()),
    );
    return;
  }
  if (parsed.dryRun) fail("--dry-run is only for `service install|uninstall`");
  const t0 = Date.now();
  // --tls / --no-tls are remembered in config.json; a bare start uses the remembered choice.
  const stateDir = parsed.state ?? defaultStateDir();
  const tls =
    parsed.tls === undefined
      ? readGuiConfig(stateDir).tls === true
      : setTlsPreference(stateDir, readGuiConfig(stateDir), parsed.tls).tls === true;
  let app: App;
  try {
    app = await createApp({
      port: parsed.port,
      host: parsed.host,
      stateDir: parsed.state,
      outbox: parsed.outbox,
      outboxPath: parsed.outboxPath,
      keepDays: parsed.keepDays,
      demo: parsed.demo,
      replay: parsed.replay,
      speed: parsed.speed,
      rpId: parsed.rpId,
      publicUrl: parsed.publicUrl,
      testDoor: parsed.testDoor,
      allowHosts: parsed.allowHosts,
      quiet: parsed.quiet,
      themesDir: parsed.themesDir,
      pluginsDir: parsed.pluginsDir,
      skinsDir: parsed.skinsDir,
      bundledDir: parsed.bundledDir,
      tls,
      // History search reads the real home only when asked to run for real: a demo without
      // --search-home reads none (SEARCH-SPEC D14), and only the bundle forks the indexer.
      searchHome:
        parsed.searchHome ??
        (process.env.SPGUI_SEARCH_HOME ? path.resolve(process.env.SPGUI_SEARCH_HOME) : undefined) ??
        (parsed.demo ? undefined : os.homedir()),
      searchCliPath: import.meta.url.endsWith(".js") ? fileURLToPath(import.meta.url) : undefined,
    });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const listenError = listenErrorMessage(err, parsed.host ?? DEFAULT_HOST, parsed.port ?? DEFAULT_PORT);
    if (listenError) fail(listenError);
    if (err instanceof TlsError) fail(`${err.message}\n(--no-tls starts without TLS mode)`);
    fail(err.message);
  }
  if (!parsed.quiet) {
    process.stdout.write(await banner(app));
    const s = app.store.stats();
    process.stdout.write(`  ready in ${Date.now() - t0} ms · ${s.sessions} sessions · ${s.events} events\n\n`);
  }
  if (parsed.open) openBrowser(app.info().urls.local);
  // run.json: how the desktop app finds a receiver on a port other than the default.
  // Removed on a clean stop; a crash leaves a dead pid, which readers ignore. Another
  // receiver already running on this state dir gets its entry back when this one stops.
  const previous = readRunFile(app.stateDir);
  try {
    writeRunFile(app.stateDir, {
      port: app.port,
      pid: process.pid,
      version: packageVersion(),
      url: app.url,
      startedAt: new Date().toISOString(),
    });
  } catch (e) {
    process.stderr.write(`sessionpipe-gui: could not write run.json: ${(e as Error).message}\n`);
  }
  process.on("exit", () => releaseRunFile(app.stateDir, previous));

  let closing = false;
  // The output may be gone by the time a signal comes (a closed terminal, or a `| tee`
  // stopped by the same Ctrl-C): a failed write (EIO, EPIPE) in shutdown or in app.close()'s
  // logging must not end the process before app.close() has run. Taken here, not in the
  // handler: Node opens a terminal's stream on first use, and on macOS opening a terminal
  // that has been closed never returns.
  for (const stream of [process.stdout, process.stderr])
    stream.on("error", (e) => {
      if (!closing) throw e;
    });
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    if (!parsed.quiet) process.stdout.write(`\n${signal}: stopping\n`);
    releaseRunFile(app.stateDir, previous);
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // Closing the terminal the receiver runs in sends SIGHUP, which would otherwise end it
  // at once, leaving run.json behind and skipping app.close().
  process.on("SIGHUP", () => shutdown("SIGHUP"));
}

main().catch((e: unknown) => {
  // A config.json that cannot be read stops every command the same way, before it writes
  // anything: the message says what the file holds and what to do.
  if (e instanceof ConfigError) fail(e.message);
  throw e;
});
