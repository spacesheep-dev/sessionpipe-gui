// SPDX-License-Identifier: Apache-2.0
// Owned by: web. Client for `/api/ui/triggers/*` (read, dry-run test, local narrow actions,
// and local receiver notice sender).
import {
  type LocalTriggersSnapshot,
  type OfferNoticeInput,
  type OfferNoticeResult,
  ROUTES,
  type TriggerTestInput,
  type TriggerTestResult,
} from "@shared/api";
import { accountMode, apiFetch } from "./net";

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => null)) as { error?: string; reason?: string } | T | null;
  if (!res.ok) {
    const msg =
      (data && typeof data === "object" && "error" in data && typeof data.error === "string" && data.error) ||
      (data && typeof data === "object" && "reason" in data && typeof data.reason === "string" && data.reason) ||
      `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

const post = <T>(url: string, body: unknown): Promise<T> =>
  apiFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  }).then(readJson<T>);

export async function fetchLocalTriggers(): Promise<LocalTriggersSnapshot | null> {
  if (accountMode()) return null;
  const res = await apiFetch(ROUTES.ui.triggers, { headers: { accept: "application/json" } });
  if (res.status === 403 || res.status === 404) return null;
  return readJson<LocalTriggersSnapshot>(res);
}

export const turnLocalTriggersOff = () => post<LocalTriggersSnapshot>(`${ROUTES.ui.triggers}/off`, {});

export const pauseLocalTrigger = (name: string) => post<LocalTriggersSnapshot>(`${ROUTES.ui.triggers}/pause`, { name });

export const removeLocalTrigger = (name: string) =>
  post<LocalTriggersSnapshot>(`${ROUTES.ui.triggers}/remove`, { name });

export const testLocalTrigger = (input: TriggerTestInput) =>
  post<TriggerTestResult>(`${ROUTES.ui.triggers}/test`, input);

export const sendLocalNotice = (input: OfferNoticeInput) =>
  post<OfferNoticeResult>(`${ROUTES.ui.triggers}/notice`, input);
