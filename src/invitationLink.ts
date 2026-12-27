import { isOldAddress, NEW_SITE_URL } from "./site";

/** An invitation waiting to be accepted, for this tab only: signing in leaves the page and comes back. */
const KEY = "fairshare-invitation";
let kept: string | null = null;

/** The secret is after the #, which browsers never send, so it stays out of every log. */
export const invitationLink = (token: string) => `${isOldAddress() ? NEW_SITE_URL : window.location.origin}/invite#${token}`;

/** Before anything else reads the address: moves the secret out of it, and out of the history. */
export function takeInvitation(): void {
  const { pathname, search, hash } = window.location;
  if (pathname !== "/invite") return;
  if (/^#[\w-]{43}$/.test(hash)) {
    kept = hash.slice(1);
    try { sessionStorage.setItem(KEY, kept); } catch { /* Kept for as long as the page is. */ }
  }
  if (hash) window.history.replaceState(null, "", `/invite${search}`);
}

export function waitingInvitation(): string | null {
  try { return sessionStorage.getItem(KEY) ?? kept; } catch { return kept; }
}

export function dropInvitation(): void {
  kept = null;
  try { sessionStorage.removeItem(KEY); } catch { /* Nothing was kept. */ }
}
