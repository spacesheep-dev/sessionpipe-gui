// SPDX-License-Identifier: Apache-2.0
// Who holds a port, against real listeners on ports the OS picks (never 7373), and the
// system's words about a port's user read from fixtures.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WINDOWS_ITSELF } from "../../shared/portTaken.js";
import { writeRunFile } from "../runfile.js";
import { ensureCerts, opensslAvailable } from "../tls/certs.js";
import { processEnv } from "./index.js";
import {
  bindTargets,
  cleanName,
  isReceiverCommand,
  parseLsof,
  parseNetstat,
  parseNetstatMac,
  parseSs,
  parseTasklist,
  portFree,
  portUser,
  probePort,
} from "./port.js";

const HAVE_OPENSSL = opensslAvailable();
/** Where the test can say which program listens: lsof on macOS, ss on Linux. */
const NAMED = process.platform === "darwin" || process.platform === "linux";

let dir: string;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "spgui-port-"));
});
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
  rmSync(dir, { recursive: true, force: true });
});

/** Listens on a port the OS picks; the server and its connections go after the test. */
async function listen(server: net.Server, host = "0.0.0.0"): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  cleanup.push(() => {
    server.close();
    for (const s of sockets) s.destroy();
  });
  const a = server.address();
  if (!a || typeof a === "string") throw new Error("no port");
  return a.port;
}

const info =
  (version: string, delayMs = 0) =>
  (_req: http.IncomingMessage, res: http.ServerResponse) => {
    setTimeout(() => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ name: "sessionpipe-gui", version }));
    }, delayMs);
  };
/** A web server that isn't ours. */
const stranger = () => http.createServer((_req, res) => res.end("<h1>It works</h1>"));
/** Accepts and never says a word: a receiver loading a big board, or a stranger. */
const silent = () => net.createServer(() => {});

const exec = processEnv(os.tmpdir()).exec;
type Exec = typeof exec;
const probe = (port: number, o: { runFiles?: string[]; tries?: number[]; exec?: Exec } = {}) =>
  probePort(port, { runFiles: [], exec, platform: process.platform, ...o });
/** A system that won't say who listens (lsof, ss and netstat see nothing: another user's
 *  listener), and whose ps says `command` for any pid. */
const blind =
  (command = ""): Exec =>
  (cmd) =>
    /(^|\/)ps$/.test(cmd) && command
      ? { code: 0, stdout: `${command}\n`, stderr: "" }
      : { code: 1, stdout: "", stderr: "" };
const RECEIVER = "node /opt/homebrew/lib/node_modules/sessionpipe-gui/dist/cli.js --port 7373 --state /s --quiet";
/** An address of this computer that isn't loopback, when it has one. */
const lan = Object.values(os.networkInterfaces())
  .flat()
  .find((a) => a?.family === "IPv4" && !a.internal)?.address;
/** Whether this computer listens on ::1 at all. */
const v6 = await new Promise<boolean>((resolve) => {
  const s = net.createServer();
  s.once("error", () => resolve(false));
  s.listen(0, "::1", () => s.close(() => resolve(true)));
});
const run = (state: string, port: number, pid: number) =>
  writeRunFile(state, { port, pid, version: "0.9.2", url: `http://127.0.0.1:${port}`, startedAt: "x" });

