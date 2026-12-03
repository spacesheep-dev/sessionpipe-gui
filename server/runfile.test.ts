// SPDX-License-Identifier: Apache-2.0
// run.json: written atomically, read back only while its pid lives, removed only by its
// owner; and the real thing: a receiver started from the CLI writes it on listen and
// removes it on SIGTERM, SIGINT and SIGHUP.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  pidAlive,
  readRunFile,
  readRunFileRaw,
  releaseRunFile,
  removeRunFile,
  runFilePath,
  writeRunFile,
} from "./runfile.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "spgui-run-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const info = (pid = process.pid) => ({
  port: 7827,
  pid,
  version: "0.2.0",
  url: "http://127.0.0.1:7827",
  startedAt: new Date().toISOString(),
});

describe("run.json", () => {
  it("is written atomically (no temporary file left) and read back", () => {
    const r = info();
    writeRunFile(dir, r);
    expect(readdirSync(dir)).toEqual(["run.json"]);
    expect(readRunFile(dir)).toEqual(r);
  });

  it("is ignored when its pid is dead (a crash) or when it is malformed", () => {
    // A pid that was alive and is not now.
    const child = spawn(process.execPath, ["-e", ""]);
    const pid = child.pid!;
    return new Promise<void>((resolve) =>
      child.on("exit", () => {
        writeRunFile(dir, info(pid));
        expect(pidAlive(pid)).toBe(false);
        expect(readRunFileRaw(dir)?.pid).toBe(pid);
        expect(readRunFile(dir)).toBeNull();
        writeFileSync(runFilePath(dir), "{ not json");
        expect(readRunFile(dir)).toBeNull();
        writeFileSync(runFilePath(dir), JSON.stringify({ port: "7827", pid: 1 }));
        expect(readRunFile(dir)).toBeNull();
        resolve();
      }),
    );
  });

  it("is removed only by the process that wrote it", () => {
    writeRunFile(dir, info(process.pid + 100000));
    expect(removeRunFile(dir)).toBe(false);
    expect(existsSync(runFilePath(dir))).toBe(true);
    writeRunFile(dir, info());
    expect(removeRunFile(dir)).toBe(true);
    expect(existsSync(runFilePath(dir))).toBe(false);
    expect(removeRunFile(dir)).toBe(false);
  });

  it("is given back on release to the receiver it replaced, while that one runs", () => {
    const other = info(process.pid + 100000);
    const alive = (pid: number) => pid === other.pid;
    writeRunFile(dir, info());
    expect(releaseRunFile(dir, other, process.pid, alive)).toBe(true);
    expect(readRunFileRaw(dir)).toEqual(other);
    expect(readdirSync(dir)).toEqual(["run.json"]);
    // No longer ours (given back, or a third receiver took it): left alone.
    expect(releaseRunFile(dir, other, process.pid, alive)).toBe(false);
    expect(readRunFileRaw(dir)).toEqual(other);
  });

  it("is removed on release when the receiver it replaced is gone, or there was none", () => {
    const other = info(process.pid + 100000);
    writeRunFile(dir, info());
    expect(releaseRunFile(dir, other, process.pid, () => false)).toBe(true);
    expect(existsSync(runFilePath(dir))).toBe(false);
    writeRunFile(dir, info());
    expect(releaseRunFile(dir, null)).toBe(true);
    expect(existsSync(runFilePath(dir))).toBe(false);
    writeRunFile(dir, info());
    expect(releaseRunFile(dir, info(), process.pid, () => true)).toBe(true);
    expect(existsSync(runFilePath(dir))).toBe(false);
  });

  it("is removed on release when the previous entry cannot be written back", () => {
    const other = info(process.pid + 100000);
    writeRunFile(dir, info());
    // A folder where the temporary file goes makes the write-back fail.
    mkdirSync(`${runFilePath(dir)}.${process.pid}.tmp`);
    expect(releaseRunFile(dir, other, process.pid, () => true)).toBe(true);
    expect(existsSync(runFilePath(dir))).toBe(false);
  });

  it("leaves no temporary file when the rename fails", () => {
    // A folder (not empty) where run.json goes makes the rename fail.
    mkdirSync(path.join(runFilePath(dir), "x"), { recursive: true });
    expect(() => writeRunFile(dir, info())).toThrow();
    expect(readdirSync(dir)).toEqual(["run.json"]);
    expect(releaseRunFile(dir, info(process.pid + 100000), process.pid, () => true)).toBe(false);
    expect(readdirSync(dir)).toEqual(["run.json"]);
  });

  it("treats pid 1 (someone else's, EPERM) as alive and pid 0 as not", () => {
    expect(pidAlive(1)).toBe(true);
    expect(pidAlive(0)).toBe(false);
  });
});

