// SPDX-License-Identifier: Apache-2.0
// Owned by: web. Client for `/api/ui/skills/*` plus signed remote `skill` control pushes.
import {
  type ControlActivity,
  type LocalSkillDetail,
  type LocalSkillsSnapshot,
  ROUTES,
  type SkillHarnessId,
  type StartFile,
} from "@shared/api";
import { rpId } from "../control/api";
import { sendCommand } from "../control/command";
import { accountMode, apiFetch } from "./net";

export interface PackedSkillResult {
  file: StartFile;
  hash: string;
  hasScripts: boolean;
  fileCount: number;
}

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

export async function fetchLocalSkills(): Promise<LocalSkillsSnapshot | null> {
  if (accountMode()) return null;
  const res = await apiFetch(ROUTES.ui.skills, { headers: { accept: "application/json" } });
  if (res.status === 403 || res.status === 404) return null;
  return readJson<LocalSkillsSnapshot>(res);
}

export async function fetchLocalSkillDetail(slug: string): Promise<LocalSkillDetail> {
  const res = await apiFetch(`${ROUTES.ui.skills}/${encodeURIComponent(slug)}`, {
    headers: { accept: "application/json" },
  });
  return readJson<LocalSkillDetail>(res);
}

export const linkLocalSkill = (slug: string, harnesses: SkillHarnessId[], force = false) =>
  post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/link`, { slug, harnesses, force });

export const unlinkLocalSkill = (slug: string, harnesses: SkillHarnessId[]) =>
  post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/unlink`, { slug, harnesses });

export const adoptLocalSkill = (
  slug: string,
  opts?: { fromHarness?: SkillHarnessId; harnesses?: SkillHarnessId[]; collectionId?: string; force?: boolean },
) => post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/adopt`, { slug, ...opts });

export const addLocalSkill = (body: {
  source: string;
  slug?: string;
  ref?: string;
  subpath?: string;
  collectionId?: string;
  collectionName?: string;
  harnesses?: SkillHarnessId[];
  linkOnly?: boolean;
  overwrite?: boolean;
}) => post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/add`, body);

export const removeLocalSkill = (slug: string, removeCanonical = false, force = false) =>
  post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/remove`, { slug, removeCanonical, force });

export const packLocalSkill = (slug: string) => post<PackedSkillResult>(`${ROUTES.ui.skills}/pack`, { slug });

export const upsertCollection = (body: {
  id: string;
  name: string;
  description?: string;
  color?: string;
  skills: string[];
  defaultHarnesses?: SkillHarnessId[];
}) => post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/collections`, body);

export async function deleteCollection(id: string): Promise<LocalSkillsSnapshot> {
  const res = await apiFetch(`${ROUTES.ui.skills}/collections/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  return readJson<LocalSkillsSnapshot>(res);
}

export const syncCollection = (id: string, overwrite = false) =>
  post<LocalSkillsSnapshot>(`${ROUTES.ui.skills}/collections/${encodeURIComponent(id)}/sync`, { overwrite });

/** Pack a local skill and push it to a paired remote machine over the signed control channel.
 *  Skills containing `scripts/` always require an explicit passkey/device-key `confirm`. */
export async function pushSkillToMachine(
  machineId: string,
  slug: string,
  opts?: { harnesses?: SkillHarnessId[]; overwrite?: boolean; onTap?: () => void },
): Promise<ControlActivity> {
  const packed = await packLocalSkill(slug);
  const rp = await rpId().catch(() => "localhost");
  return sendCommand(
    rp,
    machineId,
    {
      kind: "skill",
      action: "install",
      slug,
      files: [packed.file],
      hash: packed.hash,
      ...(opts?.harnesses?.length ? { harnesses: opts.harnesses } : {}),
      ...(opts?.overwrite ? { overwrite: true } : {}),
    },
    { confirm: packed.hasScripts, onTap: opts?.onTap },
  );
}
