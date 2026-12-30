// SPDX-License-Identifier: Apache-2.0
import { type IconForgeRequest, ROUTES, type SessionSummary } from "@shared/api";
import {
  builtinIcon,
  classifySessionSubject,
  type ForgedIconRecipe,
  isSubjectIconId,
  parseForgedIconRecipe,
  type SessionIcon,
  type SessionIconOverride,
  subjectFingerprint,
  subjectPrompt,
} from "@shared/sessionIcons";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { accountMode, apiFetch, receiverOrigin } from "./net";
import type { Lens } from "./settings";

const KEY = "sessionpipe-gui.session-icons.v1";
const MAX = 600;
const CONCURRENCY = 3;
const harness: SessionIcon = { kind: "harness" };

type Frozen = { tier: 2; icon: Exclude<SessionIcon, { kind: "harness" }> };

function parseFrozen(raw: unknown): Frozen | null {
  if (!raw || typeof raw !== "object" || !("tier" in raw) || !("icon" in raw)) return null;
  const { tier, icon } = raw;
  if (tier !== 2 || !icon || typeof icon !== "object" || !("kind" in icon)) return null;
  if (icon.kind === "builtin" && "id" in icon && isSubjectIconId(icon.id)) return { tier, icon: builtinIcon(icon.id) };
  if (icon.kind !== "forged" || !("recipe" in icon)) return null;
  const recipe = parseForgedIconRecipe(icon.recipe);
  return recipe && { tier, icon: { kind: "forged", recipe } };
}

function load() {
  const entries = new Map<string, Frozen>();
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw).slice(-MAX)) {
        const entry = parseFrozen(value);
        if (entry) entries.set(key, entry);
      }
    }
  } catch {
    // A private window or a corrupt cache starts empty.
  }
  return entries;
}

const frozen = load();
const dirty = new Map<string, Frozen>();
let saving = false;
function save(key: string, entry: Frozen) {
  dirty.set(key, entry);
  if (saving) return;
  saving = true;
  // A board can mount hundreds of rows together. Merge only newly frozen entries into
  // storage so entries wiped on account disconnect are never written back.
  queueMicrotask(() => {
    saving = false;
    const batch = new Map(dirty);
    dirty.clear();
    const persisted = load();
    for (const [k, v] of batch) remember(persisted, k, v);
    try {
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(persisted)));
    } catch {
      // The choices still hold for this page.
    }
  });
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.set(key, value);
  const oldest = map.keys().next();
  if (map.size > MAX && !oldest.done) map.delete(oldest.value);
}

// Keep a mounted row stable even if a board larger than MAX evicts it from storage.
const mounted = new Map<string, { entry?: Frozen; listeners: Set<() => void> }>();
const read = (key: string) => mounted.get(key)?.entry ?? frozen.get(key);

function subscribe(key: string, listener: () => void) {
  const row = mounted.get(key) ?? { entry: frozen.get(key), listeners: new Set<() => void>() };
  mounted.set(key, row);
  row.listeners.add(listener);
  return () => {
    row.listeners.delete(listener);
    if (!row.listeners.size) mounted.delete(key);
  };
}

function freeze(key: string, entry: Frozen): undefined {
  if (read(key)) return;
  remember(frozen, key, entry);
  save(key, entry);
  const row = mounted.get(key);
  if (row) {
    row.entry = entry;
    for (const notify of row.listeners) notify();
  }
}

async function forge(request: IconForgeRequest): Promise<ForgedIconRecipe | null> {
  try {
    const response = await apiFetch(ROUTES.ui.iconForge, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) return null;
    const raw: unknown = await response.json();
    return raw && typeof raw === "object" && "status" in raw && raw.status === "ok" && "recipe" in raw
      ? parseForgedIconRecipe(raw.recipe)
      : null;
  } catch {
    return null;
  }
}

type Receive = (recipe: ForgedIconRecipe) => void;
interface Job {
  request: IconForgeRequest;
  consumers: Set<Receive>;
}
const waiting = new Map<string, Job>();
const running = new Map<string, Job>();
const attempted = new Map<string, ForgedIconRecipe | null>();

function drain() {
  while (running.size < CONCURRENCY) {
    const job = waiting.values().next().value;
    if (!job) return;
    const { fingerprint } = job.request;
    waiting.delete(fingerprint);
    running.set(fingerprint, job);
    void forge(job.request).then((recipe) => {
      running.delete(fingerprint);
      remember(attempted, fingerprint, recipe);
      if (recipe) for (const receive of job.consumers) receive(recipe);
      drain();
    });
  }
}

function enqueue(request: IconForgeRequest, receive: Receive) {
  const { fingerprint } = request;
  const result = attempted.get(fingerprint);
  if (result !== undefined) {
    if (result) receive(result);
    return;
  }
  let job = running.get(fingerprint) ?? waiting.get(fingerprint);
  if (!job) {
    job = { request, consumers: new Set() };
    waiting.set(fingerprint, job);
  }
  job.consumers.add(receive);
  drain();
  return () => {
    job.consumers.delete(receive);
    if (!job.consumers.size) waiting.delete(fingerprint);
  };
}

interface Options {
  enabled: boolean;
  lens: Lens;
  override?: SessionIconOverride;
}
interface Resolution {
  icon: SessionIcon;
  commit?: () => undefined | (() => void);
}

const scoped = (s: SessionSummary) => `${receiverOrigin()}|${s.key}`;

/** Rendering only reads. Freeze a match or join a forge request after React commits the row. */
export function resolveSessionIcon(
  s: SessionSummary,
  { enabled, lens, override }: Options,
  saved = read(scoped(s)),
): Resolution {
  if (!enabled || override?.kind === "harness") return { icon: harness };
  if (override) return { icon: builtinIcon(override.id) };
  const tier = Math.min(lens ?? 3, s.maxTier);
  if (!tier) return { icon: harness };
  if (saved && saved.tier <= tier) return { icon: saved.icon };

  const match = classifySessionSubject(s, lens);
  if (match?.tier === 2) {
    const icon = builtinIcon(match.id);
    return { icon, commit: () => freeze(scoped(s), { tier: 2, icon }) };
  }
  // Repo and tool hints can arrive before the first title or prompt.
  const icon = match ? builtinIcon(match.id) : harness;
  if (tier < 2 || accountMode()) return { icon };
  const fingerprint = subjectFingerprint(s, lens);
  if (!fingerprint || attempted.get(fingerprint) === null) return { icon };
  const prompt = subjectPrompt(s, lens);
  if (!prompt) return { icon };
  return {
    icon,
    commit: () =>
      enqueue({ fingerprint, prompt }, (recipe) => freeze(scoped(s), { tier: 2, icon: { kind: "forged", recipe } })),
  };
}

export function useSessionIcon(s: SessionSummary, { enabled, lens, override }: Options): SessionIcon {
  const key = scoped(s);
  const watch = useCallback((notify: () => void) => subscribe(key, notify), [key]);
  const snapshot = () => read(key);
  const saved = useSyncExternalStore(watch, snapshot, snapshot);
  const { icon, commit } = useMemo(
    () => resolveSessionIcon(s, { enabled, lens, override }, saved),
    [s, enabled, lens, override, saved],
  );
  useEffect(() => commit?.(), [commit]);
  return icon;
}
