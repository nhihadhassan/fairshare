import { NEW_SITE_URL } from "../src/site.js";
import { FIRST_SPACE } from "../src/space.js";
import { spaceOf } from "./_lib/requestSpace.js";
import { accountWithEmail, clerkClient, requireAccountId, signOutEverywhere } from "./_lib/auth.js";
import { errorResponse, HttpError, json, methodNotAllowed, readJson } from "./_lib/http.js";
import { removeAllDevices } from "./_lib/push.js";
import { usesOtherSpaces } from "./_lib/spaces.js";
import { connectAccount, removeAccess, resolveWorkspaceSession } from "./_lib/workspace.js";

type InvitationRequest = { email?: string; personId?: string };

/** Clerk's largest page, far above what a private workspace can reach. */
const MAX_INVITATIONS = 500;

async function pendingInvitations() {
  const { data } = await clerkClient().invitations.getInvitationList({ status: "pending", limit: MAX_INVITATIONS });
  return data.flatMap((invitation) => {
    const personId = invitation.publicMetadata?.splitwiserPersonId;
    return typeof personId === "string" ? [{ id: invitation.id, emailAddress: invitation.emailAddress, personId }] : [];
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (!["GET", "POST", "DELETE"].includes(request.method)) return methodNotAllowed(["GET", "POST", "DELETE"]);
    try {
      const accountId = await requireAccountId(request);
      const space = spaceOf(request);
      const { envelope, session } = await resolveWorkspaceSession(accountId, space);
      if (!session.capabilities.manageInvites) throw new HttpError(403, "Only the owner can invite people.");
      // These invitations are emailed for the first space only, and their list never leaves it.
      const first = space === FIRST_SPACE;
      if (request.method === "GET") return json({ invitations: first ? await pendingInvitations() : [] });
      if (request.method === "DELETE") {
        const { id, personId } = await readJson<{ id?: string; personId?: string }>(request, 16_000);
        if (typeof personId === "string") {
          const accounts = await removeAccess(accountId, personId, space);
          // The ledger already refuses them. This also clears their phones sooner.
          const ended = await Promise.allSettled(accounts.map(async (account) => {
            // Someone who also uses another space stays signed in for it.
            if (!await usesOtherSpaces(account, space)) await Promise.all([signOutEverywhere(account), removeAllDevices(account)]);
          }));
          for (const result of ended) if (result.status === "rejected") console.warn("Someone whose access was removed could not be signed out.", result.reason);
          return json({ personId, status: "removed" });
        }
        const invitation = first && (await pendingInvitations()).find((item) => item.id === id);
        if (!invitation) throw new HttpError(404, "That invitation was already used, cancelled or has expired.");
        await clerkClient().invitations.revokeInvitation(invitation.id);
        return json({ id: invitation.id, status: "revoked" });
      }
      if (!first) throw new HttpError(409, "Inviting people to this space is not ready yet.");
      const body = await readJson<InvitationRequest>(request, 16_000);
      const email = body.email?.trim().toLowerCase();
      const personId = body.personId?.trim();
      if (!email || !/^\S+@\S+\.\S+$/.test(email) || !personId) throw new HttpError(400, "Choose a person and enter a valid email address.");
      const person = envelope.state.people.find((item) => item.id === personId);
      if (!person) throw new HttpError(404, "Person was not found.");
      if (person.id === envelope.ownerPersonId) throw new HttpError(409, "The owner account is configured separately.");
      if (envelope.accountLinks.some((link) => link.personId === person.id && link.status === "active")) {
        throw new HttpError(409, "This person has already claimed an account.");
      }
      const appUrl = process.env.VERCEL_ENV === "production"
        ? process.env.SPLITWISER_APP_URL?.trim() || NEW_SITE_URL
        : new URL(request.url).origin;
      const redirectUrl = `${appUrl.replace(/\/$/, "")}/join`;
      // Clerk refuses to invite an address that already has a sign-in.
      const existing = await accountWithEmail(email);
      if (existing) await connectAccount(accountId, person.id, existing);
      // One live invitation per person: sending to the right address has to stop
      // a mistyped one from still being able to claim their account.
      for (const earlier of await pendingInvitations()) {
        if (earlier.personId === person.id) await clerkClient().invitations.revokeInvitation(earlier.id);
      }
      if (existing) return json({ status: "connected", emailAddress: email });
      const invitation = await clerkClient().invitations.createInvitation({
        emailAddress: email,
        expiresInDays: 7,
        notify: true,
        redirectUrl,
        publicMetadata: { splitwiserPersonId: person.id },
      });
      return json({ id: invitation.id, status: invitation.status, emailAddress: invitation.emailAddress, url: invitation.url }, 201);
    } catch (error) {
      return errorResponse(error, "The invitation could not be sent.");
    }
  },
};
