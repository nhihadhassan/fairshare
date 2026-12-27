/** The ledger from before there were spaces. It keeps every address it already had. */
export const FIRST_SPACE = "first";
export const SPACE_HEADER = "X-FairShare-Space";

export const isSpaceId = (value: unknown): value is string => value === FIRST_SPACE
  || (typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value));

/** Where everything stored for one space goes. */
export const spaceFolder = (spaceId = FIRST_SPACE) => spaceId === FIRST_SPACE ? "private/" : `private/spaces/${spaceId}/`;

export const receiptPath = (spaceId: string | undefined, accountId: string, receiptId: string) => `${spaceFolder(spaceId)}receipts/${accountId}/${receiptId}`;

/** What one account keeps on this device is stored under this, apart for each space. */
export const deviceKey = (accountId: string, spaceId = FIRST_SPACE) => spaceId === FIRST_SPACE ? accountId : `${accountId}@${spaceId}`;
/** True for the keys of every space this account has here. Account IDs never contain "@". */
export const belongsTo = (key: string, accountId: string) => key === accountId || key.startsWith(`${accountId}@`);

const chosenKey = (accountId: string) => `fairshare:space:${accountId}`;

/** The space this account last opened here. Undefined lets the server open the account's own. */
export function chosenSpace(accountId: string): string | undefined {
  try {
    const saved = localStorage.getItem(chosenKey(accountId));
    return isSpaceId(saved) ? saved : undefined;
  } catch {
    return undefined;
  }
}

export function chooseSpace(accountId: string, spaceId: string | null): void {
  try {
    if (spaceId) localStorage.setItem(chosenKey(accountId), spaceId);
    else localStorage.removeItem(chosenKey(accountId));
  } catch {
    // The app then opens on the account's own space next time.
  }
}
