// SPDX-License-Identifier: Apache-2.0
// Per-device fold persistence: project (p:) and folder (f:) folds survive reload past the
// non-group entry cap while session/open entries stay bounded.
import "../native/test-env";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FOLDED_KEY } from "./folded";

async function loadFresh() {
  vi.resetModules();
  return import("./folded");
}

function readStored(useFolded: typeof import("./folded").useFolded): ReadonlySet<string> {
  let out: ReadonlySet<string> = new Set();
  function Probe() {
    [out] = useFolded();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return out;
}

function readTreeFolds(
  useTreeFolds: typeof import("./folded").useTreeFolds,
  parents: readonly string[],
): ReadonlySet<string> {
  let out: ReadonlySet<string> = new Set();
  function Probe() {
    [out] = useTreeFolds(parents);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return out;
}

describe("folded storage", () => {
  beforeEach(() => {
    localStorage.removeItem(FOLDED_KEY);
    vi.resetModules();
  });

  it("stores only exceptions for older buckets and keeps time folds outside the session cap", async () => {
    const first = await loadFresh();
    expect([...readStored(first.useFolded)]).toEqual(["t:month", "t:older"]);
    first.setFoldedKeys(["t:month", "t:older"], false);
    first.setFoldedKey("t:today", true);
    first.setFoldedKeys(
      Array.from({ length: 501 }, (_, i) => `open:codex:${i}`),
      true,
    );
    const raw = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    expect(raw).toHaveLength(503);
    expect(raw).toEqual(expect.arrayContaining(["open:t:month", "open:t:older", "t:today"]));
    const second = await loadFresh();
    const folds = readTreeFolds(second.useTreeFolds, []);
    expect(folds.has("t:today")).toBe(true);
    expect(folds.has("t:month")).toBe(false);
    expect(folds.has("t:older")).toBe(false);
    second.setFoldedKey("t:older", true);
    expect(localStorage.getItem(FOLDED_KEY)).not.toContain("t:older");
    expect(readStored((await loadFresh()).useFolded).has("t:older")).toBe(true);
  });

  it("keeps project and folder folds across reload after 501 open entries while capping non-group entries", async () => {
    const first = await loadFresh();
    first.setFoldedKey("p:repo:atlas-web", true);
    first.setFoldedKey("f:priority", true);
    first.setFoldedKeys(
      Array.from({ length: 501 }, (_, i) => `open:codex:s${i}`),
      true,
    );

    const raw = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]") as string[];
    const nonGroup = raw.filter((k) => !k.startsWith("p:") && !k.startsWith("f:"));
    expect(nonGroup).toHaveLength(500);
    expect(nonGroup).not.toContain("open:codex:s0");
    expect(nonGroup).toContain("open:codex:s1");
    expect(nonGroup).toContain("open:codex:s500");

    const reloaded = await loadFresh();
    const stored = readStored(reloaded.useFolded);
    expect(stored.has("p:repo:atlas-web")).toBe(true);
    expect(stored.has("f:priority")).toBe(true);
    expect(stored.has("open:codex:s0")).toBe(false);
    expect(stored.has("open:codex:s1")).toBe(true);
    expect(stored.has("open:codex:s500")).toBe(true);

    const treeFolds = readTreeFolds(reloaded.useTreeFolds, ["codex:s0", "codex:s1", "codex:s500"]);
    expect(treeFolds.has("p:repo:atlas-web")).toBe(true);
    expect(treeFolds.has("f:priority")).toBe(true);
    expect(treeFolds.has("codex:s0")).toBe(true);
    expect(treeFolds.has("codex:s1")).toBe(false);
    expect(treeFolds.has("codex:s500")).toBe(false);
  });

  it("removes unfolded groups and caps mixed non-group entries at 500", async () => {
    const first = await loadFresh();
    first.setFoldedKey("p:repo:billing-api", true);
    first.setFoldedKey("f:archive", true);
    first.setFoldedKey("p:repo:billing-api", false);
    first.setFoldedKeys(
      Array.from({ length: 260 }, (_, i) => `codex:legacy-${i}`),
      true,
    );
    first.setFoldedKeys(
      Array.from({ length: 260 }, (_, i) => `open:codex:live-${i}`),
      true,
    );

    const raw = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]") as string[];
    const nonGroup = raw.filter((k) => !k.startsWith("p:") && !k.startsWith("f:"));
    expect(nonGroup).toHaveLength(500);
    expect(nonGroup).not.toContain("codex:legacy-0");
    expect(nonGroup).not.toContain("codex:legacy-19");
    expect(nonGroup).toContain("codex:legacy-20");
    expect(nonGroup).toContain("open:codex:live-259");

    const reloaded = await loadFresh();
    const stored = readStored(reloaded.useFolded);
    expect(stored.has("f:archive")).toBe(true);
    expect(stored.has("p:repo:billing-api")).toBe(false);
  });
});
