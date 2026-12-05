// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { fuzzy, fuzzyFields } from "./fuzzy";

/** The characters a match underlines. */
const underlined = (text: string, positions: number[]) => positions.map((p) => text[p]).join("");

describe("fuzzy", () => {
  it("matches a subsequence case-insensitively and underlines it", () => {
    const m = fuzzy("pay", "Payments");
    expect(m?.positions).toEqual([0, 1, 2]);
    expect(fuzzy("xyz", "Payments")).toBeNull();
    expect(fuzzy("", "Payments")).toEqual({ score: 0, positions: [] });
  });

  // "İ" (U+0130) lowercases to "i" and a combining dot, two UTF-16 units where the text has
  // one, so indexes into the lowered text ran one past the text's own characters.
  it("underlines the right characters after a dotted capital İ", () => {
    const text = "İstanbul payments";
    const m = fuzzy("pay", text);
    expect(m?.positions).toEqual([9, 10, 11]);
    expect(underlined(text, m?.positions ?? [])).toBe("pay");
    expect(fuzzy("x", "İX")?.positions).toEqual([1]);
  });

  it("does not throw on a match at the end of a text with a dotted capital İ", () => {
    expect(fuzzy("s", "İstanbul payments")?.positions).toEqual([1]);
    expect(fuzzy("ts", "İstanbul payments")?.positions).toEqual([15, 16]);
  });

  it("matches a dotted capital İ as an i, in the text and in the query", () => {
    expect(fuzzy("ist", "İstanbul")?.positions).toEqual([0, 1, 2]);
    expect(fuzzy("İst", "istanbul")?.positions).toEqual([0, 1, 2]);
    expect(fuzzy("İst", "İstanbul")?.positions).toEqual([0, 1, 2]);
  });

  it("still lowers a word-final sigma in a text with a dotted capital İ", () => {
    const text = "İzmir ΟΔΟΣ";
    expect(fuzzy("οδος", text)?.positions).toEqual([6, 7, 8, 9]);
    expect(fuzzy("ΟΔΟΣ", text)?.positions).toEqual([6, 7, 8, 9]);
  });

  it("keeps lower-casing text without an İ as it was", () => {
    expect(fuzzy("k", "K")?.positions).toEqual([0]); // the Kelvin sign
    expect(fuzzy("οδος", "ΟΔΟΣ")?.positions).toEqual([0, 1, 2, 3]); // the final sigma
    expect(fuzzy("ss", "straße")).toBeNull(); // no case folding
  });
});

describe("fuzzyFields", () => {
  it("does not throw on a field with a dotted capital İ and underlines the right characters", () => {
    const fields = ["Claude", "İzmir deployments"];
    const m = fuzzyFields("ments", fields);
    expect(m?.positions[0]).toEqual([]);
    expect(underlined(fields[1] as string, m?.positions[1] ?? [])).toBe("ments");
  });
});
