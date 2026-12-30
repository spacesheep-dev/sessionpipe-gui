// SPDX-License-Identifier: Apache-2.0
// Owned by: server-core (composition root). Every module plugs in here and nowhere
// else. Module boundaries and who owns what: ARCHITECTURE.md.
import { type FSWatcher, statSync, watch } from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PORT, type Info, type RemoteInfo, ROUTES } from "../shared/api.js";
import {
  defaultStateDir,
  type GuiConfig,
  hashSecret,
  mergeRetired,
  packageVersion,
  RETIRED_MAX,
  readGuiConfig,
  readRetired,
  readText,
  renewUiKey,
  retire,
  rotateSinkToken,
  SECRET_MIN,
  type SpacesheepLink,
  setDisabled,
  setEnabled,
  setPublicUrl,
  setSearchHistory,
  setSpacesheep,
  setTlsPreference,
  takeWrite,
  writeChanged,
} from "./config.js";
import { type Control, createControl } from "./control/index.js";
import { uploadTimeoutMs } from "./control/remote.js";
import { type Runner, startDemo, startReplay } from "./demo/index.js";
import { registerExtras } from "./extensions/extras.js";
import { bundledDirs } from "./extensions/kind.js";
import { isLoopback, lanAddresses } from "./http/net.js";
import { Router } from "./http/router.js";
import { DEFAULT_HOST } from "./listen-error.js";
import { openDoor } from "./localDoor.js";
import { createOrchestrate, type Orchestrate } from "./orchestrate/index.js";
import { registerOrchestrate } from "./orchestrate/routes.js";
import { registerPhone } from "./phone/index.js";
import { PluginHost, PluginRegistry, PluginSettings, registerPlugins } from "./plugins/index.js";
import { registerReceiver, wellKnown } from "./receiver/index.js";
import { registerSearch } from "./search/routes.js";
import { createSearch, thisHostname } from "./search/service.js";
import type { SearchService } from "./search/types.js";
import { registerSetup } from "./setup/index.js";
import { actsHere, execDefault } from "./setup/local.js";
import { createTailscaleProbe } from "./setup/tailscale.js";
import { registerSkins, SkinRegistry } from "./skins/index.js";
import { type AntigravityUsageSource, startAntigravityUsageSource } from "./sources/antigravity.js";
import { createAntigravityParentResolver } from "./sources/antigravityParent.js";
import { type OutboxSource, startOutboxSource } from "./sources/outbox.js";
import { type SpacesheepSource, startSpacesheepSource } from "./sources/spacesheep.js";
import { staticFiles, webDir } from "./static.js";
import { Store } from "./store/store.js";
import { registerThemes, ThemeRegistry } from "./themes/index.js";
import { ensureCerts, localHostname, type TlsMaterial } from "./tls/certs.js";
import { createDualListener, type DualListener, listen } from "./tls/listen.js";
import { registerTrust } from "./tls/trust.js";
import { ArrangementStore } from "./ui/arrangement.js";
import { AttachmentStore } from "./ui/attachments.js";
import { uiAuthFor } from "./ui/auth.js";
import { type IconForgeOptions, IconForgeStore } from "./ui/iconForge.js";
import { registerUi, uiGuard } from "./ui/index.js";
import { watchUiKey } from "./ui/keyRenewal.js";
import { LabelStore } from "./ui/labels.js";
import { LimitsStore } from "./ui/limits.js";
import { registerLocalMachine } from "./ui/localMachine.js";
import { MarkStore } from "./ui/marks.js";
import { registerSkills } from "./ui/skills.js";
import { registerSpacesheepUi } from "./ui/spacesheep.js";
import { Broadcast } from "./ui/stream.js";
import { registerTriggers } from "./ui/triggers.js";
import { ViewerRegistry } from "./ui/viewers.js";

