// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePortTaken, portMovedLine, portTakenLine, portUserWords } from "./portTaken.js";

const table = JSON.parse(readFileSync(new URL("./install-lines.json", import.meta.url), "utf8")) as {
  lines: { line: string; progress: string | null; port: number | null }[];
};
const lines = table.lines.map((l) => l.line);

describe("the installer's words for a port another program holds", () => {
  it("names the program by what the system said, else as another program", () => {
    expect(portUserWords({ name: "Docker", pid: 812 })).toBe("Docker (pid 812)");
    expect(portUserWords({ name: "Docker" })).toBe("Docker");
    expect(portUserWords({ pid: 812 })).toBe("another program (pid 812)");
    expect(portUserWords({})).toBe("another program");
  });

  it("the moved line is one the desktop shell knows (shared/install-lines.json)", () => {
    expect(lines).toContain(portMovedLine(7373, { name: "Docker", pid: 812 }, 7374));
    expect(lines).toContain(portMovedLine(7373, {}, 7374));
  });

  it("a refusal keeps the CLI's hint; after --port-fallback it says which ports it tried instead", () => {
    expect(portTakenLine({ port: 7373, user: {} })).toBe("port 7373 is in use by another program (try --port)");
    expect(portTakenLine({ port: 7373, user: { name: "Docker", pid: 812 }, alsoTaken: { from: 7374, to: 7399 } })).toBe(
      "port 7373 is in use by Docker (pid 812), and so is every port from 7374 to 7399",
    );
  });

  it("reads every refusal back, an older installer's and a prefixed one too", () => {
    for (const t of [
      { port: 7373, user: {} },
      { port: 7373, user: { name: "Docker", pid: 812 } },
      { port: 7373, user: { pid: 812 } },
      { port: 7373, user: { name: "python3.12" }, alsoTaken: { from: 7374, to: 7399 } },
    ])
      expect(parsePortTaken(portTakenLine(t))).toEqual(t);
    expect(parsePortTaken("sessionpipe-gui: port 7373 is in use by another program (try --port)")).toEqual({
      port: 7373,
      user: {},
    });
    expect(parsePortTaken("  port 7373 is in use by Google Chrome Helper (pid 4242)  ")).toEqual({
      port: 7373,
      user: { name: "Google Chrome Helper", pid: 4242 },
    });
  });

  it("reads nothing into any other line", () => {
    for (const l of [
      ...lines,
      "port 7373 is in use (try --port)",
      "a sessionpipe-gui already answers on :7373; stop it first, or install on another --port",
      "",
    ])
      expect(parsePortTaken(l)).toBeNull();
  });
});
