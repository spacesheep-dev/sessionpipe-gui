// SPDX-License-Identifier: Apache-2.0
/// <reference lib="dom" />
// Voice-to-text dictation in ControlStrip and NewSessionSheet, driven by a controllable
// fake webkitSpeechRecognition injected per page against the control test server.
import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  CONTROL_BASE,
  type FakeDaemon,
  fakeDaemon,
  type PageKey,
  passkeyPage,
  postSession,
  seenSetupHere,
  sinkToken,
} from "./control-helpers.js";
import { STREAM_KINDS } from "./control-shell.js";

test.describe.configure({ mode: "serial" });
test.skip(({ isMobile }) => isMobile, "desktop project");

const tag = () => randomUUID().slice(0, 6);

const advertising = (name: string) => ({
  name,
  harnesses: ["claude-code"],
  folders: ["/Users/e2e/code"],
  mode: "auto" as const,
  files: true,
  start: {
    "claude-code": { permissions: ["read", "safe", "edits", "auto"], permission: "auto", any_model: true },
  },
});

interface SpeechController {
  emitStart(): void;
  emitResult(items: Array<{ transcript: string; isFinal: boolean }>, resultIndex?: number): void;
  emitError(error: string): void;
  emitEnd(): void;
  counts(): { started: number; stopped: number; aborted: number };
}

interface NativeSpeechCall {
  cmd: string;
  runId?: number;
  lang?: string;
  channelKey?: string;
}

interface NativeSpeechController {
  emit(runId: number, event: Record<string, unknown>): void;
  calls(): NativeSpeechCall[];
  latestRunId(): number | null;
}

declare global {
  interface Window {
    __speech?: SpeechController;
    __nativeSpeech?: NativeSpeechController;
  }
}

async function installFakeSpeech(page: Page): Promise<void> {
  await page.addInitScript(() => {
    interface FakeInstance {
      lang: string;
      continuous: boolean;
      interimResults: boolean;
      maxAlternatives: number;
      onstart: (() => void) | null;
      onresult: ((e: unknown) => void) | null;
      onerror: ((e: unknown) => void) | null;
      onend: (() => void) | null;
      start(): void;
      stop(): void;
      abort(): void;
    }

    const instances: FakeInstance[] = [];
    const counts = { started: 0, stopped: 0, aborted: 0 };

    class FakeSpeechRecognition implements FakeInstance {
      lang = "";
      continuous = false;
      interimResults = false;
      maxAlternatives = 1;
      onstart: (() => void) | null = null;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;

      constructor() {
        instances.push(this);
      }

      start() {
        counts.started += 1;
      }

      stop() {
        counts.stopped += 1;
      }

      abort() {
        counts.aborted += 1;
      }
    }

    const w = window as unknown as Record<string, unknown>;
    delete w.SpeechRecognition;
    w.webkitSpeechRecognition = FakeSpeechRecognition;

    const latest = () => instances[instances.length - 1];
    window.__speech = {
      emitStart() {
        latest()?.onstart?.();
      },
      emitResult(items, resultIndex = 0) {
        const results = items.map((item) => ({
          isFinal: item.isFinal,
          length: 1,
          0: { transcript: item.transcript },
        }));
        latest()?.onresult?.({ resultIndex, results });
      },
      emitError(error) {
        const cur = latest();
        cur?.onerror?.({ error });
        cur?.onend?.();
      },
      emitEnd() {
        latest()?.onend?.();
      },
      counts() {
        return { ...counts };
      },
    };
  });
}

async function disableSpeech(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.SpeechRecognition;
    delete w.webkitSpeechRecognition;
  });
}

let key: PageKey;
let sink: string;
const daemons: FakeDaemon[] = [];

test.afterAll(async () => {
  await Promise.all(daemons.map((d) => d.stop()));
});

test.beforeEach(async ({ context, page }) => {
  await seenSetupHere(context);
  key = await passkeyPage(context, page);
  sink ??= await sinkToken();
});

