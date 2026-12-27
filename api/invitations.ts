import { NEW_SITE_URL } from "../src/site.js";
import { accountWithEmail, clerkClient, requireAccountId, signOutEverywhere } from "./_lib/auth.js";
import { errorResponse, HttpError, json, methodNotAllowed, readJson } from "./_lib/http.js";
import { removeAllDevices } from "./_lib/push.js";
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
      const { envelope, session } = await resolveWorkspaceSession(accountId);
      if (!session.capabilities.manageInvites) throw new HttpError(403, "Only the owner can invite people.");
      if (request.method === "GET") return json({ invitations: await pendingInvitations() });
      if (request.method === "DELETE") {
        const { id, personId } = await readJson<{ id?: string; personId?: string }>(request, 16_000);
        if (typeof personId === "string") {
          const accounts = await removeAccess(accountId, personId);
          // The ledger already refuses them. This also clears their phones sooner.
          const ended = await Promise.allSettled(accounts.flatMap((account) => [signOutEverywhere(account), removeAllDevices(account)]));
          for (const result of ended) if (result.status === "rejected") console.warn("Someone whose access was removed could not be signed out.", result.reason);
          return json({ personId, status: "removed" });
        }
        const invitation = (await pendingInvitations()).find((item) => item.id === id);
        if (!invitation) throw new HttpError(404, "That invitation was already used, cancelled or has expired.");
        await clerkClient().invitations.revokeInvitation(invitation.id);
        return json({ id: invitation.id, status: "revoked" });
      }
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