// The CLI itself, bundled from source into the repo's ignored .tmp/ (so its packages
// resolve), started as a demo receiver on a free port with a scratch state dir.
describe("the receiver's run.json lifecycle", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let out: string;
  let cli: string;
  beforeAll(async () => {
    mkdirSync(path.join(root, ".tmp"), { recursive: true });
    out = mkdtempSync(path.join(root, ".tmp", "runfile-"));
    cli = path.join(out, "cli.js");
    await build({
      entryPoints: [path.join(root, "server/cli.ts")],
      outfile: cli,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      packages: "external",
      logLevel: "silent",
    });
  }, 60_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  const start = (state: string, { quiet = true } = {}): ChildProcess =>
    spawn(
      process.execPath,
      [
        cli,
        "--demo",
        "--no-outbox",
        ...(quiet ? ["--quiet"] : []),
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--state",
        state,
      ],
      { stdio: quiet ? "ignore" : ["ignore", "pipe", "ignore"] },
    );
  const waitFor = async (cond: () => boolean, ms = 10_000) => {
    const until = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > until) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  // Node cannot send SIGHUP on Windows: child.kill("SIGHUP") there ends the child abruptly.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it.skipIf(signal === "SIGHUP" && process.platform === "win32")(
      `is written on listen and removed on ${signal}`,
      async () => {
        const state = path.join(dir, "state");
        const child = start(state);
        try {
          await waitFor(() => readRunFile(state) !== null);
          const r = readRunFile(state)!;
          expect(r.pid).toBe(child.pid);
          expect(r.port).toBeGreaterThan(0);
          expect(r.url).toBe(`http://127.0.0.1:${r.port}`);
          const res = await fetch(`${r.url}/api/ui/info`);
          expect(((await res.json()) as { name: string }).name).toBe("sessionpipe-gui");
          const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
          child.kill(signal);
          expect(await exited).toBe(0);
          expect(existsSync(runFilePath(state))).toBe(false);
        } finally {
          child.kill("SIGKILL");
        }
      },
      20_000,
    );
  }

  // A closed terminal (SIGHUP), or a pipe whose reader the same Ctrl-C stopped: the output
  // is gone when the signal arrives, and the receiver still stops cleanly instead of dying
  // on a failed "stopping" write.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    it.skipIf(signal === "SIGHUP" && process.platform === "win32")(
      `stops cleanly on ${signal} after its output has gone away`,
      async () => {
        const state = path.join(dir, "state");
        const child = start(state, { quiet: false });
        try {
          await waitFor(() => readRunFile(state) !== null);
          child.stdout!.destroy();
          const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
          child.kill(signal);
          expect(await exited).toBe(0);
          expect(existsSync(runFilePath(state))).toBe(false);
        } finally {
          child.kill("SIGKILL");
        }
      },
      20_000,
    );
  }

  // Two receivers on one state folder (a second one on another --port): the second takes
  // run.json at listen, and gives it back to the first when it stops, instead of leaving
  // no file while the first still answers.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    it(`a second receiver stopped by ${signal} gives run.json back to the first, still running`, async () => {
      const state = path.join(dir, "state");
      const first = start(state);
      let second: ChildProcess | undefined;
      try {
        await waitFor(() => readRunFile(state)?.pid === first.pid);
        const a = readRunFile(state)!;
        second = start(state);
        const b = second;
        await waitFor(() => readRunFile(state)?.pid === b.pid);
        const exited = new Promise((resolve) => b.on("exit", (code) => resolve(code)));
        b.kill(signal);
        expect(await exited).toBe(0);
        expect(readRunFile(state)).toEqual(a);
        expect((await fetch(`${a.url}/api/ui/info`)).status).toBe(200);
        const firstExited = new Promise((resolve) => first.on("exit", (code) => resolve(code)));
        first.kill("SIGTERM");
        expect(await firstExited).toBe(0);
        expect(existsSync(runFilePath(state))).toBe(false);
      } finally {
        second?.kill("SIGKILL");
        first.kill("SIGKILL");
      }
    }, 30_000);
  }

  it("the first receiver stopped first leaves the second one's run.json, which then removes it", async () => {
    const state = path.join(dir, "state");
    const first = start(state);
    let second: ChildProcess | undefined;
    try {
      await waitFor(() => readRunFile(state)?.pid === first.pid);
      second = start(state);
      const b = second;
      await waitFor(() => readRunFile(state)?.pid === b.pid);
      const firstExited = new Promise((resolve) => first.on("exit", (code) => resolve(code)));
      first.kill("SIGTERM");
      expect(await firstExited).toBe(0);
      expect(readRunFile(state)?.pid).toBe(b.pid);
      const exited = new Promise((resolve) => b.on("exit", (code) => resolve(code)));
      b.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(existsSync(runFilePath(state))).toBe(false);
    } finally {
      second?.kill("SIGKILL");
      first.kill("SIGKILL");
    }
  }, 30_000);

  it("a killed receiver leaves a stale file that readers ignore", async () => {
    const state = path.join(dir, "state");
    const child = start(state);
    await waitFor(() => readRunFile(state) !== null);
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    expect(readRunFileRaw(state)?.pid).toBe(child.pid);
    expect(readRunFile(state)).toBeNull();
  }, 20_000);
});
