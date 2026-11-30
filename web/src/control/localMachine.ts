// SPDX-License-Identifier: Apache-2.0
// Same-device `sessionpipe` CLI settings (GET/POST ROUTES.ui.localMachine).
// Shared reactive state so MachinesPage and NewSessionSheet stay in sync without duplicate
// fetches. Silent no-op in pure account mode (phone) or when the receiver answers 403
// (non-loopback visitor) / 404 (older server).
import { type LocalMachinePatch, type LocalMachineSettings, ROUTES } from "@shared/api";
import { useEffect, useState } from "react";
import { accountMode, apiFetch } from "../lib/net";

interface LocalMachineState {
  settings: LocalMachineSettings | null;
  busy: boolean;
  error: string | null;
}

let state: LocalMachineState = { settings: null, busy: false, error: null };
let fetched = false;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const fn of listeners) fn();
};

const setState = (patch: Partial<LocalMachineState>) => {
  state = { ...state, ...patch };
  emit();
};

export function isThisLocalMachine(
  settings: LocalMachineSettings | null | undefined,
  machine: string | undefined,
): boolean {
  if (!settings?.installed || !settings.machine || !machine) return false;
  return settings.machine.trim().toLowerCase() === machine.trim().toLowerCase();
}

export async function refreshLocalMachine(): Promise<void> {
  if (accountMode()) return;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await apiFetch(ROUTES.ui.localMachine, { headers: { accept: "application/json" } });
      if (!res.ok) {
        if (res.status === 403 || res.status === 404) setState({ settings: null });
        return;
      }
      const next = (await res.json()) as LocalMachineSettings;
      setState({ settings: next, error: null });
    } catch {
      /* offline or unsupported */
    } finally {
      fetched = true;
      inflight = null;
    }
  })();
  return inflight;
}

export async function applyLocalMachinePatch(patch: LocalMachinePatch): Promise<boolean> {
  if (accountMode()) return false;
  setState({ busy: true, error: null });
  try {
    const res = await apiFetch(ROUTES.ui.localMachine, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(patch),
    });
    const body = (await res.json().catch(() => ({}))) as LocalMachineSettings & { error?: string; reason?: string };
    if (!res.ok) {
      setState({ busy: false, error: body.error ?? body.reason ?? "Could not update sessionpipe setting." });
      return false;
    }
    setState({ settings: body, busy: false, error: null });
    return true;
  } catch (e) {
    setState({ busy: false, error: (e as Error).message || "Could not reach the local receiver." });
    return false;
  }
}

export interface LocalMachineHook extends LocalMachineState {
  apply: (patch: LocalMachinePatch) => Promise<boolean>;
  refresh: () => Promise<void>;
}

export function useLocalMachine(enabled = true): LocalMachineHook {
  const [, bump] = useState(0);
  useEffect(() => {
    const on = () => bump((n) => n + 1);
    listeners.add(on);
    if (enabled && !accountMode() && !fetched) void refreshLocalMachine();
    return () => {
      listeners.delete(on);
    };
  }, [enabled]);
  return {
    ...state,
    apply: applyLocalMachinePatch,
    refresh: refreshLocalMachine,
  };
}
