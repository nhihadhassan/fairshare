import { spaceFolder } from "../../src/space.js";

/** Only this space's receipt images may be served or removed, never other private files or another space's. */
export function isReceiptPath(path: string, spaceId?: string): boolean {
  const folder = `${spaceFolder(spaceId)}receipts/`;
  return path.startsWith(folder) && /^[^/]+\/[A-Za-z0-9_-]{8,128}$/.test(path.slice(folder.length));
}
