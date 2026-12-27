import { del, list } from "@vercel/blob";
import { FIRST_SPACE, isSpaceId, spaceFolder } from "../../src/space.js";
import type { WorkspaceEnvelopeV3 } from "../../src/types.js";
import { emptyReconciliation } from "./authorization.js";
import { accountEmails, deleteSignIn } from "./auth.js";
import { announceRevision, spendWrites } from "./freshness.js";
import { HttpError } from "./http.js";
import { appLimits, deleteLedger, markCleared, saveLedger, spacesOf, unclearedSpaces, usesDatabase } from "./ledgerDatabase.js";
import { connectRedis } from "./redis.js";
import { removeAllDevices } from "./push.js";
import { blobToken, leaveSpace } from "./workspace.js";

export async function usesOtherSpaces(accountId: string, spaceId: string): Promise<boolean> {
  return usesDatabase() && (await spacesOf(accountId)).some((space) => space.id !== spaceId);
}

export const cleanName = (value: unknown, what: string) => {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 60) throw new HttpError(400, `${what} must be between 1 and 60 characters.`, "invalid");
  return name;
};

/** Whether this account may start a space now. People on the early list may before everyone else. */
export async function mayStart(accountId: string): Promise<{ open: boolean; early: boolean }> {
  if (!usesDatabase()) return { open: false, early: false };
  const { open, earlyEmails } = await appLimits();
  return { open, early: !open && earlyEmails.length > 0 && (await accountEmails(accountId)).some((email) => earlyEmails.includes(email)) };
}

/** An empty ledger with one person in it. The database refuses while new spaces are closed or the limits are reached. */
export async function createSpace(accountId: string, spaceName: unknown, ownerName: unknown): Promise<string> {
  if (!usesDatabase()) throw new HttpError(409, "New spaces are not open right now.", "invalid");
  const name = cleanName(spaceName, "The space's name");
  const { early } = await mayStart(accountId);
  const spaceId = crypto.randomUUID();
  const now = Date.now();
  const envelope: WorkspaceEnvelopeV3 = {
    version: 3,
    revision: 1,
    updatedAt: new Date(now).toISOString(),
    ownerPersonId: "me",
    accountLinks: [{ accountId, personId: "me", role: "owner", status: "active", linkedAt: now }],
    appliedMutationIds: [],
    receiptUsageBytes: 0,
    state: { people: [{ id: "me", name: cleanName(ownerName, "Your name"), color: "#167b67", claimed: true }], groups: [], expenses: [], settlements: [], reconciliation: emptyReconciliation(), dataMigrations: [] },
  };
  await saveLedger(envelope, null, { kind: "start", personId: "me", at: now, early }, spaceId, undefined, name);
  return spaceId;
}

/** Removes a deleted space's photos, backups, chat and counters. Safe to run again. */
async function clearSpace(spaceId: string): Promise<void> {
  // Without a full ID these would match other spaces' files and messages.
  if (!isSpaceId(spaceId) || spaceId === FIRST_SPACE) throw new Error("Only a later space can be cleared.");
  const token = blobToken();
  // Counted with the other storage writes, but never put off: someone asked for this to be gone.
  await spendWrites("ledger");
  for (;;) {
    const { blobs, hasMore } = await list({ prefix: spaceFolder(spaceId), token });
    if (blobs.length) await del(blobs.map((blob) => blob.pathname), { token });
    if (!hasMore) break;
  }
  const redis = connectRedis();
  if (!redis) throw new Error("The chat could not be reached.");
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, { match: `*:space:${spaceId}:*`, count: 500 });
    // The last revision stays for its day, so an answer still on its way cannot bring the space back.
    const gone = keys.filter((key) => !key.endsWith(":revision"));
    if (gone.length) await redis.del(...gone);
    cursor = String(next);
  } while (cursor !== "0");
}

/**
 * Deletes a space for good. The ledger goes first, so nobody can open it from
 * that moment; whatever cannot be cleared now is tried again with the next one.
 */
export async function deleteSpace(accountId: string, spaceId: string): Promise<{ cleared: boolean }> {
  if (!usesDatabase() || !isSpaceId(spaceId) || spaceId === FIRST_SPACE || !await deleteLedger(spaceId, accountId)) {
    throw new HttpError(403, "Only the owner can delete this space.", "forbidden");
  }
  // Anyone still holding a recent answer has to ask again, and is refused.
  await announceRevision(Number.MAX_SAFE_INTEGER, spaceId);
  let cleared = false;
  for (const id of await unclearedSpaces()) {
    try {
      await clearSpace(id);
      await markCleared(id);
      if (id === spaceId) cleared = true;
    } catch (error) {
      console.error("A deleted space still has photos or chat to clear.", error);
    }
  }
  return { cleared };
}

/**
 * Deletes an account for good: the spaces it owns, its place in the others, and
 * its sign-in. Shared costs stay for the people they were shared with. The
 * sign-in goes last, so that anything that fails can be tried again.
 */
export async function deleteAccount(accountId: string): Promise<{ cleared: boolean }> {
  if (!usesDatabase()) throw new HttpError(409, "This is not available yet.");
  const spaces = await spacesOf(accountId);
  if (accountId === process.env.SPLITWISER_OWNER_USER_ID?.trim() || spaces.some((space) => space.id === FIRST_SPACE && space.role === "owner")) {
    throw new HttpError(409, "FairShare runs on this account, so it can't be deleted here.");
  }
  let cleared = true;
  for (const space of spaces) {
    if (space.role === "owner") cleared = (await deleteSpace(accountId, space.id)).cleared && cleared;
    else await leaveSpace(accountId, space.id, true);
  }
  await removeAllDevices(accountId);
  await clearAccount(accountId);
  await deleteSignIn(accountId);
  return { cleared };
}

/** What Redis still holds about one account: how far it had read, and its counters. */
async function clearAccount(accountId: string): Promise<void> {
  const redis = connectRedis();
  // Anything else in an ID could match other people's keys.
  if (!redis || !/^[\w-]{8,}$/.test(accountId)) return;
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, { match: `*:${accountId}*`, count: 500 });
    const theirs = keys.filter((key) => key.split(":").includes(accountId));
    if (theirs.length) await redis.del(...theirs);
    cursor = String(next);
  } while (cursor !== "0");
}
