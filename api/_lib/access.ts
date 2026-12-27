import { currentAccess, recordAccess, type CheckedAccess } from "./freshness.js";
import { usesDatabase } from "./ledgerDatabase.js";
import { resolveWorkspaceSession } from "./workspace.js";

/** What this account may see, if nothing changed since it was read. Without a space, only a ledger file can tell. */
export async function checkedAccess(accountId: string, spaceId?: string): Promise<CheckedAccess | null> {
  return spaceId || !usesDatabase() ? currentAccess(accountId, spaceId) : null;
}

/** What this account may see. Reads the ledger only when it may have changed. */
export async function readerAccess(accountId: string, spaceId?: string): Promise<CheckedAccess> {
  const checked = await checkedAccess(accountId, spaceId);
  if (checked) return checked;
  const { envelope, session } = await resolveWorkspaceSession(accountId, spaceId);
  return recordAccess(envelope, session);
}
