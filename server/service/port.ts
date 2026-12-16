// SPDX-License-Identifier: Apache-2.0
// Owned by: packaging. Who holds 127.0.0.1:<port> before `service install` puts a receiver
// there: nothing, a sessionpipe-gui (answering, or named by its run.json and still
// loading), or another program, named when the system says which. A busy receiver, one
// started another way and a TLS-only one are all ours: only a listener that is none of
// these is "another program".
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { type PortUser, WINDOWS_ITSELF } from "../../shared/portTaken.js";
import { pidAlive, readRunFileRaw } from "../runfile.js";
import type { ServiceEnv } from "./index.js";
import { system32 } from "./windows.js";

/** Who holds 127.0.0.1:<port>, and how that is known. */
export type PortHolder =
  /** Nothing listens, and the receiver could listen there. */
  | { kind: "free" }
  /** A sessionpipe-gui answered /api/ui/info. */
  | { kind: "ours"; version: string; url: string; via: "http" | "https" }
  /** run.json names a live receiver on this port that hasn't answered (yet). */
  | { kind: "oursBusy"; version: string; url: string; pid: number }
  /** Another program; its name and pid when the system says. */
  | { kind: "other"; user: PortUser };

export interface ProbeOptions {
  /** The address the receiver would bind (default 0.0.0.0, as the receiver's). */
  host?: string;
  /** State dirs whose run.json may name a receiver on the port. */
  runFiles: string[];
  exec: ServiceEnv["exec"];
  platform: NodeJS.Platform;
  /** Each ask's timeout, in turn, 500 ms apart. */
  tries?: number[];
}

/** What one GET /api/ui/info heard: a sessionpipe-gui, any other answer, or nothing. */
type Heard = { kind: "ours"; version: string } | { kind: "spoke" } | { kind: "silent" };

const INFO_LIMIT = 1 << 20;

function heard(body: string): Heard {
  try {
    const info: unknown = JSON.parse(body);
    if (
      typeof info === "object" &&
      info !== null &&
      "name" in info &&
      info.name === "sessionpipe-gui" &&
      "version" in info &&
      typeof info.version === "string"
    )
      return { kind: "ours", version: info.version };
  } catch {}
  return { kind: "spoke" };
}

/** GET /api/ui/info on loopback:<port>. Over https the certificate isn't checked: it is
 *  loopback, nothing is sent, and only the name is read. */
export function getInfo(port: number, o: { tls: boolean; timeoutMs: number }): Promise<Heard> {
  return new Promise((resolve) => {
    let spoke = false;
    const opts: https.RequestOptions = { host: "127.0.0.1", port, path: "/api/ui/info", agent: false };
    const onResponse = (res: http.IncomingMessage) => {
      spoke = true;
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > INFO_LIMIT) req.destroy();
      });
      res.on("end", () => resolve(heard(body)));
      res.on("error", () => resolve({ kind: "spoke" }));
    };
    const req = o.tls ? https.get({ ...opts, rejectUnauthorized: false }, onResponse) : http.get(opts, onResponse);
    const timer = setTimeout(() => req.destroy(), o.timeoutMs);
    // A body cut short may end with neither `end` nor `error`; the first answer stands.
    req.on("close", () => {
      clearTimeout(timer);
      resolve(spoke ? { kind: "spoke" } : { kind: "silent" });
    });
    // Bytes that aren't HTTP on plain http are an answer too, just not ours. Over https a
    // failed handshake is not: our receiver without TLS turns a ClientHello away at once.
    req.on("error", (e: NodeJS.ErrnoException) =>
      resolve(spoke || (!o.tls && e.code?.startsWith("HPE_")) ? { kind: "spoke" } : { kind: "silent" }),
    );
  });
}

type Asked = Extract<PortHolder, { kind: "ours" }> | { kind: "spoke" } | { kind: "silent" };

/** Both protocols at once: our TLS mode answers plain http too, but a TLS-only one doesn't. */
async function ask(port: number, timeoutMs: number): Promise<Asked> {
  const [plain, tls] = await Promise.all([
    getInfo(port, { tls: false, timeoutMs }),
    getInfo(port, { tls: true, timeoutMs }),
  ]);
  const ours = (version: string, via: "http" | "https"): Asked => ({
    kind: "ours",
    version,
    url: `${via}://127.0.0.1:${port}`,
    via,
  });
  if (plain.kind === "ours") return ours(plain.version, "http");
  if (tls.kind === "ours") return ours(tls.version, "https");
  return plain.kind === "spoke" || tls.kind === "spoke" ? { kind: "spoke" } : { kind: "silent" };
}

function canConnect(port: number, timeoutMs: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** The error code a listen on host:port gets; undefined when it listened (closed at once). */
function bindError(port: number, host: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(undefined)));
  });
}