test("ControlStrip: interim enables Send, finals commit, Send flushes interim and ignores late results", async ({
  page,
}) => {
  await installFakeSpeech(page);
  const name = `dict-ctl-${tag()}`;
  const m = await fakeDaemon(key, advertising(name), { sinkToken: sink });
  daemons.push(m);
  const sess = await postSession(sink, { machine: name, cwd: "/Users/e2e/code", title: `Dict ${name}` });

  await page.goto(`${CONTROL_BASE}/s/${sess.harness}/${sess.id}`);
  const textarea = page.getByLabel("Message this session…");
  await expect(textarea).toBeEnabled();

  const mic = page.getByRole("button", { name: "Dictate message" });
  const send = page.getByRole("button", { name: "Send" });
  await expect(mic).toBeVisible();
  await expect(send).toBeDisabled();

  await mic.click();
  await page.evaluate(() => window.__speech!.emitStart());

  const stopMic = page.getByRole("button", { name: "Stop dictation" });
  await expect(stopMic).toHaveAttribute("aria-pressed", "true");
  const tray = page.locator("[data-dictation-tray]");
  await expect(tray).toBeVisible();
  await expect(tray).toContainText("Listening…");

  await page.evaluate(() => window.__speech!.emitResult([{ transcript: "Check the logs", isFinal: false }], 0));
  await expect(tray).toContainText("Check the logs");
  await expect(send).toBeEnabled();

  await page.evaluate(() => window.__speech!.emitResult([{ transcript: "Check the logs", isFinal: true }], 0));
  await expect(textarea).toHaveValue("Check the logs");

  await page.evaluate(() =>
    window.__speech!.emitResult(
      [
        { transcript: "Check the logs", isFinal: true },
        { transcript: "for errors", isFinal: false },
      ],
      1,
    ),
  );
  await expect(tray).toContainText("for errors");

  await send.click();
  await expect(tray).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dictate message" })).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(() => m.seen.find((c) => c.kind === "prompt"), { timeout: 10_000 })
    .toMatchObject({
      kind: "prompt",
      text: "Check the logs for errors",
    });
  await expect(textarea).toHaveValue("");

  await page.evaluate(() =>
    window.__speech!.emitResult(
      [
        { transcript: "Check the logs", isFinal: true },
        { transcript: "for errors", isFinal: true },
        { transcript: "late ghost words", isFinal: true },
      ],
      2,
    ),
  );
  await expect(textarea).toHaveValue("");
});

test("ControlStrip: Escape cancels dictation, clears the tray, and keeps committed text", async ({ page }) => {
  await installFakeSpeech(page);
  const name = `dict-esc-${tag()}`;
  const m = await fakeDaemon(key, advertising(name), { sinkToken: sink });
  daemons.push(m);
  const sess = await postSession(sink, { machine: name, cwd: "/Users/e2e/code", title: `Esc ${name}` });

  await page.goto(`${CONTROL_BASE}/s/${sess.harness}/${sess.id}`);
  const textarea = page.getByLabel("Message this session…");
  await expect(textarea).toBeEnabled();

  await page.getByRole("button", { name: "Dictate message" }).click();
  await page.evaluate(() => {
    window.__speech!.emitStart();
    window.__speech!.emitResult(
      [
        { transcript: "Keep this part", isFinal: true },
        { transcript: "drop this part", isFinal: false },
      ],
      0,
    );
  });

  await expect(textarea).toHaveValue("Keep this part");
  await expect(page.locator("[data-dictation-tray]")).toContainText("drop this part");

  await page.keyboard.press("Escape");
  await expect(page.locator("[data-dictation-tray]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dictate message" })).toHaveAttribute("aria-pressed", "false");
  await expect(textarea).toHaveValue("Keep this part");
});

