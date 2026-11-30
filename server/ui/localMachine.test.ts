// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from "vitest";
import { ROUTES } from "../../shared/api.js";
import { type Ctx, Router } from "../http/router.js";
import {
  argsForPatch,
  parseAskOutput,
  parseFoldersOutput,
  parseLocalMachinePatch,
  parseModeOutput,
  parseTitlesOutput,
  readLocalMachine,
  registerLocalMachine,
} from "./localMachine.js";

function fakeCtx(o: { thisComputer: boolean; body?: unknown }): Ctx {
  return {
    req: { headers: {} },
    res: {},
    url: new URL("http://127.0.0.1:7373/api/ui/local-machine"),
    params: {},
    remote: { ip: o.thisComputer ? "127.0.0.1" : "192.168.1.50", thisComputer: o.thisComputer, forwarded: false },
    cookies: () => ({}),
    body: async () => Buffer.from(JSON.stringify(o.body ?? {})),
    json: async <T>() => o.body as T,
  } as unknown as Ctx;
}

describe("localMachine parsers", () => {
  it("parses control mode output", () => {
    expect(parseModeOutput("  mode: auto\n  usage: sessionpipe control mode auto|safe|inherit\n")).toBe("auto");
    expect(parseModeOutput("\u001b[1m  mode: safe\u001b[0m\n")).toBe("safe");
    expect(parseModeOutput("mode: inherit\n")).toBe("inherit");
    expect(parseModeOutput("no mode here")).toBeUndefined();
  });

  it("parses control folders output", () => {
    const out = [
      "  Sessions you message may run in:",
      "    /Users/dev/Projects",
      "    ~/code/app",
      "    /Users/dev/Projects",
    ].join("\n");
    expect(parseFoldersOutput(out)).toEqual(["/Users/dev/Projects", "~/code/app"]);
    expect(parseFoldersOutput("  Sessions you message may run in:\n    none\n")).toEqual([]);
  });

  it("parses ask and titles outputs", () => {
    expect(parseAskOutput("  ask: on\n  daemon: running\n")).toBe(true);
    expect(parseAskOutput("  ask: off\n")).toBe(false);
    expect(
      parseTitlesOutput("  Session names come from this machine's files only, and no sign-in token is read."),
    ).toBe(false);
    expect(parseTitlesOutput("  Claude Code sessions with a claude.ai link take claude.ai's name.")).toBe(true);
  });

  it("validates patches and blocks option injection", () => {
    expect(parseLocalMachinePatch({ kind: "mode", mode: "auto" })).toEqual({ kind: "mode", mode: "auto" });
    expect(parseLocalMachinePatch({ kind: "mode", mode: "bypass" })).toBeNull();
    expect(parseLocalMachinePatch({ kind: "ask", on: true })).toEqual({ kind: "ask", on: true });
    expect(parseLocalMachinePatch({ kind: "titles", on: false })).toEqual({ kind: "titles", on: false });
    expect(parseLocalMachinePatch({ kind: "autoUpdate", on: true })).toEqual({ kind: "autoUpdate", on: true });
    expect(parseLocalMachinePatch({ kind: "folder.add", folder: "  ~/code/app  " })).toEqual({
      kind: "folder.add",
      folder: "~/code/app",
    });
    expect(parseLocalMachinePatch({ kind: "folder.add", folder: "--help" })).toBeNull();
    expect(parseLocalMachinePatch({ kind: "folder.add", folder: "/tmp/a\nrm -rf" })).toBeNull();
    expect(parseLocalMachinePatch({ kind: "folder.remove", folder: "" })).toBeNull();

    expect(argsForPatch({ kind: "mode", mode: "inherit" })).toEqual(["control", "mode", "inherit"]);
    expect(argsForPatch({ kind: "ask", on: false })).toEqual(["ask", "off"]);
    expect(argsForPatch({ kind: "titles", on: true })).toEqual(["titles", "on"]);
    expect(argsForPatch({ kind: "autoUpdate", on: false })).toEqual(["update", "off"]);
    expect(argsForPatch({ kind: "folder.add", folder: "~/Projects" })).toEqual([
      "control",
      "folders",
      "add",
      "~/Projects",
    ]);
  });
});

