// SPDX-License-Identifier: Apache-2.0
// Owned by: packaging. Who holds 127.0.0.1:<port> before `service install` puts a receiver
// there: nothing, a sessionpipe-gui (answering, or named by its run.json and still
// loading), or another program, named when the system says which. A busy receiver, one
// started another way and a TLS-only one are all ours: only a listener that is none of
// these is "another program".
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { PortUser } from "../../shared/portTaken.js";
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

function canConnect(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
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

/** Nothing listens on <port> and a receiver could: what `--port-fallback` looks for. */
export async function portFree(port: number, host?: string): Promise<boolean> {
  return !(await canConnect(port, 500)) && (await bindError(port, host ?? "0.0.0.0")) === undefined;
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
  if (!(await canConnect(port, 500))) {
    // Any other refusal (EADDRNOTAVAIL, EACCES) is the receiver's own to say.
    const code = await bindError(port, o.host ?? "0.0.0.0");
    return code === "EADDRINUSE" ? { kind: "other", user: who() } : { kind: "free" };
  }
  // A receiver of ours that is still loading accepts and doesn't answer. Its run.json says
  // so, if its pid is the one listening: a pid reused by another program proves nothing.
  const listening = (pid: number) => who().pid === undefined || who().pid === pid;
  const run = [...new Set(o.runFiles)]
    .map((dir) => readRunFileRaw(dir))
    .find((r) => r !== null && r.port === port && pidAlive(r.pid) && listening(r.pid));
  if (run) {
    const h = await ask(port, tries[0] ?? 1000);
    return h.kind === "ours" ? h : { kind: "oursBusy", version: run.version, url: run.url, pid: run.pid };
  }
  // Silence is asked again (a busy receiver); any answer that isn't ours is final.
  for (const [i, timeoutMs] of tries.entries()) {
    if (i > 0) await sleep(500);
    const h = await ask(port, timeoutMs);
    if (h.kind === "ours") return h;
    if (h.kind === "spoke") break;
  }
  return { kind: "other", user: who() };
}

/** Which program listens on <port>, as far as the system says. Never throws: `{}` when it
 *  can't tell. */
export function portUser(port: number, exec: ServiceEnv["exec"], platform: NodeJS.Platform): PortUser {
  try {
    if (platform === "win32") {
      const pid = parseNetstat(exec(system32(process.env, "netstat.exe"), ["-ano", "-p", "TCP"]).stdout, port);
      if (pid === undefined) return {};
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
    if (platform !== "linux") return lsof();
    const r = exec("ss", ["-Hltnp", "sport", "=", `:${port}`]);
    const u = r.code === 0 ? parseSs(r.stdout) : {};
    return u.pid !== undefined ? u : lsof();
  } catch {
    return {};
  }
}

/** A program's name as one line can carry it: no control characters, one space at most
 *  between words, no ".exe", at most 60 characters. Undefined when nothing is left. */
function cleanName(raw: string): string | undefined {
  const name = raw
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .replace(/\.exe$/i, "")
    .slice(0, 60)
    .trim();
  return name || undefined;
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

/** `tasklist /FO CSV /NH`: the first field of the first row, the image name. */
export function parseTasklist(out: string): string | undefined {
  const m = /^"([^"]*)"/.exec(out.trim());
  return m ? cleanName(m[1]!) : undefined;
}