test("ControlStrip: speech error shows an alert in the tray and can be dismissed", async ({ page }) => {
  await installFakeSpeech(page);
  const name = `dict-err-${tag()}`;
  const m = await fakeDaemon(key, advertising(name), { sinkToken: sink });
  daemons.push(m);
  const sess = await postSession(sink, { machine: name, cwd: "/Users/e2e/code", title: `Err ${name}` });

  await page.goto(`${CONTROL_BASE}/s/${sess.harness}/${sess.id}`);
  await expect(page.getByLabel("Message this session…")).toBeEnabled();

  await page.getByRole("button", { name: "Dictate message" }).click();
  await page.evaluate(() => window.__speech!.emitError("not-allowed"));

  const alert = page.locator("[data-dictation-tray=error] [role=alert]");
  await expect(alert).toHaveText("Microphone access is blocked. Allow it in your browser settings.");

  await page.getByRole("button", { name: "Dismiss voice input error" }).click();
  await expect(page.locator("[data-dictation-tray]")).toHaveCount(0);
});

test("ControlStrip: hides the Mic button when SpeechRecognition is absent", async ({ page }) => {
  await disableSpeech(page);
  const name = `dict-none-${tag()}`;
  const m = await fakeDaemon(key, advertising(name), { sinkToken: sink });
  daemons.push(m);
  const sess = await postSession(sink, { machine: name, cwd: "/Users/e2e/code", title: `None ${name}` });

  await page.goto(`${CONTROL_BASE}/s/${sess.harness}/${sess.id}`);
  await expect(page.getByLabel("Message this session…")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Dictate message" })).toHaveCount(0);
});

test("NewSessionSheet: dictation commits text, first Escape cancels dictation, second closes sheet", async ({
  page,
}) => {
  await installFakeSpeech(page);
  const name = `dict-ns-${tag()}`;
  const m = await fakeDaemon(key, advertising(name), { sinkToken: sink });
  daemons.push(m);

  await page.goto(`${CONTROL_BASE}/?new=1&machine=${name}`);
  const sheet = page.locator("[data-new-session]");
  await expect(sheet).toBeVisible();

  const textarea = sheet.locator("[data-ns-text]");
  await sheet.getByRole("button", { name: "Dictate message" }).click();
  await page.evaluate(() => {
    window.__speech!.emitStart();
    window.__speech!.emitResult(
      [
        { transcript: "Audit the build", isFinal: true },
        { transcript: "right now", isFinal: false },
      ],
      0,
    );
  });

  await expect(textarea).toHaveValue("Audit the build");
  await expect(sheet.locator("[data-dictation-tray]")).toContainText("right now");

  await page.keyboard.press("Escape");
  await expect(sheet.locator("[data-dictation-tray]")).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(textarea).toHaveValue("Audit the build");

  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
});

test("axe: session page has zero serious or critical violations while dictation is active", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installFakeSpeech(page);
  const name = `dict-a11y-${tag()}`;
  const m = await fakeDaemon(key, advertising(name), { sinkToken: sink });
  daemons.push(m);
  const sess = await postSession(sink, { machine: name, cwd: "/Users/e2e/code", title: `A11y ${name}` });

  await page.goto(`${CONTROL_BASE}/s/${sess.harness}/${sess.id}`);
  await expect(page.getByLabel("Message this session…")).toBeEnabled();

  await page.getByRole("button", { name: "Dictate message" }).click();
  await page.evaluate(() => {
    window.__speech!.emitStart();
    window.__speech!.emitResult([{ transcript: "Running accessibility check", isFinal: false }], 0);
  });
  await expect(page.locator("[data-dictation-tray=listening]")).toContainText("Running accessibility check");

  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const bad = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(
    bad.map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.slice(0, 3).map((n) => n.target.join(" ")) })),
    "serious/critical axe violations while listening",
  ).toEqual([]);
});

