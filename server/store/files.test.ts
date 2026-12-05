// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StoredEvent, sessionKey } from "../../shared/api.js";
import { Session, SID, tempDir } from "../../test/events.js";
import { EventFiles } from "./files.js";
import { Store } from "./store.js";

let tmp: { dir: string; cleanup: () => void };

beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => {
  tmp.cleanup();
});

const stored = (s: Session, type: string): StoredEvent =>
  ({ ...s.ev(type), arrivedAt: new Date().toISOString(), source: "http" }) as StoredEvent;
const seqs = (files: EventFiles) => {
  const out: number[] = [];
  files.scanEach((_f, line) => out.push(line.event.session.seq));
  return out;
};

describe("EventFiles.append after one that was cut short", () => {
  it("starts on a line of its own, so only the cut event is lost", () => {
    const files = new EventFiles(tmp.dir);
    const s = new Session();
    const first = files.append("claude-code", SID, [stored(s, "session.started")], 0);
    const file = files.file("claude-code", SID);
    const cut = JSON.stringify(stored(s, "turn.started")).slice(0, 40);
    appendFileSync(file, cut);
    const a = stored(s, "turn.ended");
    const b = stored(s, "session.ended");
    // The store's own idea of the size is what it was before the cut write.
    const r = files.append("claude-code", SID, [a, b], first.size);
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines[1]).toBe(cut);
    expect(lines.map((l) => l.length > 0)).toEqual([true, true, true, true, false]);
    expect(seqs(files)).toEqual([0, 2, 3]);
    expect(r.size).toBe(statSync(file).size);
    expect(files.readAt("claude-code", SID, r.lines).map((e) => e?.id)).toEqual([a.id, b.id]);
  });

  it("takes its offsets from the file's end, not from a size that a failed write left behind", () => {
    const files = new EventFiles(tmp.dir);
    const s = new Session();
    files.append("claude-code", SID, [stored(s, "session.started")], 0);
    const file = files.file("claude-code", SID);
    // A write that failed part-way (a full disk) put whole lines down that the caller never counted.
    const lost = stored(s, "turn.started");
    appendFileSync(file, `${JSON.stringify(lost)}\n`);
    const a = stored(s, "turn.ended");
    const r = files.append("claude-code", SID, [a], 0);
    expect(r.size).toBe(statSync(file).size);
    expect(files.readAt("claude-code", SID, r.lines).map((e) => e?.id)).toEqual([a.id]);
  });

  it("adds no blank line to a file that is empty or ends a line", () => {
    const files = new EventFiles(tmp.dir);
    const s = new Session();
    const file = files.file("claude-code", SID);
    files.append("claude-code", SID, [stored(s, "session.started")], 0);
    writeFileSync(file, "");
    files.append("claude-code", SID, [stored(s, "turn.started")], 0);
    files.append("claude-code", SID, [stored(s, "turn.ended")], 0);
    expect(
      readFileSync(file, "utf8")
        .split("\n")
        .map((l) => l.length > 0),
    ).toEqual([true, true, false]);
  });

  it("a store reopened over a cut line keeps every whole event it accepts, across another restart", async () => {
    const s = new Session();
    const key = sessionKey("claude-code", SID);
    let store = new Store(tmp.dir, { tickMs: 1_000, statsMs: 1_000 });
    store.ingest([s.ev("session.started"), s.ev("turn.started", { turn_id: "t1" })], "http");
    await store.close();
    const file = path.join(tmp.dir, "events", "claude-code", `${SID}.jsonl`);
    appendFileSync(file, JSON.stringify(s.ev("tool.started")).slice(0, 40));
    store = new Store(tmp.dir, { tickMs: 1_000, statsMs: 1_000 });
    const ended = s.ev("turn.ended", { turn_id: "t1" });
    const gone = s.ev("session.ended");
    expect(store.ingest([ended, gone], "outbox").accepted).toBe(2);
    expect(store.sessionDetail(key)?.events.map((e) => e.id)).toContain(ended.id);
    await store.close();
    store = new Store(tmp.dir, { tickMs: 1_000, statsMs: 1_000 });
    try {
      expect(store.sessionDetail(key)?.events.map((e) => e.session.seq)).toEqual([0, 1, 3, 4]);
      expect(store.stats().storageBytes).toBe(statSync(file).size);
    } finally {
      await store.close();
    }
  });

  it("a session whose only line was cut is counted once in the storage figure when it appends again", async () => {
    const s = new Session();
    const key = sessionKey("claude-code", SID);
    const file = path.join(tmp.dir, "events", "claude-code", `${SID}.jsonl`);
    new EventFiles(tmp.dir).append("claude-code", SID, [], 0);
    appendFileSync(file, JSON.stringify(s.ev("session.started")).slice(0, 40));
    const store = new Store(tmp.dir, { tickMs: 1_000, statsMs: 1_000 });
    try {
      expect(store.stats().storageBytes).toBe(40);
      expect(store.ingest([s.ev("turn.started", { turn_id: "t1" })], "outbox").accepted).toBe(1);
      expect(store.stats().storageBytes).toBe(statSync(file).size);
      expect(store.sessionDetail(key)?.events.map((e) => e.session.seq)).toEqual([1]);
      expect(store.forget(key)).toBe(true);
      expect(store.stats().storageBytes).toBe(0);
    } finally {
      await store.close();
    }
  });

  it("so is one whose harness and id the file name had to change (safeName), and forget takes the figure back to 0", async () => {
    const id = `ses:${"x".repeat(170)} /1`;
    const s = new Session(id, "my harness");
    const key = sessionKey("my harness", id);
    const files = new EventFiles(tmp.dir);
    files.append("my harness", id, [], 0);
    const file = files.file("my harness", id);
    expect(path.basename(file)).not.toBe(`${id}.jsonl`);
    appendFileSync(file, JSON.stringify(s.ev("session.started")).slice(0, 40));
    const store = new Store(tmp.dir, { tickMs: 1_000, statsMs: 1_000 });
    try {
      expect(store.stats().storageBytes).toBe(40);
      expect(store.ingest([s.ev("turn.started", { turn_id: "t1" })], "outbox").accepted).toBe(1);
      expect(store.stats().storageBytes).toBe(statSync(file).size);
      expect(store.forget(key)).toBe(true);
      expect(store.stats().storageBytes).toBe(0);
    } finally {
      await store.close();
    }
  });
});