export interface AppOptions {
  port?: number;
  host?: string;
  stateDir?: string;
  /** Model credentials and transport for contextual icons. */
  iconForge?: IconForgeOptions;
  /** Tail the local sessionpipe outbox (zero-config on the machine that runs agents). Default true. */
  outbox?: boolean;
  /** The sessionpipe state dir (or its outbox folder) to tail; default: sessionpipe's own. */
  outboxPath?: string;
  /** Poll local Antigravity CLI (`agy /usage`) for quota windows when installed. Default: true
   *  when outbox is on and demo mode is off. */
  antigravityUsage?: boolean;
  /** Generate synthetic sessions so the board is never empty. */
  demo?: boolean;
  /** Replay a sessionpipe JSONL file through the store. */
  replay?: string;
  /** Replay / demo speed. */
  speed?: number;
  /** The rp id control passkeys are made for (CONTROL.md §2); "localhost" by default,
   *  the `.local` hostname when `tls` is on. */
  rpId?: string;
  /** The https origin a trusted reverse proxy on this machine serves from anywhere
   *  (`--public-url`): remembered in config.json; `null` forgets it; undefined keeps the
   *  remembered one. Sets the rp id and makes the router trust X-Forwarded-* from loopback. */
  publicUrl?: string | null;
  /** TLS mode: the same port also answers https with a certificate from the GUI's own
   *  local CA (server/tls), so passkeys work from a phone. Needs `openssl`. */
  tls?: boolean;
  /** The `.local` name the certificate and the rp id are made for (tests); default from os.hostname(). */
  tlsHostname?: string;
  /** Loopback-only test door for the conformance runner. */
  testDoor?: boolean;
  /** More names this machine is reached by from itself (`--allow-host`): its hostname, an
   *  alias in /etc/hosts, a name only this network's DNS knows. localhost, its addresses,
   *  the `.local` name, the TLS name and `--rp-id` need no telling (http/guard.ts rule 2). */
  allowHosts?: string[];
  /** Where the built web app is; default: dist/web beside the bundle. */
  webDir?: string;
  /** Stop the console banner (tests). */
  quiet?: boolean;
  /** Store timer period (tests). */
  tickMs?: number;
  /** Events older than this many days keep a shorter preview in memory (store.ts; default 14, 0 = whole). */
  keepDays?: number;
  /** Where installed themes live; default <stateDir>/themes. */
  themesDir?: string;
  /** Where installed plugins live; default <stateDir>/plugins. */
  pluginsDir?: string;
  /** Where installed skins live; default <stateDir>/skins. */
  skinsDir?: string;
  /** Where the views that ship with the GUI are; default dist/bundled/views beside the bundle.
   *  The bundled skins and plugins are its siblings (`../skins`, `../plugins`). */
  bundledDir?: string;
  /** Session search reads agent history under this home (`--search-home`, else the CLI's
   *  os.homedir()). Absent here: an empty home, so tests and embedders never read a real one. */
  searchHome?: string;
  /** dist/cli.js, forked as the search indexer (`index --ipc`); absent: it runs in-process. */
  searchCliPath?: string;
}

export interface App {
  /** The plain-http server, one of the two behind `listener`. */
  server: http.Server;
  /** The https server when TLS mode is on (at boot, or turned on while running). */
  readonly httpsServer: https.Server | null;
  /** What is bound to the port: the dual-protocol listener (http always; https once TLS mode is on). */
  listener: net.Server;
  /** The certificates in use, or null. */
  readonly tls: TlsMaterial | null;
  /** The WebAuthn rp id right now ("localhost", or `<name>.local` with TLS mode). */
  readonly rpId: string;
  /** `--public-url`, normalised (no trailing slash), when set. */
  readonly publicUrl: string | undefined;
  /** Set or forget it at runtime; remembered in config.json. Throws on a bad url. */
  setPublicUrl(url: string | undefined): void;
  /** Turn TLS mode on without a restart: certificates made if needed, the https side
   *  attached to the running listener, the rp id switched, `tls: true` remembered.
   *  Throws TlsError (no openssl). A no-op when already on. */
  enableTls(): TlsMaterial;
  router: Router;
  store: Store;
  control: Control;
  port: number;
  /** http://127.0.0.1:<port>, or the address --host bound when it is not a wildcard. */
  url: string;
  /** http://<lan ip>:<port> for every LAN address the listener answers on, most likely
   *  first: all of them on a wildcard bind, the one bound address otherwise, none on loopback. */
  lanUrls: string[];
  stateDir: string;
  config: () => GuiConfig;
  info: () => Info;
  outbox: OutboxSource | null;
  themes: ThemeRegistry;
  plugins: PluginHost;
  skins: SkinRegistry;
  search: SearchService;
  /** Workflows and their runs (server/orchestrate). */
  orchestrate: Orchestrate;
  /** A new UI key, applied at once (`POST /api/ui/key/renew` does this). */
  renewUiKey(): void;
  /** The look for the key in what was kept before this start: true when it found it. */
  readonly keyLooked: Promise<boolean>;
  close(): Promise<void>;
}

/** `--public-url`: an https origin, nothing after the host and port. The host is what
 *  passkeys are bound to, so a path or query would only mislead. */
export function normalizePublicUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`--public-url: not a url: ${raw}`);
  }
  if (u.protocol !== "https:") throw new Error(`--public-url must be https (passkeys need a secure origin): ${raw}`);
  if (u.username || u.password) throw new Error("--public-url: no credentials in the url");
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash)
    throw new Error(`--public-url is an origin, https://host[:port], nothing after it: ${raw}`);
  return u.origin;
}

/** Info.remote: how a machine elsewhere pushes events and pairs through the proxy. */
function remoteInfo(url: string, sinkToken: string): RemoteInfo {
  return {
    url,
    host: new URL(url).hostname,
    sinkCommand: `sessionpipe sink add ${url} --tier 3 --token ${sinkToken}`,
    connectCommand: `sessionpipe connect ${url}`,
  };
}