test("ControlStrip (native shell): uses Tauri plugin:speech when Web Speech API is absent", async ({ browser }) => {
  const keyResp = await fetch(`${CONTROL_BASE}/api/sessionpipe/v1/control/_test/device/key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(keyResp.ok).toBe(true);
  const { key: deviceKey } = (await keyResp.json()) as { key: PageKey };

  const name = `dict-native-${tag()}`;
  const m = await fakeDaemon(
    deviceKey,
    { ...advertising(name), key_types: ["passkey", "device"] },
    { sinkToken: sink },
  );
  daemons.push(m);
  const sess = await postSession(sink, { machine: name, cwd: "/Users/e2e/code", title: `Native ${name}` });

  const ctx = await browser.newContext();
  try {
    await ctx.addInitScript(
      ({ origin, kinds }) => {
        localStorage.setItem("sessionpipe-gui.setup.seen", "1");
        localStorage.setItem("sessionpipe-gui.settings", JSON.stringify({ mode: "advanced" }));
        localStorage.setItem("sessionpipe-gui.native.firstRun", "1");

        const w = window as unknown as Record<string, unknown>;
        delete w.SpeechRecognition;
        delete w.webkitSpeechRecognition;

        w.sessionpipeShell = {
          v: 1,
          platform: "macos",
          appVersion: "0.4.1",
          features: ["signer", "speech"],
          receiver: { id: "rxe2e000", name: "This Mac", origin, local: true },
          rxBase: null,
        };

        const cbs = new Map<number, (raw: unknown) => void>();
        const streams = new Map<number, EventSource>();
        const speechChannels = new Map<number, { channelId: number; index: number }>();
        const speechCalls: NativeSpeechCall[] = [];
        let nextCb = 1;
        let nextRun = 1;
        let latestRun: number | null = null;

        const door = (p: string, body: unknown = {}) =>
          fetch(`/api/sessionpipe/v1/control/_test/device/${p}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }).then(async (r) => {
            const j = await r.json();
            if (!r.ok) throw { code: "failed", message: j.error ?? j.reason ?? `HTTP ${r.status}` };
            return j;
          });

        w.__nativeSpeech = {
          emit(runId: number, event: Record<string, unknown>) {
            const entry = speechChannels.get(runId);
            if (!entry) return;
            const index = entry.index++;
            cbs.get(entry.channelId)?.({ index, message: event });
          },
          calls() {
            return speechCalls.map((c) => ({ ...c }));
          },
          latestRunId() {
            return latestRun;
          },
        };

        w.__TAURI_INTERNALS__ = {
          transformCallback(cb: (raw: unknown) => void) {
            const id = nextCb++;
            cbs.set(id, cb);
            return id;
          },
          unregisterCallback(id: number) {
            cbs.delete(id);
          },
          async invoke(cmd: string, args: Record<string, unknown> = {}) {
            switch (cmd) {
              case "plugin:speech|start": {
                const ch = args.onEvent as { id: number; toJSON?: () => string };
                const runId = nextRun++;
                latestRun = runId;
                speechChannels.set(runId, { channelId: ch.id, index: 0 });
                speechCalls.push({
                  cmd,
                  runId,
                  lang: typeof args.lang === "string" ? args.lang : undefined,
                  channelKey: typeof ch.toJSON === "function" ? ch.toJSON() : undefined,
                });
                return runId;
              }
              case "plugin:speech|stop":
                speechCalls.push({ cmd, runId: args.runId as number });
                return null;
              case "plugin:speech|abort":
                speechCalls.push({ cmd, runId: args.runId as number });
                return null;
              case "plugin:identity|status":
                return { available: true, key: (await door("key").catch(() => ({}))).key, grantExp: null };
              case "plugin:identity|key":
                return (await door("key")).key;
              case "plugin:identity|sign":
                return args.cmd ? door("sign", { cmd: args.cmd, mode: args.mode }) : {};
              case "plugin:identity|pair":
                return door("pair", { code: args.code });
              case "plugin:event|listen":
                return 1;
              case "rx_stream": {
                const ch = args.onFrame as { id: number };
                let i = 0;
                const send = (message: unknown) => cbs.get(ch.id)?.({ index: i++, message });
                const es = new EventSource(String(args.path));
                for (const k of kinds)
                  es.addEventListener(k, (e) => send({ event: k, data: (e as MessageEvent).data }));
                es.onopen = () => send({ event: "open" });
                es.onerror = () => {
                  es.close();
                  send({ event: "error", retryInMs: 1000 });
                };
                const id = nextCb++;
                streams.set(id, es);
                return id;
              }
              case "rx_stream_close":
                streams.get(args.streamId as number)?.close();
                return null;
              default:
                return null;
            }
          },
        };
      },
      { origin: CONTROL_BASE, kinds: STREAM_KINDS },
    );

    const nativePage = await ctx.newPage();
    await nativePage.goto(`${CONTROL_BASE}/s/${sess.harness}/${sess.id}`);

    const textarea = nativePage.getByLabel("Message this session…");
    await expect(textarea).toBeEnabled();

    const mic = nativePage.getByRole("button", { name: "Dictate message" });
    const send = nativePage.getByRole("button", { name: "Send" });
    await expect(mic).toBeVisible();
    await expect(send).toBeDisabled();

    await mic.click();
    await expect.poll(() => nativePage.evaluate(() => window.__nativeSpeech!.latestRunId())).toBe(1);
    const startCalls = await nativePage.evaluate(() => window.__nativeSpeech!.calls());
    expect(startCalls[0]).toMatchObject({ cmd: "plugin:speech|start", runId: 1 });
    expect(startCalls[0]?.channelKey).toMatch(/^__CHANNEL__:\d+$/);

    await nativePage.evaluate(() => {
      window.__nativeSpeech!.emit(1, { kind: "start" });
      window.__nativeSpeech!.emit(1, { kind: "result", text: "Check", isFinal: false });
      window.__nativeSpeech!.emit(1, { kind: "result", text: "Check the logs", isFinal: false });
    });

    const tray = nativePage.locator("[data-dictation-tray]");
    await expect(tray).toContainText("Check the logs");
    await expect(send).toBeEnabled();

    await nativePage.evaluate(() => {
      window.__nativeSpeech!.emit(1, { kind: "result", text: "Check the logs", isFinal: true });
    });
    await expect(textarea).toHaveValue("Check the logs");

    await nativePage.getByRole("button", { name: "Stop dictation" }).click();
    await expect
      .poll(() => nativePage.evaluate(() => window.__nativeSpeech!.calls()))
      .toContainEqual({ cmd: "plugin:speech|stop", runId: 1 });
    await nativePage.evaluate(() => window.__nativeSpeech!.emit(1, { kind: "end" }));
    await expect(tray).toHaveCount(0);
    await expect(nativePage.getByRole("button", { name: "Dictate message" })).toHaveAttribute("aria-pressed", "false");

    await nativePage.getByRole("button", { name: "Dictate message" }).click();
    await expect.poll(() => nativePage.evaluate(() => window.__nativeSpeech!.latestRunId())).toBe(2);
    await nativePage.evaluate(() => {
      window.__nativeSpeech!.emit(2, { kind: "start" });
      window.__nativeSpeech!.emit(2, { kind: "result", text: "for errors", isFinal: false });
    });
    await expect(tray).toContainText("for errors");

    await send.click();
    await expect
      .poll(() => nativePage.evaluate(() => window.__nativeSpeech!.calls()))
      .toContainEqual({ cmd: "plugin:speech|abort", runId: 2 });
    await expect(tray).toHaveCount(0);
    await expect
      .poll(() => m.seen.find((c) => c.kind === "prompt"), { timeout: 10_000 })
      .toMatchObject({ kind: "prompt", text: "Check the logs for errors" });
    await expect(textarea).toHaveValue("");

    await nativePage.getByRole("button", { name: "Dictate message" }).click();
    await expect.poll(() => nativePage.evaluate(() => window.__nativeSpeech!.latestRunId())).toBe(3);
    await nativePage.evaluate(() => {
      window.__nativeSpeech!.emit(3, { kind: "start" });
      window.__nativeSpeech!.emit(3, { kind: "result", text: "Keep this", isFinal: true });
      window.__nativeSpeech!.emit(3, { kind: "result", text: "drop this", isFinal: false });
    });
    await expect(textarea).toHaveValue("Keep this");
    await expect(tray).toContainText("drop this");

    await nativePage.keyboard.press("Escape");
    await expect
      .poll(() => nativePage.evaluate(() => window.__nativeSpeech!.calls()))
      .toContainEqual({ cmd: "plugin:speech|abort", runId: 3 });
    await expect(tray).toHaveCount(0);
    await expect(textarea).toHaveValue("Keep this");
  } finally {
    await ctx.close();
  }
});
