// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTES } from "../../shared/api.js";
import type { ForgedIconRecipe } from "../../shared/sessionIcons.js";
import { tempDir } from "../../test/events.js";
import { createApp } from "../app.js";
import { IconForgeStore } from "./iconForge.js";

const input = { fingerprint: "v1-bc1234", prompt: "Sort all the invoices", repo: "acme", tools: ["Read"] };
const recipe: ForgedIconRecipe = {
  id: "coin",
  label: "Coin",
  tone: "ochre",
  shapes: [{ kind: "circle", cx: 8, cy: 8, r: 6, fill: true }],
};
const text = JSON.stringify(recipe);
const anthropic = (value = text) => Response.json({ content: [{ type: "text", text: value }] });
const env = { ANTHROPIC_API_KEY: "test-key" };
const unavailable = { status: "unavailable" };
const fresh = { status: "ok", cached: false, recipe };
const hit = { ...fresh, cached: true };

describe("icon forge", () => {
  let tmp: ReturnType<typeof tempDir>;
  let file: string;
  beforeEach(() => {
    tmp = tempDir();
    file = path.join(tmp.dir, "icon-forge-cache.json");
  });
  afterEach(() => {
    vi.useRealTimers();
    tmp.cleanup();
  });

  it("coalesces simultaneous misses, persists only the recipe and fingerprint, and works offline on restart", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => anthropic());
    const store = new IconForgeStore(tmp.dir, { env, fetchImpl });
    expect(await Promise.all([store.forge(input), store.forge(input)])).toEqual([fresh, fresh]);
    expect(await store.forge(input)).toEqual(hit);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init?.headers).toMatchObject({ "x-api-key": "test-key", "anthropic-version": "2023-06-01" });
    expect(init?.body).toContain("claude-haiku-4-5-20251001");
    expect(init?.body).toContain(input.prompt);
    expect(init?.body).not.toContain(input.fingerprint);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = readFileSync(file, "utf8");
    expect(saved).toContain(input.fingerprint);
    for (const secret of [input.prompt, input.repo, ...input.tools, env.ANTHROPIC_API_KEY])
      expect(saved).not.toContain(secret);
    const offline = new IconForgeStore(tmp.dir, { env: {}, fetchImpl });
    expect(await offline.forge(input)).toEqual(hit);
    expect(await offline.forge({ ...input, fingerprint: "v1-different" })).toEqual(unavailable);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the newest 500 validated recipes", async () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({ fingerprint: `subject-${i}`, recipe }));
    writeFileSync(file, JSON.stringify({ v: 1, entries }));
    const store = new IconForgeStore(tmp.dir, { env, fetchImpl: async () => anthropic() });
    expect(await store.forge(input)).toEqual(fresh);
    const offline = new IconForgeStore(tmp.dir, { env: {} });
    expect(await offline.forge({ ...input, fingerprint: "subject-0" })).toEqual(unavailable);
    expect(await offline.forge({ ...input, fingerprint: "subject-1" })).toEqual(hit);
    expect(await offline.forge(input)).toEqual(hit);
  });

  it("ignores corrupt, oversized and unsafe cache data", async () => {
    const invalid = { fingerprint: input.fingerprint, recipe: { ...recipe, shapes: ["<script>"] } };
    for (const contents of ["{", " ".repeat(5 * 1024 * 1024), JSON.stringify({ v: 1, entries: [invalid] })]) {
      writeFileSync(file, contents);
      expect(await new IconForgeStore(tmp.dir, { env: {} }).forge(input)).toEqual(unavailable);
      expect(existsSync(file)).toBe(false);
    }
  });

  it("uses OpenAI chat completions and Gemini generateContent with their own credentials", async () => {
    const openai = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: text } }] }));
    const store = new IconForgeStore(tmp.dir, { env: { OPENAI_API_KEY: "openai-test" }, fetchImpl: openai });
    expect(await store.forge(input)).toEqual(fresh);
    expect(openai).toHaveBeenCalledWith(
      "https://api.openai.com/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer openai-test" }),
        body: expect.stringContaining("gpt-4o-mini"),
        redirect: "error",
      }),
    );
    const gemini = vi.fn<typeof fetch>(async () => Response.json({ candidates: [{ content: { parts: [{ text }] } }] }));
    const google = new IconForgeStore(tmp.dir, { env: { GEMINI_API_KEY: "gemini-test" }, fetchImpl: gemini });
    expect(await google.forge({ ...input, fingerprint: "v1-gemini" })).toEqual(fresh);
    expect(gemini).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent",
      expect.objectContaining({
        headers: expect.objectContaining({ "x-goog-api-key": "gemini-test" }),
        redirect: "error",
      }),
    );
  });

  it("honors dedicated credentials and model overrides without moving keys between providers", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: text } }] }));
    const model = { SESSIONPIPE_ICON_FORGE_MODEL: "gpt-test" };
    const dedicated = new IconForgeStore(tmp.dir, {
      env: { ...env, ...model, SESSIONPIPE_ICON_FORGE_API_KEY: "dedicated" },
      fetchImpl,
    });
    expect(await dedicated.forge(input)).toEqual(fresh);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.openai.com/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer dedicated" }),
        body: expect.stringContaining("gpt-test"),
      }),
    );
    for (const credentials of [env, { SESSIONPIPE_ICON_FORGE_API_KEY: "sk-ant-test" }]) {
      const conflict = new IconForgeStore(tmp.dir, { env: { ...credentials, ...model }, fetchImpl });
      expect(await conflict.forge({ ...input, fingerprint: "v1-conflict" })).toEqual(unavailable);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never caches malformed, untrusted or unsuccessful responses", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(anthropic("not JSON"))
      .mockResolvedValueOnce(anthropic(JSON.stringify({ ...recipe, shapes: ["<svg>"] })))
      .mockResolvedValueOnce(Response.json({ content: null }))
      .mockResolvedValueOnce(new Response("too many requests", { status: 429 }))
      .mockRejectedValueOnce(new Error("offline"));
    const store = new IconForgeStore(tmp.dir, { env, fetchImpl });
    for (let i = 0; i < 5; i++) expect(await store.forge(input)).toEqual(unavailable);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(existsSync(file)).toBe(false);
  });

  it("aborts a stalled request after 3.5 seconds", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const pending = new IconForgeStore(tmp.dir, { env, fetchImpl }).forge(input);
    await vi.advanceTimersByTimeAsync(3499);
    const signal = fetchImpl.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await pending).toEqual(unavailable);
  });

  it("returns HTTP 200 without contacting a provider when no key is set", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const app = await createApp({
      port: 0,
      stateDir: tmp.dir,
      outbox: false,
      quiet: true,
      iconForge: { env: {}, fetchImpl },
    });
    try {
      const response = await fetch(app.url + ROUTES.ui.iconForge, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fingerprint: input.fingerprint, prompt: input.prompt }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(unavailable);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(existsSync(file)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("guards the POST, enforces JSON and the byte limit, and validates the request before any call", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => anthropic());
    const app = await createApp({
      port: 0,
      stateDir: tmp.dir,
      outbox: false,
      quiet: true,
      publicUrl: "https://board.example",
      iconForge: { env, fetchImpl },
    });
    try {
      const post = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(app.url + ROUTES.ui.iconForge, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: typeof body === "string" ? body : JSON.stringify(body),
        });
      expect((await post(input, { "x-forwarded-for": "203.0.113.9" })).status).toBe(401);
      for (const type of ["text/plain", "application/json-patch+json"])
        expect((await post(input, { "content-type": type })).status).toBe(415);
      expect((await post("é".repeat(2049))).status).toBe(413);
      for (const bad of [
        "{",
        null,
        {},
        { ...input, prompt: " " },
        { ...input, prompt: "a".repeat(321) },
        { ...input, fingerprint: "../bad-key" },
        { ...input, tools: ["one", 2] },
        { ...input, tools: Array(9).fill("Read") },
        { ...input, repo: "x".repeat(201) },
        { ...input, extra: 1 },
      ]) {
        expect((await post(bad)).status).toBe(400);
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      const response = await post(input, { "content-type": "application/json; charset=utf-8" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(fresh);
      expect(await (await post(input)).json()).toEqual(hit);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