/** The addresses `server.address()` gives for a wildcard bind: every address of its family,
 *  or every IPv4 address for the IPv4-mapped ::ffff:0.0.0.0. */
const WILDCARDS = new Set(["0.0.0.0", "::", "::ffff:0.0.0.0"]);

export async function createApp(opts: AppOptions = {}): Promise<App> {
  const startedAt = new Date().toISOString();
  const stateDir = opts.stateDir ?? defaultStateDir();
  let config = readGuiConfig(stateDir);
  // config.json is the owner's, and others write it while this runs: `plugin|skin|view
  // enable|disable` and `key renew` (server/cli.ts), and a second receiver on the same state
  // folder. What it says is taken when it changes on disk (watched below) and before every
  // write here: the two lists, so Reload plugins sees the CLI's change and no write of ours
  // drops it; the secrets, so the newest on disk wins; and the retired list (config.ts
  // `retired`), merged into ours, so a key or token any receiver on this folder replaced is
  // never taken again, also after a start. A secret is taken only when it is at least
  // SECRET_MIN characters and not retired. A retired one put back (a stale whole-file write)
  // is written over with ours and the merged list; a short, empty or deleted one the owner
  // put there is left alone (the next start reads it as main always did). A file equal to
  // what this process last wrote or last read starts nothing, and a write that would not
  // change the file is not made (config.ts writeIfOther), so two receivers on one folder
  // settle instead of answering each other's writes.
  /** Called when the secrets on disk were taken in place of ours (set once the stream exists). */
  let onSecretsTaken = (): void => {};
  const configFile = path.join(stateDir, "config.json");
  const fileText = (): string | null => {
    try {
      return readText(configFile);
    } catch {
      return null;
    }
  };
  /** What this process last wrote to config.json, and what it last read there. */
  let ownText = fileText();
  let lastRead = ownText;
  /** After every write of ours: the text this process wrote is its own (never read back). */
  const wrote = (next: GuiConfig): GuiConfig => {
    ownText = takeWrite(configFile) ?? ownText;
    lastRead = ownText;
    seen = stamp();
    return next;
  };
  const live = (): GuiConfig => {
    const text = fileText();
    if (text === null || text === ownText || text === lastRead) return config;
    lastRead = text;
    let disk: unknown;
    try {
      disk = JSON.parse(text);
    } catch {
      return config;
    }
    if (!disk || typeof disk !== "object" || Array.isArray(disk)) return config;
    const list = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((d): d is string => typeof d === "string") : undefined;
    const { disabled, enabled, sinkToken, uiKey } = disk as Record<string, unknown>;
    const onDisk = readRetired((disk as Record<string, unknown>).retired);
    const next: GuiConfig = { ...config };
    let retired = mergeRetired(onDisk, config.retired ?? []);
    const gone = (v: string): boolean => retired.includes(hashSecret(v));
    let taken = false;
    let refused = false;
    const look = (v: unknown, ours: string): "take" | "refuse" | "leave" => {
      if (typeof v !== "string" || v === ours) return "leave";
      if (gone(v)) return "refuse";
      return v.length >= SECRET_MIN ? "take" : "leave";
    };
    const k = look(uiKey, config.uiKey);
    if (k === "take") {
      retired = retire(retired, config.uiKey);
      next.uiKey = uiKey as string;
      taken = true;
    } else if (k === "refuse") refused = true;
    const t = look(sinkToken, config.sinkToken);
    if (t === "take") {
      retired = retire(retired, config.sinkToken);
      next.sinkToken = sinkToken as string;
      taken = true;
    } else if (t === "refuse") refused = true;
    if (retired.length) next.retired = retired;
    const off = list(disabled);
    const on = list(enabled);
    if (off) next.disabled = off;
    else delete next.disabled;
    if (on) next.enabled = on;
    else delete next.enabled;
    config = next;
    // A retired secret put back, or a retired list that lost what we know: ours and the
    // merged list go back on disk, the rest of the file as it is.
    const lost = onDisk.length < RETIRED_MAX && (config.retired ?? []).some((h) => !onDisk.includes(h));
    if (refused || lost) {
      // Only a refused field differs from ours: a short or deleted one stays as it is.
      const asOnDisk = {
        ...next,
        uiKey: k === "refuse" ? (uiKey as string) : next.uiKey,
        sinkToken: t === "refuse" ? (sinkToken as string) : next.sinkToken,
      };
      try {
        writeChanged(stateDir, refused ? asOnDisk : next, next);
        wrote(next);
      } catch {}
    }
    if (taken) onSecretsTaken();
    return config;
  };
  // A change on disk is read at once (fs.watch on the folder, which sees the rename a
  // write ends with), and every few seconds by its time and size, where watching is not
  // to be had (a network share).
  let seen = "";
  const stamp = (): string => {
    try {
      const st = statSync(path.join(stateDir, "config.json"));
      return `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return "";
    }
  };
  const recheck = (): void => {
    const now = stamp();
    if (now === seen) return;
    seen = now;
    live();
  };
  seen = stamp();
  // A key or token this board retired is not taken at a start either: a new one is made.
  const retiredAtStart = config.retired ?? [];
  if (retiredAtStart.includes(hashSecret(config.uiKey))) config = wrote(renewUiKey(stateDir, config));
  if (retiredAtStart.includes(hashSecret(config.sinkToken))) config = wrote(rotateSinkToken(stateDir, config));
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(stateDir, (_e, name) => {
      if (name === null || String(name) === "config.json") recheck();
    });
    watcher.on("error", () => {});
    watcher.unref();
  } catch {}
  const recheckTimer = setInterval(recheck, 3000);
  recheckTimer.unref();
  const store = new Store(stateDir, {
    tickMs: opts.tickMs,
    keepDays: opts.keepDays,
    resolveParent: opts.demo ? undefined : createAntigravityParentResolver(),
  });
  // Each account's usage limits follow the store from its first event (the outbox's
  // first read, the demo's) on.
  const limits = new LimitsStore(stateDir);
  limits.follow(store);
  const router = new Router();
  let port = opts.port ?? DEFAULT_PORT;
  let tls: TlsMaterial | null = opts.tls
    ? ensureCerts(path.join(stateDir, "tls"), { hostname: opts.tlsHostname, addresses: lanAddresses() })
    : null;
  // --public-url: given → remembered; null → forgotten; undefined → the remembered one.
  if (opts.publicUrl !== undefined)
    config = wrote(
      setPublicUrl(stateDir, live(), opts.publicUrl === null ? undefined : normalizePublicUrl(opts.publicUrl)),
    );
  let publicUrl: string | undefined = config.publicUrl ? normalizePublicUrl(config.publicUrl) : undefined;
  const publicHost = (): string | undefined => (publicUrl ? new URL(publicUrl).hostname : undefined);
  const chooseRpId = (): string => opts.rpId ?? publicHost() ?? tls?.hostname ?? "localhost";
  let rpId = chooseRpId();
  /** The browser origins passkeys for the rp id work on (Info.control.origins). */
  const origins = (): string[] => {
    const out: string[] = [];
    if (publicUrl && publicHost() === rpId) out.push(publicUrl);
    if (tls && tls.hostname === rpId) out.push(`https://${rpId}:${port}`);
    if (rpId === "localhost") out.push(`http://localhost:${port}`);
    if (!out.length) out.push(`https://${rpId}:${port}`);
    return out;
  };
  router.trustProxy = () => publicUrl !== undefined;
  // What http/guard.ts asks of every request: the names this server goes by on this
  // machine besides localhost and its addresses (the `.local` name the setup page shows,
  // the TLS name, --rp-id, --allow-host), and the public url as an origin that is this
  // server. The public url's host is not among the names, also when --rp-id is that
  // host: it is the proxy's, and a request under it is answered when the proxy forwarded it. Read on each request: the
  // setup page changes them.
  router.guard = {
    hosts: () => [
      localHostname(opts.tlsHostname),
      tls?.hostname,
      opts.rpId && opts.rpId === publicHost() ? undefined : opts.rpId,
      ...(opts.allowHosts ?? []),
    ],
    origins: () => [publicUrl],
    home: () => home(),
  };
  const uiKey = (): string => config.uiKey;
  const uiAuth = uiAuthFor(uiKey);

  const control = createControl({
    stateDir,
    sinkToken: () => config.sinkToken,
    rpId: () => rpId,
    testDoor: opts.testDoor ?? false,
    uiAuth,
    sessionExists: (key) => store.sessionExists(key),
    origins,
    // A send for a machine paired on spacesheep: the signed body to its jobs route, as
    // this account (the gui key), which verifies it against the machine's keys.
    remoteSend: async (m, body) => {
      const link = config.spacesheep;
      if (!link || m.remote?.origin !== link.origin)
        return { status: 503, json: { code: "no_relay", error: "Not connected to spacesheep any more." } };
      const res = await fetch(`${link.origin}/api/machines/${encodeURIComponent(m.id)}/jobs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${link.key}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      // The key revoked there: the source says so now, not at its next poll (ui.ts forwardSend).
      if (res.status === 401 && json.code !== "unlock") spacesheep?.unauthorized();
      return { status: res.status, json };
    },
    // A file for a machine paired on spacesheep: its bytes to the files door, as this
    // account, where the machine fetches it. Nothing of it is kept here.
    remoteUpload: async (file, m) => {
      const link = config.spacesheep;
      // Only to the spacesheep the computer is on, as a send goes.
      if (!link || m.remote?.origin !== link.origin)
        return {
          status: 503,
          json: { reason: "no_relay", error: "Not connected to spacesheep any more." },
          said: true,
        };
      const res = await fetch(`${link.origin}/api/machines/files`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${link.key}`,
          "content-type": file.type,
          "x-file-name": encodeURIComponent(file.name),
          accept: "application/json",
        },
        body: file.bytes as Uint8Array<ArrayBuffer>,
        // A spacesheep that stops answering is given up on, as the app's hub gives up.
        signal: AbortSignal.timeout(uploadTimeoutMs(file.bytes.length)),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const after = Number(res.headers.get("retry-after"));
      return { status: res.status, json, retryAfter: Number.isFinite(after) && after > 0 ? after : null };
    },
  });

  registerReceiver(router, { store, sinkToken: () => config.sinkToken, control });
  control.register(router);
  // A pooled account's windows ride on the hello too (DESIGN §2.3): the limits follow the
  // machine frames for them, newest wins against the events'.
  limits.followControl(control);

  // A spacesheep account as the backend (docs/rfcs/08): the relay feeds the store like
  // the outbox does; on by the link in config, started again when a connect lands.
  let spacesheep: SpacesheepSource | null = null;
  const startSpacesheep = (link: SpacesheepLink): void => {
    spacesheep?.stop();
    // The sends this account carried are followed from now; another account's can't be.
    control.remote.account({ origin: link.origin, email: link.email });
    try {
      spacesheep = startSpacesheepSource(store, {
        ...link,
        // The machines paired there become rows here (control.remote), their sends settled
        // by the relay's word on spacesheep's jobs.
        onMachines: (list, origin, rpId) => control.remote.upsert(list as never, { via: "spacesheep", origin, rpId }),
        pendingJobs: () => control.remote.pending(),
        jobsCadence: () => control.remote.cadence(),
        onEvents: (keys) => control.remote.eventsSeen(keys),
        onUnauthorized: () => control.remote.revoked(true),
        onJobs: (jobs, through, serverNow) => control.remote.applyJobs(jobs, through, serverNow),
      });
    } catch (e) {
      if (!opts.quiet) process.stderr.write(`[sessionpipe-gui] spacesheep: ${(e as Error).message}\n`);
    }
  };
  control.remote.onKick(() => spacesheep?.kickJobs());
  if (config.spacesheep) startSpacesheep(config.spacesheep);
  // No link: what spacesheep carried before can't be followed (kept from before a restart).
  else control.remote.account(null);

  let outbox: OutboxSource | null = null;
  if (opts.outbox !== false) {
    try {
      outbox = startOutboxSource(store, { path: opts.outboxPath });
    } catch (e) {
      if (!opts.quiet) process.stderr.write(`[sessionpipe-gui] outbox: ${(e as Error).message}\n`);
    }
  }

  let antigravityUsage: AntigravityUsageSource | null = null;
  const pollAntigravity = opts.antigravityUsage ?? (opts.outbox !== false && !opts.demo);
  if (pollAntigravity) {
    antigravityUsage = startAntigravityUsageSource(limits, {
      machine: thisHostname(),
      quiet: opts.quiet,
    });
  }

  let demo: Runner | null = null;
  /** Synthetic sessions never outlive demo mode: turning it off (or starting without
   *  --demo) forgets every session the generator wrote, and its usage limits. */
  const dropDemoSessions = (): number => {
    let n = 0;
    for (const s of store.snapshot().sessions) if (s.source === "demo" && store.forget(s.key)) n++;
    limits.dropDemo();
    return n;
  };
  const setDemo = (on: boolean): void => {
    if (on && !demo) demo = startDemo(store, { speed: opts.speed, control, limits });
    else if (!on && demo) {
      demo.stop();
      demo = null;
      dropDemoSessions();
    }
  };
  // Demo machines (server/demo/machine.ts) never outlive demo mode either.
  control.demo.remove();
  if (opts.demo) setDemo(true);
  else {
    const dropped = dropDemoSessions();
    if (dropped && !opts.quiet)
      process.stderr.write(`[sessionpipe-gui] forgot ${dropped} demo session(s) left from an earlier run\n`);
  }
  let replay: Runner | null = null;
  if (opts.replay) replay = startReplay(store, opts.replay, { speed: opts.speed ?? 0, rebase: true, maxGapMs: 10_000 });

  // What --host bound. A wildcard (the default 0.0.0.0, ::, or ::ffff:0.0.0.0) answers on every LAN
  // address; one address answers there alone, so a loopback bind offers no LAN URL and
  // the sink command names the loopback address that was bound (::1 refuses 127.0.0.1).
  // Null until the listener is bound, and for a wildcard.
  // An address with a zone id (fe80::1%en0) has no URL form browsers or fetch accept, so
  // it is never put in a URL; the fallback stays 127.0.0.1, as before.
  let bound: string | null = null;
  const urlHost = (ip: string): string => (ip.includes(":") ? `[${ip}]` : ip);
  const usable = (): string | null => (bound !== null && !bound.includes("%") ? bound : null);
  const selfUrl = (): string => `http://${urlHost(usable() ?? "127.0.0.1")}:${port}`;
  /** Where this computer opens the board with no key: localhost, or the one address
   *  `--host` bound when that is not loopback (net.ts onThisComputer). */
  const home = (): string => {
    const ip = usable();
    return ip !== null && !isLoopback(ip) ? `http://${urlHost(ip)}:${port}` : `http://localhost:${port}`;
  };
  router.bound = () => usable();
  const lanUrls = (): string[] => {
    if (bound === null) return lanAddresses().map((ip) => `http://${ip}:${port}`);
    const ip = usable();
    return ip === null || isLoopback(ip) ? [] : [`http://${urlHost(ip)}:${port}`];
  };
  const httpsUrl = (): string | undefined => (tls ? `https://${tls.hostname}:${port}` : undefined);
  const attachments = AttachmentStore.for(stateDir);
  const info = (): Info => {
    const lan = lanUrls();
    const base = lan[0] ?? selfUrl();
    const stats = store.stats();
    const ob = outbox?.status();
    return {
      name: "sessionpipe-gui",
      version: packageVersion(),
      startedAt,
      port,
      urls: {
        local: home(),
        lan,
        ...(tls ? { https: httpsUrl()! } : {}),
        ...(publicUrl ? { public: publicUrl } : {}),
      },
      sinkCommand: `sessionpipe sink add ${base} --tier 3 --token ${config.sinkToken}`,
      sinkToken: config.sinkToken,
      uiKey: config.uiKey,
      sources: {
        http: true,
        outbox: ob ? { path: ob.path, sessions: ob.sessions, enabled: true, events: ob.events } : null,
        demo: demo !== null,
        spacesheep: spacesheep?.status() ?? null,
      },
      storage: { dir: stateDir, bytes: stats.storageBytes + attachments.bytes(), attachments: attachments.bytes() },
      wellKnown: wellKnown(control),
      control: {
        enabled: true,
        rpId,
        machines: control.machines().size,
        origins: origins(),
        keyTypes: control.keyTypes,
      },
      hostname: os.hostname().replace(/\.(local|lan|home)$/i, ""),
      ...(publicUrl ? { remote: remoteInfo(publicUrl, config.sinkToken) } : {}),
      ...(tls
        ? {
            tls: {
              on: true,
              hostname: tls.hostname,
              httpsUrl: httpsUrl()!,
              caUrl: `${base}${ROUTES.caCert}`,
              caFingerprint: tls.caFingerprint,
              expiresAt: tls.serverExpiresAt,
            },
          }
        : {}),
    };
  };

  const viewers = new ViewerRegistry();
  const bundled = bundledDirs(opts.bundledDir);
  const disabled = (): readonly string[] => live().disabled ?? [];
  const plugins = new PluginHost({
    registry: new PluginRegistry(opts.pluginsDir ?? path.join(stateDir, "plugins"), {
      bundledDir: bundled.plugin,
      lists: live,
    }),
    settings: new PluginSettings(path.join(stateDir, "plugins-settings")),
    storageDir: path.join(stateDir, "plugins-storage"),
    store,
    control,
    info,
    setEnabled: (id, on) => {
      config = wrote(setEnabled(stateDir, live(), `plugin:${id}`, on));
    },
  });
  // The person's labels follow the store: a forgotten session loses its label.
  const labels = new LabelStore(stateDir, (key) => store.sessionExists(key));
  labels.follow(store);
  const marks = new MarkStore(stateDir, (key) => store.sessionExists(key));
  marks.follow(store);
  // How the person arranged the session tree: a forgotten session loses its place and pin.
  const arrangement = new ArrangementStore(stateDir, (key) => store.sessionExists(key));
  arrangement.follow(store);
  // Stream messages that come from neither the store nor control: a view's state written.
  const broadcast = new Broadcast();
  /** A new UI key, written and applied at once: the guard reads it on every request, and
   *  the `info` frame ends every stream opened with the old one (stream.ts) and has the
   *  pages here read the new link. This computer never needs a key; the sinks
   *  and the daemon have tokens of their own. */
  let door: { secret: string; close(): void } | null = null;
  const renewKey = (): void => {
    const was = live();
    config = wrote(renewUiKey(stateDir, was));
    seen = stamp();
    broadcast.emit({ kind: "info" });
  };
  // Secrets another writer put on disk: the same frame, for the same reasons.
  onSecretsTaken = () => broadcast.emit({ kind: "info" });
  // The current key in the text this receiver keeps or takes in: a new key (ui/keyRenewal.ts).
  const keyWatch = watchUiKey({ stateDir, store, control, key: uiKey, renew: renewKey });
  registerUi(router, {
    labels,
    marks,
    arrangement,
    iconForge: new IconForgeStore(stateDir, opts.iconForge),
    limits,
    refreshLimits: () => antigravityUsage?.refresh() ?? Promise.resolve(false),
    broadcast,
    colorThemesDir: path.join(stateDir, "color-themes"),
    store,
    control,
    uiKey,
    info,
    viewers,
    plugins,
    rotateSinkToken: () => {
      const was = live();
      config = wrote(rotateSinkToken(stateDir, was));
      return config.sinkToken;
    },
    renewUiKey: renewKey,
    doorSecret: () => door?.secret,
    demo: { on: () => demo !== null, set: setDemo },
  });
  // Session search (server/search): after the store and labels, behind the same UI guard;
  // its POSTs only from this machine (loopback or one of its own addresses, never through
  // the proxy; with the test door, x-spgui-test-remote stands in for the address).
  const search = await createSearch({
    stateDir,
    store,
    labels,
    hostname: thisHostname(),
    home: opts.searchHome ?? path.join(stateDir, "search", "no-home"),
    history: () => config.searchHistory !== false,
    setHistory: (on) => {
      config = wrote(setSearchHistory(stateDir, live(), on));
    },
    broadcast: (m) => broadcast.emit(m),
    port: () => port,
    cliPath: opts.searchCliPath,
    quiet: opts.quiet,
  });
  // Its POSTs act on this computer: Setup's rule (setup/local.ts actsHere).
  registerSearch(router, search, uiGuard(uiKey), (ctx) => actsHere(ctx, uiKey(), opts.testDoor ?? false));
  // Workflows (server/orchestrate): runs across agents and machines, moved by control's
  // acks and a one-second clock, signed only by a browser; their frames ride the broadcast.
  const orchestrate = createOrchestrate({ stateDir, control, broadcast: (m) => broadcast.emit(m) });
  registerOrchestrate(router, orchestrate, uiGuard(uiKey), { testDoor: opts.testDoor ?? false });
  registerSpacesheepUi(
    router,
    {
      link: () => config.spacesheep,
      status: () => spacesheep?.status() ?? null,
      connect: (link) => {
        config = wrote(setSpacesheep(stateDir, live(), link));
        startSpacesheep(link);
        broadcast.emit({ kind: "info" });
      },
      disconnect: () => {
        spacesheep?.stop();
        spacesheep = null;
        config = wrote(setSpacesheep(stateDir, live(), undefined));
        control.remote.drop("spacesheep");
        control.remote.account(null);
      },
      deviceName: () => `${os.hostname().replace(/\.(local|lan|home)$/i, "")}`,
      version: () => packageVersion(),
    },
    uiGuard(uiKey),
  );
  registerLocalMachine(router, uiGuard(uiKey), {
    onChanged: () => {
      // Refresh SpaceSheep's machine list right away and once more shortly after so the
      // local daemon's updated hello (mode / folders / ask) reaches the UI within seconds.
      void spacesheep?.pollMachines();
      const t = setTimeout(() => void spacesheep?.pollMachines(), 1500);
      t.unref();
    },
  });
  registerSkills(router, uiGuard(uiKey), {
    demo: () => !!demo,
    putFile: (bytes, type) => control.putFile(bytes, type),
  });
  registerTriggers(router, uiGuard(uiKey), {
    demo: () => !!demo,
    receiverHost: () => {
      try {
        return new URL(home()).host;
      } catch {
        return `localhost:${port}`;
      }
    },
    offerNotice: (input) => control.offerNotice(input),
    recentNotices: (limit) => control.recentNotices(limit),
  });
  const themes = new ThemeRegistry(opts.themesDir ?? path.join(stateDir, "themes"), {
    bundledDir: bundled.view,
    disabled,
  });
  registerThemes(router, {
    registry: themes,
    uiAuth,
    stateDir: path.join(stateDir, "themes-state"),
    onState: (id, etag) => broadcast.emit({ kind: "viewState", id, etag }),
    setDisabled: (id, off) => {
      config = wrote(setDisabled(stateDir, live(), `view:${id}`, off));
    },
  });
  registerPlugins(router, { host: plugins, uiAuth, demo: opts.demo === true });
  const skins = new SkinRegistry(opts.skinsDir ?? path.join(stateDir, "skins"), path.join(stateDir, "color-themes"), {
    bundledDir: bundled.skin,
    disabled,
  });
  registerSkins(router, { registry: skins, uiAuth });
  registerExtras(router, {
    uiAuth,
    dirs: {
      themes: opts.themesDir ?? path.join(stateDir, "themes"),
      skins: opts.skinsDir ?? path.join(stateDir, "skins"),
      plugins: opts.pluginsDir ?? path.join(stateDir, "plugins"),
      bundled: bundled.view,
    },
    after: async (kind) => {
      if (kind === "view") themes.scan();
      else if (kind === "skin") skins.scan();
      else await plugins.reload();
    },
  });
  registerTrust(router, { uiAuth, uiKey, tls: () => tls, info });

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => void router.handle(req, res);
  const server = http.createServer(handler);
  server.keepAliveTimeout = 65_000;
  const makeHttps = (m: TlsMaterial): https.Server => {
    const s = https.createServer({ key: m.key, cert: m.cert, minVersion: "TLSv1.2" }, handler);
    s.keepAliveTimeout = 65_000;
    return s;
  };
  let httpsServer: https.Server | null = tls ? makeHttps(tls) : null;
  // One listener for both protocols, always: the https side can then be attached while
  // running (the setup page's "Turn on"), without rebinding the port.
  const listener: DualListener = createDualListener({ http: server, https: httpsServer });
  const enableTls = (): TlsMaterial => {
    if (tls) return tls;
    const m = ensureCerts(path.join(stateDir, "tls"), { hostname: opts.tlsHostname, addresses: lanAddresses() });
    httpsServer = makeHttps(m);
    listener.setHttps(httpsServer);
    tls = m;
    rpId = chooseRpId();
    config = wrote(setTlsPreference(stateDir, live(), true));
    return m;
  };
  /** The setup page's "Use https://…" and "Stop using it": at runtime, remembered. */
  const applyPublicUrl = (url: string | undefined): void => {
    const next = url ? normalizePublicUrl(url) : undefined;
    publicUrl = next;
    rpId = chooseRpId();
    config = wrote(setPublicUrl(stateDir, live(), next));
  };

  const tailscale = createTailscaleProbe(execDefault, {
    env: process.env,
    platform: process.platform,
    home: os.homedir(),
    port: () => port,
  });
  const setup = registerSetup(router, {
    store,
    control,
    info,
    viewers,
    tls: () => tls,
    enableTls,
    sinkToken: () => config.sinkToken,
    port: () => port,
    outbox,
    outboxPath: opts.outboxPath,
    testDoor: opts.testDoor ?? false,
    publicUrl: () => publicUrl,
    setPublicUrl: applyPublicUrl,
    tailscale,
  });
  registerPhone(router, {
    control,
    info,
    uiAuth,
    port: () => port,
    setPublicUrl: applyPublicUrl,
    tailscale,
    testDoor: opts.testDoor ?? false,
  });
  router.fallback = staticFiles(opts.webDir ?? webDir(), { uiAuth, uiKey, home });

  const host = opts.host ?? DEFAULT_HOST;
  port = await listen(listener, opts.port ?? DEFAULT_PORT, host);
  const addr = listener.address();
  // Node reports 0 as 0.0.0.0 and ::0 as ::. The IPv4-mapped wildcard (::ffff:0.0.0.0, or
  // ::ffff:0:0) comes back as :: on macOS but as ::ffff:0.0.0.0 on Linux, and answers on
  // every IPv4 address there too.
  // An IPv4-mapped address (::ffff:127.0.0.1) answers on its IPv4 address too, so URLs name
  // that form: the one main always gave, and the one the desktop's loopback check knows.
  if (typeof addr === "object" && addr && !WILDCARDS.has(addr.address))
    bound = addr.address.replace(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i, "$1");
  // How `sessionpipe-gui key renew` reaches this receiver, whatever --host bound (localDoor.ts).
  try {
    door = openDoor(stateDir, port, [selfUrl()], home());
  } catch (e) {
    if (!opts.quiet) process.stderr.write(`[sessionpipe-gui] run/: ${(e as Error).message}\n`);
  }
  // Plugins start once the port is known: their api names the URLs a message can carry.
  // Plugins can reach out of the machine (a Telegram bot, say). Demo mode exists to look
  // at the UI with synthetic sessions, so it never activates them: a throwaway server
  // must not ping a real phone about pretend prompts.
  if (opts.demo) {
    if (!opts.quiet) process.stderr.write("[sessionpipe-gui] plugins are off in demo mode\n");
  } else await plugins.start();

  return {
    server,
    get httpsServer() {
      return httpsServer;
    },
    listener,
    get tls() {
      return tls;
    },
    get rpId() {
      return rpId;
    },
    enableTls,
    get publicUrl() {
      return publicUrl;
    },
    setPublicUrl: applyPublicUrl,
    router,
    store,
    control,
    port,
    url: selfUrl(),
    get lanUrls() {
      return lanUrls();
    },
    stateDir,
    config: () => live(),
    info,
    outbox,
    themes,
    plugins,
    skins,
    search,
    orchestrate,
    renewUiKey: renewKey,
    keyLooked: keyWatch.looked,
    close: async () => {
      keyWatch.close();
      door?.close();
      watcher?.close();
      clearInterval(recheckTimer);
      await plugins.stop();
      setup.pairer.close();
      outbox?.stop();
      antigravityUsage?.stop();
      spacesheep?.stop();
      setDemo(false);
      replay?.stop();
      orchestrate.close();
      control.close();
      await search.close();
      await store.close();
      server.closeAllConnections?.();
      httpsServer?.closeAllConnections?.();
      listener.destroyConnections();
      await new Promise<void>((r) => listener.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
      if (httpsServer) await new Promise<void>((r) => httpsServer!.close(() => r()));
    },
  };
}

export { ROUTES };
