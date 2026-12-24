// SPDX-License-Identifier: Apache-2.0
// Owned by: web. The sidebar and Board share one fold set per device so opening
// a group in either view opens it in both. Alongside session keys, Organized
// uses `f:<id>` and `p:<key>` for folders and projects, and Time uses `t:<id>`.
// For buckets that start folded, storage records only the `open:t:<id>` exception.
import { useCallback, useMemo, useSyncExternalStore } from "react";

export const FOLDED_KEY = "sessionpipe-gui.sidebar.folded";
/** Non-group fold entries remembered at most (the oldest go first); group folds stay outside this cap. */
const FOLDED_MAX = 500;

const defaultClosed = ["t:month", "t:older"];
const isGroupFold = (key: string): boolean =>
  key.startsWith("p:") || key.startsWith("f:") || key.startsWith("t:") || key.startsWith("open:t:");

function bound(next: ReadonlySet<string>): ReadonlySet<string> {
  const groups: string[] = [];
  const rest: string[] = [];
  for (const k of next) {
    if (isGroupFold(k)) groups.push(k);
    else rest.push(k);
  }
  return rest.length <= FOLDED_MAX ? next : new Set([...groups, ...rest.slice(-FOLDED_MAX)]);
}

function readFolded(): ReadonlySet<string> {
  try {
    const v = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
    const keys = new Set<string>(Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
    for (const key of defaultClosed) {
      if (!keys.delete(`open:${key}`)) keys.add(key);
    }
    return bound(keys);
  } catch {
    return new Set(defaultClosed);
  }
}

let current: ReadonlySet<string> = readFolded();
const listeners = new Set<() => void>();

function persist(next: ReadonlySet<string>): void {
  try {
    const keys = new Set(next);
    for (const key of defaultClosed) {
      if (!keys.delete(key)) keys.add(`open:${key}`);
    }
    localStorage.setItem(FOLDED_KEY, JSON.stringify([...keys]));
  } catch {
    // a private window: folded for this visit
  }
}

function commit(next: ReadonlySet<string>): void {
  const bounded = bound(next);
  current = bounded;
  persist(bounded);
  for (const l of listeners) l();
}

export function setFoldedKey(key: string, fold: boolean): void {
  if (current.has(key) === fold) return;
  const next = new Set(current);
  if (fold) next.add(key);
  else next.delete(key);
  commit(next);
}

export function setFoldedKeys(keys: readonly string[], fold: boolean): void {
  if (keys.length === 0) return;
  let changed = false;
  const next = new Set(current);
  for (const k of keys) {
    if (next.has(k) === fold) continue;
    changed = true;
    if (fold) next.add(k);
    else next.delete(k);
  }
  if (changed) commit(next);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

const snapshot = (): ReadonlySet<string> => current;

/** Current folded keys on this device, plus stable toggle helpers. */
export function useFolded(): [
  ReadonlySet<string>,
  (key: string, fold: boolean) => void,
  (keys: readonly string[], fold: boolean) => void,
] {
  const folded = useSyncExternalStore(subscribe, snapshot, snapshot);
  const toggle = useCallback((key: string, fold: boolean) => setFoldedKey(key, fold), []);
  const toggleMany = useCallback((keys: readonly string[], fold: boolean) => setFoldedKeys(keys, fold), []);
  return [folded, toggle, toggleMany];
}

/** Families start closed. Store only exceptions, so arriving children don't open a parent. */
export function useTreeFolds(parents: readonly string[]) {
  const [stored] = useFolded();
  const folded = useMemo(() => {
    const keys = new Set(stored);
    for (const k of parents) if (!stored.has("open:" + k)) keys.add(k);
    return keys;
  }, [parents, stored]);
  const many = useCallback((keys: readonly string[], fold: boolean) => {
    const next = new Set(current);
    for (const k of keys) {
      if (isGroupFold(k)) {
        if (fold) next.add(k);
        else next.delete(k);
      } else {
        next.delete(k);
        if (fold) next.delete("open:" + k);
        else next.add("open:" + k);
      }
    }
    if (next.size !== current.size || [...next].some((k) => !current.has(k))) commit(next);
  }, []);
  const one = useCallback((key: string, fold: boolean) => many([key], fold), [many]);
  return [folded, one, many] as const;
}
