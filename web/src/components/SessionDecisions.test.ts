// SPDX-License-Identifier: Apache-2.0
import "../native/test-env";
import type { SessionSummary } from "@shared/api";
import { expect, it } from "vitest";
import { attentionKey } from "../lib/hidden";
import { decisionRows } from "./SessionDecisions";

const session = { key: "codex:alpha", stateSince: "2026-10-17" } as SessionSummary;
const row = (id: string) => ({
  session,
  answerable: true,
  attention: { attentionId: id, at: "2026-10-17", message: "Approve " + id, kind: "permission" as const },
});
it("keeps distinct questions in one session and omits hidden, repeated and answered prompts", () => {
  const rows = [row("first"), row("first"), row("second"), row("hidden"), row("sent")];
  const shown = decisionRows(
    rows,
    { [attentionKey(session.key, "hidden")]: "2026-10-18" },
    { sent: { status: "sent", decision: "allow" } },
    null,
  );
  expect(shown.map((r) => r.question)).toEqual(["Approve first", "Approve second"]);
  expect(decisionRows(rows, { [session.key]: "2026-10-18" }, {}, null)).toHaveLength(0);
});
it("uses the kind for missing messages and at tier zero", () => {
  const raw = row("first");
  expect(decisionRows([raw], {}, {}, 0)[0]!.question).not.toContain("Approve");
  expect(decisionRows([{ ...raw, attention: { ...raw.attention, message: "" } }], {}, {}, 1)[0]!.question).toBeTruthy();
});
