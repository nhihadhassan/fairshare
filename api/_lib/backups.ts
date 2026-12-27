import { get, list, put } from "@vercel/blob";
import type { BackupSummary, WorkspaceEnvelopeV3 } from "../../src/types.js";
import { FIRST_SPACE, spaceFolder } from "../../src/space.js";
import { spendSpaceWrites, spendWrites } from "./freshness.js";
import { HttpError } from "./http.js";

const HOUR_MS = 60 * 60 * 1000;
const BACKUP_TIMEOUT_MS = 4_000;

/** Fourteen days of hours. Each file is replaced when a change is made in that hour of the next round,
 * so old copies never have to be listed or cleaned up, which would use the storage allowance. */
export const BACKUP_SLOTS = 14 * 24;

/** Later spaces share one storage allowance, so theirs are daily. */
const roundFor = (spaceId: string = FIRST_SPACE) => spaceId === FIRST_SPACE
  ? { every: HOUR_MS, slots: BACKUP_SLOTS, prefix: `${spaceFolder()}backups/hour-` }
  : { every: 24 * HOUR_MS, slots: 14, prefix: `${spaceFolder(spaceId)}backups/day-` };
const pathFor = (prefix: string, slot: number) => `${prefix}${String(slot).padStart(3, "0")}.json`;

/** Keeps the ledger as it was before the first save of each hour or day. Never blocks the save itself. */
export async function keepBackup(previous: WorkspaceEnvelopeV3, token: string, spaceId?: string, now = Date.now()): Promise<void> {
  const { every, slots, prefix } = roundFor(spaceId);
  const current = Math.floor(now / every);
  if (Math.floor(Date.parse(previous.updatedAt) / every) === current) return;
  if (!await spendSpaceWrites(spaceId) || !await spendWrites("backup")) return;
  // The ledger is already saved, so the phone must not wait through the storage library's minutes of retries.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("The backup took too long."));
      controller.abort();
    }, BACKUP_TIMEOUT_MS);
  });
  try {
    await Promise.race([tooSlow, put(pathFor(prefix, current % slots), JSON.stringify(previous), {
      access: "private",
      token,
      allowOverwrite: true,
      contentType: "application/json",
      cacheControlMaxAge: 60,
      abortSignal: controller.signal,
    })]);
  } catch (error) {
    console.error("The backup could not be saved.", error);
  } finally {
    clearTimeout(timer);
  }
}

export async function listBackups(token: string, spaceId?: string): Promise<BackupSummary[]> {
  const { prefix } = roundFor(spaceId);
  const { blobs } = await list({ prefix, token });
  return blobs
    .map((blob) => ({ slot: Number(blob.pathname.slice(prefix.length, -".json".length)), savedAt: blob.uploadedAt.toISOString(), sizeBytes: blob.size }))
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export async function readBackup(slot: number, token: string, spaceId?: string): Promise<WorkspaceEnvelopeV3> {
  const { slots, prefix } = roundFor(spaceId);
  if (!Number.isInteger(slot) || slot < 0 || slot >= slots) throw new HttpError(400, "Choose a backup from the list.", "invalid");
  const result = await get(pathFor(prefix, slot), { access: "private", token, useCache: false });
  if (!result || result.statusCode !== 200) throw new HttpError(404, "That backup is no longer stored.", "gone");
  return await new Response(result.stream).json() as WorkspaceEnvelopeV3;
}
