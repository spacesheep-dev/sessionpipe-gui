// SPDX-License-Identifier: Apache-2.0
// The default skin is tokens.css word for word (so the first frame, before any script, is
// already on brand), and both shipped skins keep the brand's colour rules (docs/brand.md):
// the orange reads as a dot or glyph (3:1) and as text in its text cut (4.5:1), the phone's
// tint keeps the same two cuts, ink on an orange fill reads, the ring reads and is never the
// orange, and the error crimson never comes near the orange.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastRatio, parseCssColor, STOCK_TEXT_TOKENS } from "./contrast.js";
import type { SkinTokens } from "./skin-api.js";
import { BUILTIN_SKINS, DEFAULT_SKIN_ID } from "./skins-builtin.js";

const css = readFileSync(new URL("../web/src/styles/tokens.css", import.meta.url), "utf8");
/** The custom properties of the first block that starts with `head`, by name. */
function block(head: string): Record<string, string> {
  const at = css.indexOf(head);
  expect(at, head).toBeGreaterThan(-1);
  const body = css.slice(at + head.length, css.indexOf("\n}", at));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/^\s*(--[a-z0-9-]+):\s*([^;]+);/gm)) out[m[1]!] = m[2]!.trim();
  return out;
}
const light = block(":root {");
const forced = block(':root[data-theme="dark"] {');
const media = block(':root:not([data-theme="light"]) {');
// A dark block sets what differs; the rest comes from :root.
const stock = { light, dark: { ...light, ...forced } };
const def = BUILTIN_SKINS.find((s) => s.id === DEFAULT_SKIN_ID)!;

/** sRGB → OKLab, with optional Machado (2009) severity 1.0 CVD matrix in linear sRGB. */
const CVD: Record<"normal" | "protan" | "deutan" | "tritan", readonly number[]> = {
  normal: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  protan: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deutan: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
  tritan: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
};
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
function oklab(c: string, mode: keyof typeof CVD = "normal"): [number, number, number] {
  const [sr, sg, sb] = parseCssColor(c)!.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  const m = CVD[mode];
  const r = clamp01(m[0]! * sr + m[1]! * sg + m[2]! * sb);
  const g = clamp01(m[3]! * sr + m[4]! * sg + m[5]! * sb);
  const b = clamp01(m[6]! * sr + m[7]! * sg + m[8]! * sb);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const mm = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * mm - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * mm + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * mm - 0.808675766 * s,
  ];
}
const dist = (a: string, b: string, mode: keyof typeof CVD = "normal") =>
  Math.hypot(...oklab(a, mode).map((v, i) => v - oklab(b, mode)[i]!));

describe("the Machined default skin", () => {
  it("is the default", () => {
    expect(DEFAULT_SKIN_ID).toBe("machined");
    expect(BUILTIN_SKINS.map((s) => s.id)).toEqual(["machined", "plain", "sessionpipe", "paper"]);
  });

  it("is tokens.css word for word, in both schemes and both dark blocks", () => {
    for (const scheme of ["light", "dark"] as const) {
      for (const [k, v] of Object.entries(def.tokens[scheme]!)) expect(stock[scheme][k], `${scheme} ${k}`).toBe(v);
      for (const [k, v] of Object.entries(STOCK_TEXT_TOKENS[scheme])) expect(stock[scheme][k], `stock ${k}`).toBe(v);
    }
    expect(media).toEqual(forced);
  });
});

describe("the brand's colour rules, in every shipped skin and scheme", () => {
  const classic = BUILTIN_SKINS.find((s) => s.id === "sessionpipe")!;
  const cases: [string, SkinTokens][] = [
    ["machined light", def.tokens.light!],
    ["machined dark", def.tokens.dark!],
    ["sessionpipe light", classic.tokens.light!],
    ["sessionpipe dark", classic.tokens.dark!],
    ["paper", BUILTIN_SKINS.find((s) => s.id === "paper")!.tokens.light!],
  ];
  for (const [name, t] of cases) {
    it(name, () => {
      const ratio = (a: keyof SkinTokens, b: keyof SkinTokens) => contrastRatio(t[a]!, t[b]!)!;
      for (const ground of ["--bg", "--bg-2"] as const) {
        expect(ratio("--needs", ground), `needs dot on ${ground}`).toBeGreaterThanOrEqual(3);
        expect(ratio("--needs-fg", ground), `needs text on ${ground}`).toBeGreaterThanOrEqual(4.5);
        expect(ratio("--tint", ground), `tint glyph on ${ground}`).toBeGreaterThanOrEqual(3);
        expect(ratio("--tint-fg", ground), `tint text on ${ground}`).toBeGreaterThanOrEqual(4.5);
        expect(ratio("--err", ground), `error text on ${ground}`).toBeGreaterThanOrEqual(4.5);
        expect(ratio("--focus", ground), `ring on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(ratio("--needs-ink", "--needs"), "text on the orange").toBeGreaterThanOrEqual(4.5);
      expect(ratio("--mark-fg", "--mark"), "a search hit").toBeGreaterThanOrEqual(7);
      const raised = name.includes("dark") ? "--bg-4" : "--bg-2";
      expect(ratio("--tint-fg", raised), `tint text on raised surface (${raised})`).toBeGreaterThanOrEqual(4.5);
      expect(ratio("--stale", "--bg"), "stale caution mark on page").toBeGreaterThanOrEqual(3);
      expect(dist(t["--err"]!, t["--needs"]!), "error vs accent, OKLab").toBeGreaterThanOrEqual(0.1);
      expect(dist(t["--err"]!, t["--needs"]!, "deutan"), "error vs accent, deutan").toBeGreaterThanOrEqual(0.1);
      expect(dist(t["--err"]!, t["--needs"]!, "tritan"), "error vs accent, tritan").toBeGreaterThanOrEqual(0.1);
      expect(dist(t["--tint"]!, t["--needs"]!), "phone control tint vs accent, OKLab").toBeGreaterThanOrEqual(0.25);
      for (const mode of ["normal", "deutan", "tritan"] as const) {
        expect(dist(t["--stale"]!, t["--needs"]!, mode), `caution vs accent, ${mode}`).toBeGreaterThanOrEqual(0.1);
      }
      for (const mode of ["normal", "protan", "deutan", "tritan"] as const) {
        expect(dist(t["--stale"]!, t["--work-fg"]!, mode), `clock vs arc, ${mode}`).toBeGreaterThanOrEqual(0.1);
      }
      // The ring never says needs you: far from the orange, or a neutral (ink or a grey).
      const [, fa, fb] = oklab(t["--focus"]!);
      expect(
        dist(t["--focus"]!, t["--needs"]!) >= 0.1 || Math.hypot(fa, fb) < 0.02,
        "ring vs accent: 0.1 apart in OKLab, or OKLCH chroma under 0.02",
      ).toBe(true);
    });
  }
});
