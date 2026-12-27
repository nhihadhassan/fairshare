import { authorizedHeaders, type TokenProvider } from "./cloud";
import type { InvitationPreview, SpacesAnswer } from "./types";

export class SpacesError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function ask<T>(getToken: TokenProvider, method: string, body?: unknown, space?: string): Promise<T> {
  // Names the space when it matters which one, because a request from the welcome page has none.
  const provider = space ? Object.assign(() => getToken(), { space: () => space }) : getToken;
  const headers = await authorizedHeaders(provider);
  let response: Response;
  try {
    response = await fetch("/api/spaces", {
      method,
      headers: { ...headers, ...(body !== undefined && { "Content-Type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      cache: "no-store",
    });
  } catch {
    throw new SpacesError("Connect to the internet to do this.", 0);
  }
  const result = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok || !result) throw new SpacesError(result?.error ?? "That did not work. Please try again.", response.status);
  return result;
}

export const mySpaces = (getToken: TokenProvider) => ask<SpacesAnswer>(getToken, "GET");
export const startSpace = (getToken: TokenProvider, name: string, yourName: string) => ask<{ spaceId: string }>(getToken, "POST", { action: "start", name, yourName });
export const renameSpace = (getToken: TokenProvider, space: string, name: string) => ask(getToken, "POST", { action: "rename", name }, space);
export const leaveSpace = (getToken: TokenProvider, space: string) => ask(getToken, "POST", { action: "leave" }, space);
export const deleteSpace = (getToken: TokenProvider, space: string) => ask(getToken, "DELETE", { delete: "space" }, space);
export const deleteAccount = (getToken: TokenProvider) => ask(getToken, "DELETE", { delete: "account" });
export const lookAtInvitation = (getToken: TokenProvider, token: string) => ask<InvitationPreview>(getToken, "POST", { action: "look", token });
export const acceptInvitation = (getToken: TokenProvider, token: string) => ask<{ spaceId: string }>(getToken, "POST", { action: "accept", token });
export const openInvitations = (getToken: TokenProvider) => ask<{ invitations: Array<{ personId: string; expiresAt: string }> }>(getToken, "POST", { action: "invitations" });
export const invitePerson = (getToken: TokenProvider, personId: string) => ask<{ token: string; expiresAt: string }>(getToken, "POST", { action: "invite", personId });
export const cancelInvitation = (getToken: TokenProvider, personId: string) => ask(getToken, "POST", { action: "cancelInvitation", personId });
export const saveLimits = (getToken: TokenProvider, open: boolean, earlyEmails: string[]) => ask<SpacesAnswer>(getToken, "POST", { action: "limits", open, earlyEmails });

export const said = (reason: unknown) => reason instanceof Error ? reason.message : "That did not work. Please try again.";
