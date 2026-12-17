// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import { childTitles, shelfRows } from "./sessionList";

it("budgets four roots and can reveal an older selection without opening the floodgates", () => {
  const rows = Array.from({ length: 148 }, (_, i) => ({ s: { key: String(i) } }));
  expect(shelfRows(rows, false)).toEqual(rows.slice(0, 4));
  expect(shelfRows(rows, true)).toEqual(rows);
  expect(shelfRows(rows, false, "120")).toEqual([...rows.slice(0, 3), rows[120]]);
});

it("shortens only repeated prompt prefixes and preserves meaningful titles", () => {
  const prefix = "Review the entire checkout and report on ";
  expect(childTitles([prefix + "Tax", prefix + "Discounts", "Manual name"])).toEqual([
    "Tax",
    "Discounts",
    "Manual name",
  ]);
  expect(childTitles(["Fix tax", "Fix total"])).toEqual(["Fix tax", "Fix total"]);
  expect(childTitles([prefix + "Tax", prefix + "Tax"])).toEqual([prefix + "Tax", prefix + "Tax"]);
});