/** The addresses a receiver given `host` listens on. A wildcard serves every address of this
 *  computer, and a program on one of them (a LAN address) would get the phones that come
 *  there: each is tried on its own. IPv6 only where the receiver listens on it. */
export function bindTargets(host: string | undefined): string[] {
  const h = host ?? "0.0.0.0";
  if (h !== "0.0.0.0" && h !== "::") return [h];
  const mine = Object.values(os.networkInterfaces())
    .flat()
    .flatMap((a) => (a && (a.family === "IPv4" || (h === "::" && a.scopeid === 0)) ? [a.address] : []));
  return [...new Set([h, ...mine])];
}

/** Nothing listens on loopback in either family (`localhost` may be ::1), nor on any
 *  address a receiver given `host` would listen on, and it could listen there: what
 *  `--port-fallback` looks for. Any refusal but "in use" (EADDRNOTAVAIL, EACCES) is the
 *  receiver's own to say. */
export async function portFree(port: number, host?: string): Promise<boolean> {
  for (const a of ["127.0.0.1", "::1"]) if (await canConnect(port, 500, a)) return false;
  for (const a of bindTargets(host)) if ((await bindError(port, a)) === "EADDRINUSE") return false;
  return true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Who holds 127.0.0.1:<port> now. A listener that is silent through every try, and named
 *  by no live run.json, is another program. */
export async function probePort(port: number, o: ProbeOptions): Promise<PortHolder> {
  const tries = o.tries ?? [1000, 2000, 4000];
  let user: PortUser | undefined;
  const who = (): PortUser => {
    user ??= portUser(port, o.exec, o.platform);
    return user;
  };
  if (!(await canConnect(port, 500)))
    return (await portFree(port, o.host)) ? { kind: "free" } : { kind: "other", user: who() };
  // A receiver of ours that is still loading accepts and doesn't answer. Its run.json says
  // so only when its pid is the one listening (a pid is reused, after a reboot say). Where
  // the system won't say which pid listens (a listener of another user's), the pid must at
  // least be a sessionpipe-gui receiver by its command line.
  const run = [...new Set(o.runFiles)]
    .map((dir) => readRunFileRaw(dir))
    .find((r) => r !== null && r.port === port && pidAlive(r.pid));
  let proven: boolean | undefined;
  const listensAsRun = (): boolean => {
    if (!run) return false;
    const pid = who().pid;
    proven ??= pid !== undefined ? pid === run.pid : isReceiverProcess(run.pid, o.exec, o.platform);
    return proven;
  };
  for (const [i, timeoutMs] of tries.entries()) {
    if (i > 0) await sleep(500);
    const h = await ask(port, timeoutMs);
    if (h.kind === "ours") return h;
    // An answer that isn't ours is another program's, whatever a run.json says.
    if (h.kind === "spoke") break;
    if (run && listensAsRun()) return { kind: "oursBusy", version: run.version, url: run.url, pid: run.pid };
  }
  return { kind: "other", user: who() };
}

/** A command line that runs a sessionpipe-gui: its bin, or node on its dist/cli.js. */
export const isReceiverCommand = (line: string): boolean =>
  /(?:^|[\s/\\])sessionpipe-gui(?:[/\\]dist[/\\]cli\.js)?(?:\s|$)/.test(line.trim());

/** Is <pid> a sessionpipe-gui, by its command line (`ps`)? Windows never needs to ask:
 *  netstat names every listener's pid there. */
export function isReceiverProcess(pid: number, exec: ServiceEnv["exec"], platform: NodeJS.Platform): boolean {
  if (platform === "win32") return false;
  try {
    const r = exec(platform === "darwin" ? "/bin/ps" : "ps", ["-p", String(pid), "-o", "command="]);
    return r.code === 0 && isReceiverCommand(r.stdout);
  } catch {
    return false;
  }
}

/** Which program listens on <port>, as far as the system says. Never throws: `{}` when it
 *  can't tell. */
export function portUser(port: number, exec: ServiceEnv["exec"], platform: NodeJS.Platform): PortUser {
  try {
    if (platform === "win32") {
      const pid = parseNetstat(exec(system32(process.env, "netstat.exe"), ["-ano", "-p", "TCP"]).stdout, port);
      if (pid === undefined) return {};
      // pid 4 is http.sys: a URL another app registered with Windows, not a program of its own.
      if (pid === 4) return { name: WINDOWS_ITSELF, pid };
      const r = exec(system32(process.env, "tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
      const name = parseTasklist(r.stdout);
      return name ? { name, pid } : { pid };
    }
    // In full on macOS: the app may start the installer with a PATH that has no /usr/sbin.
    const lsof = () =>
      parseLsof(
        exec(platform === "darwin" ? "/usr/sbin/lsof" : "lsof", [
          "+c",
          "0",
          "-nP",
          `-iTCP:${port}`,
          "-sTCP:LISTEN",
          "-Fpc",
        ]).stdout,
      );
    if (platform === "darwin") {
      const u = lsof();
      if (u.pid !== undefined) return u;
      // lsof run by a user doesn't see another user's listener (root's); netstat names it.
      const n = parseNetstatMac(exec("/usr/sbin/netstat", ["-anv", "-p", "tcp"]).stdout, port);
      if (n.pid === undefined || n.name) return n;
      const name = cleanName(
        exec("/bin/ps", ["-p", String(n.pid), "-o", "comm="])
          .stdout.split("/")
          .pop() ?? "",
      );
      return name ? { name, pid: n.pid } : n;
    }
    if (platform !== "linux") return lsof();
    const r = exec("ss", ["-Hltnp", "sport", "=", `:${port}`]);
    const u = r.code === 0 ? parseSs(r.stdout) : {};
    return u.pid !== undefined ? u : lsof();
  } catch {
    return {};
  }
}

/** The product a person knows, for the few programs whose process names hide it. */
const PRODUCTS: [RegExp, string][] = [[/^(?:com\.docker\.|vpnkit|docker-proxy$|dockerd$|docker desktop$)/i, "Docker"]];

/** A program's name as one line can carry it: no control or format characters (bidi
 *  marks, zero-width ones), one space at most between words, no ".exe", at most 60
 *  characters (code points, so none is cut in half), and the product's name where a
 *  process name hides it. Undefined when nothing is left. */
export function cleanName(raw: string): string | undefined {
  const name = raw
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .replace(/\.exe$/i, "");
  const cut = Array.from(name).slice(0, 60).join("").trim();
  if (!cut) return undefined;
  return PRODUCTS.find(([re]) => re.test(cut))?.[1] ?? cut;
}

const pidOf = (s: string | undefined): number | undefined =>
  s && /^\d+$/.test(s) && Number(s) > 0 ? Number(s) : undefined;

/** `lsof -Fpc`: the first process, `p<pid>` then `c<name>`. */
export function parseLsof(out: string): PortUser {
  const u: PortUser = {};
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      if (u.pid !== undefined) break;
      u.pid = pidOf(line.slice(1));
    } else if (line.startsWith("c") && u.pid !== undefined) {
      const name = cleanName(line.slice(1));
      if (name) u.name = name;
    }
  }
  return u.pid === undefined ? {} : u;
}

/** `ss -Hltnp`: `users:(("name",pid=N,fd=M))`. */
export function parseSs(out: string): PortUser {
  const m = /users:\(\("(.*?)",pid=(\d+),/.exec(out);
  const pid = pidOf(m?.[2]);
  if (!m || pid === undefined) return {};
  const name = cleanName(m[1]!);
  return name ? { name, pid } : { pid };
}

/** `netstat -ano -p TCP`: the pid (last column) of the row listening on <port>. A listening
 *  row is told by its foreign address, `0.0.0.0:0`: the state column is in the system's
 *  language. */
export function parseNetstat(out: string, port: number): number | undefined {
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] === "TCP" && cols[1]?.endsWith(`:${port}`) && cols[2]?.endsWith(":0")) {
      const pid = pidOf(cols.at(-1));
      if (pid !== undefined) return pid;
    }
  }
  return undefined;
}

/** macOS `netstat -anv -p tcp`: the process listening on <port>, by its `process:pid`
 *  column, else the pid column of an older layout (`rhiwat shiwat pid epid state`). The
 *  local address ends in `.<port>`. */
export function parseNetstatMac(out: string, port: number): PortUser {
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (!cols[0]?.startsWith("tcp") || !cols[3]?.endsWith(`.${port}`) || cols[5] !== "LISTEN") continue;
    const named = /\sLISTEN\s+(?:\d+\s+){4}(.+?):(\d+)\s/.exec(line);
    if (named) {
      const pid = pidOf(named[2]);
      const name = cleanName(named[1]!);
      if (pid !== undefined) return name ? { name, pid } : { pid };
    }
    const older = /\sLISTEN\s+\d+\s+\d+\s+(\d+)\s+\d+\s+[0-9a-fx]+\s/.exec(line);
    const pid = pidOf(older?.[1]);
    if (pid !== undefined) return { pid };
  }
  return {};
}

/** `tasklist /FO CSV /NH`: the first field of the first row, the image name. */
export function parseTasklist(out: string): string | undefined {
  const m = /^"([^"]*)"/.exec(out.trim());
  return m ? cleanName(m[1]!) : undefined;
}