describe("who holds a port", () => {
  it("nothing listening: free; a port that is held is not free", async () => {
    const held = await listen(silent());
    const s = net.createServer();
    const closed = await listen(s);
    await new Promise((resolve) => s.close(resolve));
    expect(await probe(closed)).toEqual({ kind: "free" });
    expect(await portFree(closed)).toBe(true);
    expect(await portFree(held)).toBe(false);
  });

  it("a stranger's web server: another program, named by the system", async () => {
    const port = await listen(stranger());
    const h = await probe(port);
    expect(h.kind).toBe("other");
    if (NAMED) expect(h).toEqual({ kind: "other", user: { name: "node", pid: process.pid } });
  });

  it("a sessionpipe-gui answering: ours, over http", async () => {
    const port = await listen(http.createServer(info("0.9.2")));
    expect(await probe(port)).toEqual({
      kind: "ours",
      version: "0.9.2",
      url: `http://127.0.0.1:${port}`,
      via: "http",
    });
  });

  it("a slow sessionpipe-gui (3 s to answer) is ours, never another program", async () => {
    const port = await listen(http.createServer(info("0.9.2", 3000)));
    expect(await probe(port)).toMatchObject({ kind: "ours", version: "0.9.2", via: "http" });
  }, 20_000);

  it.skipIf(!HAVE_OPENSSL)(
    "a TLS-only sessionpipe-gui is ours, over https",
    async () => {
      const m = ensureCerts(path.join(dir, "tls"), { hostname: "box.local", addresses: [] });
      const port = await listen(https.createServer({ key: m.key, cert: m.cert }, info("0.9.2")));
      expect(await probe(port, { tries: [1000] })).toEqual({
        kind: "ours",
        version: "0.9.2",
        url: `https://127.0.0.1:${port}`,
        via: "https",
      });
    },
    30_000,
  );

  it("one only its run.json knows (accepts, never answers) is ours, still loading", async () => {
    const port = await listen(silent());
    const state = path.join(dir, "state");
    run(state, port, process.pid);
    const t0 = Date.now();
    expect(await probe(port, { runFiles: [path.join(dir, "none"), state, state] })).toEqual({
      kind: "oursBusy",
      version: "0.9.2",
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
    });
    // One ask, with the first try's timeout: run.json is the proof.
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  it("a run.json whose pid is gone proves nothing: another program after the tries", async () => {
    const port = await listen(silent());
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const state = path.join(dir, "state");
    run(state, port, gone);
    const h = await probe(port, { runFiles: [state], tries: [200, 200] });
    expect(h.kind).toBe("other");
    if (NAMED) expect(h).toEqual({ kind: "other", user: { name: "node", pid: process.pid } });
  });

  it.runIf(NAMED)("a run.json naming a live pid that isn't the one listening proves nothing", async () => {
    const port = await listen(silent());
    const state = path.join(dir, "state");
    run(state, port, process.ppid);
    expect(await probe(port, { runFiles: [state], tries: [200] })).toMatchObject({ kind: "other" });
  });

  it("a stranger that answers is another program, whatever a run.json says, and is told at once", async () => {
    const port = await listen(stranger());
    const state = path.join(dir, "state");
    // A reused pid: run.json names the very pid that listens.
    run(state, port, process.pid);
    const t0 = Date.now();
    expect(await probe(port, { runFiles: [state] })).toMatchObject({ kind: "other" });
    // An answer is final: no second try.
    expect(Date.now() - t0).toBeLessThan(1500);
    // The system can't say who listens, and run.json names a live pid (1 is alive to anyone).
    run(state, port, 1);
    expect(await probe(port, { runFiles: [state], exec: blind(RECEIVER) })).toEqual({ kind: "other", user: {} });
  });

  it("where the system can't say who listens, run.json is proof only for a pid that runs a sessionpipe-gui", async () => {
    const port = await listen(silent());
    const state = path.join(dir, "state");
    run(state, port, 1);
    expect(await probe(port, { runFiles: [state], exec: blind("/usr/sbin/sshd -D"), tries: [200, 200] })).toEqual({
      kind: "other",
      user: {},
    });
    expect(await probe(port, { runFiles: [state], exec: blind(), tries: [200] })).toEqual({ kind: "other", user: {} });
    // Our own receiver, blocked while it loads a big board, listening as another user would.
    expect(await probe(port, { runFiles: [state], exec: blind(RECEIVER), tries: [200] })).toEqual({
      kind: "oursBusy",
      version: "0.9.2",
      url: `http://127.0.0.1:${port}`,
      pid: 1,
    });
  });

  it.runIf(process.platform === "darwin")(
    "on macOS netstat names a listener lsof can't see, so run.json still has to name that pid",
    async () => {
      const port = await listen(silent());
      const noLsof: Exec = (cmd, args) =>
        cmd.endsWith("lsof") ? { code: 1, stdout: "", stderr: "" } : exec(cmd, args);
      expect(portUser(port, noLsof, "darwin")).toEqual({ name: "node", pid: process.pid });
      const state = path.join(dir, "state");
      run(state, port, process.ppid);
      expect(await probe(port, { runFiles: [state], exec: noLsof, tries: [200] })).toMatchObject({ kind: "other" });
      run(state, port, process.pid);
      expect(await probe(port, { runFiles: [state], exec: noLsof, tries: [200] })).toMatchObject({
        kind: "oursBusy",
        pid: process.pid,
      });
    },
  );

  it.runIf(v6)("a program on ::1 alone holds the port: localhost may be ::1", async () => {
    const port = await listen(silent(), "::1");
    expect(await portFree(port)).toBe(false);
    expect(await probe(port, { tries: [200] })).toMatchObject({ kind: "other" });
  });

  it.runIf(lan !== undefined)(
    "a program on a LAN address alone holds the port for a receiver on every address, not for one on loopback",
    async () => {
      const port = await listen(silent(), lan);
      expect(await portFree(port)).toBe(false);
      expect(await probe(port, { tries: [200] })).toMatchObject({ kind: "other" });
      expect(await portFree(port, "127.0.0.1")).toBe(true);
      expect(await probe(port, { tries: [200], exec })).toMatchObject({ kind: "other" });
    },
  );

  it("a receiver on every address is tried on each of them; one given an address, on that one", () => {
    expect(bindTargets("127.0.0.1")).toEqual(["127.0.0.1"]);
    expect(bindTargets(undefined)[0]).toBe("0.0.0.0");
    expect(bindTargets(undefined)).toContain("127.0.0.1");
    if (lan) expect(bindTargets(undefined)).toContain(lan);
    expect(bindTargets(undefined).every((a) => !a.includes(":"))).toBe(true);
  });
});

describe("the system's word on who listens", () => {
  it("lsof -Fpc: the first process", () => {
    expect(parseLsof("p812\ncpython3.12\nf12\np900\ncother\nf3\n")).toEqual({ name: "python3.12", pid: 812 });
    expect(parseLsof("p812\nf12\n")).toEqual({ pid: 812 });
    expect(parseLsof("")).toEqual({});
    expect(parseLsof("cnode\n")).toEqual({});
  });

  it("ss -Hltnp: the users column", () => {
    expect(
      parseSs('LISTEN 0      511          0.0.0.0:7373      0.0.0.0:*    users:(("python3",pid=4242,fd=3))\n'),
    ).toEqual({ name: "python3", pid: 4242 });
    // Not root: other users' sockets come without a users column.
    expect(parseSs("LISTEN 0      4096         0.0.0.0:7373      0.0.0.0:*\n")).toEqual({});
    expect(parseSs("")).toEqual({});
  });

  it("netstat -ano: the pid of the row listening on the port, whatever the language of its state", () => {
    const out = [
      "",
      "Aktive Verbindungen",
      "",
      "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
      "  TCP    0.0.0.0:17373          0.0.0.0:0              ABHÖREN         11",
      "  TCP    127.0.0.1:7373         127.0.0.1:52001        HERGESTELLT     33",
      "  TCP    127.0.0.1:52000        127.0.0.1:7373         HERGESTELLT     22",
      "  TCP    0.0.0.0:7373           0.0.0.0:0              ABHÖREN         812",
      "  TCP    127.0.0.1:7373         127.0.0.1:52000        HERGESTELLT     812",
    ].join("\r\n");
    expect(parseNetstat(out, 7373)).toBe(812);
    expect(parseNetstat(out, 7374)).toBeUndefined();
    expect(parseNetstat("  TCP    0.0.0.0:7373           0.0.0.0:0              LISTENING       4\r\n", 7373)).toBe(4);
  });

  it("macOS netstat -anv: the process:pid column, else the older layout's pid column", () => {
    const now = [
      "Active Internet connections (including servers)",
      "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat          process:pid    state  options           gencnt    flags   flags1 usecnt rtncnt fltrs",
      "tcp4       0      0  127.0.0.1.7373         127.0.0.1.52001        ESTABLISHED          0            0  131072  131072             curl:33  00102 00000006 000000000236fade 00000001 00000800      1      0 000000",
      "tcp46      0      0  *.17373                *.*                    LISTEN                 0            0  131072  131072             node:11  00100 00000106 000000000236fadd 00000001 00000800      1      0 000000",
      "tcp4       0      0  *.7373                 *.*                    LISTEN                 0            0  131072  131072  com.docker.backend:812  00100 00000106 000000000236fadf 00000001 00000800      1      0 000000",
    ].join("\n");
    expect(parseNetstatMac(now, 7373)).toEqual({ name: "Docker", pid: 812 });
    expect(parseNetstatMac(now, 7374)).toEqual({});
    const older =
      "tcp4       0      0  127.0.0.1.7373         *.*                    LISTEN      131072 131072    812      0 00100 00000106\n";
    expect(parseNetstatMac(older, 7373)).toEqual({ pid: 812 });
  });

  it("http.sys (pid 4) on Windows is Windows itself, for another app", () => {
    const sys: Exec = (cmd) =>
      cmd.endsWith("netstat.exe")
        ? {
            code: 0,
            stdout: "  TCP    0.0.0.0:7373           0.0.0.0:0              LISTENING       4\r\n",
            stderr: "",
          }
        : { code: 0, stdout: '"System","4","Services","0","144 K"\r\n', stderr: "" };
    expect(portUser(7373, sys, "win32")).toEqual({ name: WINDOWS_ITSELF, pid: 4 });
  });

  it("a few process names say the product a person knows", () => {
    for (const raw of [
      "com.docker.backend",
      "com.docker.vpnkit",
      "vpnkit-bridge",
      "docker-proxy",
      "Docker Desktop.exe",
    ])
      expect(cleanName(raw)).toBe("Docker");
    for (const raw of ["node", "python3.12", "dockerish", "my-docker-proxy"]) expect(cleanName(raw)).toBe(raw);
  });

  it("a receiver's command line: its bin, or node on its dist/cli.js; nothing else", () => {
    expect(isReceiverCommand(RECEIVER)).toBe(true);
    expect(isReceiverCommand("/usr/local/bin/sessionpipe-gui --port 7374")).toBe(true);
    expect(
      isReceiverCommand("node /home/runner/work/sessionpipe-gui/sessionpipe-gui/node_modules/vitest/vitest.mjs"),
    ).toBe(false);
    expect(isReceiverCommand("/usr/sbin/sshd -D")).toBe(false);
  });

  it("tasklist /FO CSV: the image name, without .exe; nothing for a message", () => {
    expect(parseTasklist('"Pythonw.exe","812","Console","1","120,000 K"\r\n')).toBe("Pythonw");
    expect(parseTasklist("INFO: No tasks are running which match the specified criteria.\r\n")).toBeUndefined();
    expect(parseTasklist("")).toBeUndefined();
  });

  it("a name is one short line: no control characters, no runs of spaces, at most 60 characters", () => {
    expect(parseLsof("p1\ncevil\u001b[31m\tname\u0007\n")).toEqual({ name: "evil[31m name", pid: 1 });
    expect(parseTasklist(`"${"x".repeat(80)}.EXE","1"`)).toBe("x".repeat(60));
    expect(parseSs('users:(("\u0001",pid=7,fd=3))')).toEqual({ pid: 7 });
  });

  it("a name carries no format characters (bidi, zero-width), and is cut by code points", () => {
    // A right-to-left override would show "x⁦​docker.exe" turned around.
    expect(cleanName("\u202eexe.rekcod\u200b \u2066x")).toBe("exe.rekcod x");
    const long = `${"a".repeat(59)}\u{1F600}tail`;
    expect(cleanName(long)).toBe(`${"a".repeat(59)}\u{1F600}`);
    expect(cleanName(`${"a".repeat(59)}\ud83d`)).toBe("a".repeat(59));
  });
});