describe("registerLocalMachine", () => {
  const mockCli = () => {
    let mode = "safe";
    let ask = false;
    let titles = false;
    let autoUpdate = true;
    const folders = ["/Users/dev/code"];
    const calls: string[][] = [];
    const run = async (_bin: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "status --json") {
        return {
          stdout: JSON.stringify({
            version: "0.18.6",
            machine: "dev-laptop",
            control: { running: true },
            update: { auto: autoUpdate },
          }),
          stderr: "",
        };
      }
      if (key === "control mode") {
        if (args[2]) mode = args[2];
        return { stdout: `  mode: ${mode}\n`, stderr: "" };
      }
      if (key === "control folders") {
        if (args[2] === "add" && args[3] && !folders.includes(args[3])) folders.push(args[3]);
        if (args[2] === "remove" && args[3]) {
          const i = folders.indexOf(args[3]);
          if (i >= 0) folders.splice(i, 1);
        }
        return {
          stdout: `  Sessions you message may run in:\n${folders.map((f) => `    ${f}`).join("\n")}\n`,
          stderr: "",
        };
      }
      if (key === "ask status") return { stdout: `  ask: ${ask ? "on" : "off"}\n`, stderr: "" };
      if (args[0] === "ask" && (args[1] === "on" || args[1] === "off")) {
        ask = args[1] === "on";
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "titles") {
        if (args[1] === "on") titles = true;
        if (args[1] === "off") titles = false;
        return {
          stdout: titles
            ? "Claude Code sessions with a claude.ai link take claude.ai's name.\n"
            : "Session names come from this machine's files only, and no sign-in token is read.\n",
          stderr: "",
        };
      }
      if (args[0] === "update" && (args[1] === "on" || args[1] === "off")) {
        autoUpdate = args[1] === "on";
        return { stdout: "", stderr: "" };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    };
    return { run, calls };
  };

  it("refuses non-loopback callers with 403 loopback_only on GET and POST", async () => {
    const router = new Router();
    const cli = mockCli();
    registerLocalMachine(router, (h) => h, { findBin: () => "/usr/local/bin/sessionpipe", run: cli.run });
    const getHit = router.match("GET", ROUTES.ui.localMachine)!;
    const postHit = router.match("POST", ROUTES.ui.localMachine)!;

    expect(await getHit.handler(fakeCtx({ thisComputer: false }))).toEqual({
      status: 403,
      json: { reason: "loopback_only" },
    });
    expect(await postHit.handler(fakeCtx({ thisComputer: false, body: { kind: "mode", mode: "auto" } }))).toEqual({
      status: 403,
      json: { reason: "loopback_only" },
    });
    expect(cli.calls).toHaveLength(0);
  });

  it("reads and mutates local settings on loopback and notifies onChanged", async () => {
    const router = new Router();
    const cli = mockCli();
    const onChanged = vi.fn();
    registerLocalMachine(router, (h) => h, { findBin: () => "/usr/local/bin/sessionpipe", run: cli.run, onChanged });
    const getHit = router.match("GET", ROUTES.ui.localMachine)!;
    const postHit = router.match("POST", ROUTES.ui.localMachine)!;

    const initial = await getHit.handler(fakeCtx({ thisComputer: true }));
    expect(initial).toMatchObject({
      status: 200,
      json: {
        installed: true,
        machine: "dev-laptop",
        version: "0.18.6",
        controlRunning: true,
        mode: "safe",
        folders: ["/Users/dev/code"],
        ask: false,
        titles: false,
        autoUpdate: true,
      },
    });

    const updated = await postHit.handler(fakeCtx({ thisComputer: true, body: { kind: "mode", mode: "auto" } }));
    expect(updated).toMatchObject({ status: 200, json: { mode: "auto" } });
    expect(onChanged).toHaveBeenCalledTimes(1);

    const added = await postHit.handler(
      fakeCtx({ thisComputer: true, body: { kind: "folder.add", folder: "/Users/dev/work" } }),
    );
    expect(added).toMatchObject({ status: 200, json: { folders: ["/Users/dev/code", "/Users/dev/work"] } });

    const toggled = await postHit.handler(fakeCtx({ thisComputer: true, body: { kind: "ask", on: true } }));
    expect(toggled).toMatchObject({ status: 200, json: { ask: true } });
  });

  it("returns installed: false cleanly when sessionpipe is absent", async () => {
    expect(await readLocalMachine({ findBin: () => null })).toEqual({ installed: false });
  });
});
