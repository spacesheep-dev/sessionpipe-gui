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
import { writeRunFile } from "../runfile.js";
import { ensureCerts, opensslAvailable } from "../tls/certs.js";
import { processEnv } from "./index.js";
import { parseLsof, parseNetstat, parseSs, parseTasklist, portFree, probePort } from "./port.js";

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
async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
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
const probe = (port: number, o: { runFiles?: string[]; tries?: number[] } = {}) =>
  probePort(port, { runFiles: [], exec, platform: process.platform, ...o });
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
});

describe("the system's word on who listens", () => {
  it("lsof -Fpc: the first process", () => {
    expect(parseLsof("p812\ncDocker Desktop\nf12\np900\ncother\nf3\n")).toEqual({ name: "Docker Desktop", pid: 812 });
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
      "  TCP    127.0.0.1:52000        127.0.0.1:7373         HERGESTELLT     22",
      "  TCP    0.0.0.0:7373           0.0.0.0:0              ABHÖREN         812",
      "  TCP    127.0.0.1:7373         127.0.0.1:52000        HERGESTELLT     812",
    ].join("\r\n");
    expect(parseNetstat(out, 7373)).toBe(812);
    expect(parseNetstat(out, 7374)).toBeUndefined();
    expect(parseNetstat("  TCP    0.0.0.0:7373           0.0.0.0:0              LISTENING       4\r\n", 7373)).toBe(4);
  });

  it("tasklist /FO CSV: the image name, without .exe; nothing for a message", () => {
    expect(parseTasklist('"Docker Desktop.exe","812","Console","1","120,000 K"\r\n')).toBe("Docker Desktop");
    expect(parseTasklist("INFO: No tasks are running which match the specified criteria.\r\n")).toBeUndefined();
    expect(parseTasklist("")).toBeUndefined();
  });

  it("a name is one short line: no control characters, no runs of spaces, at most 60 characters", () => {
    expect(parseLsof("p1\ncevil\u001b[31m\tname\u0007\n")).toEqual({ name: "evil[31m name", pid: 1 });
    expect(parseTasklist(`"${"x".repeat(80)}.EXE","1"`)).toBe("x".repeat(60));
    expect(parseSs('users:(("\u0001",pid=7,fd=3))')).toEqual({ pid: 7 });
  });
});
