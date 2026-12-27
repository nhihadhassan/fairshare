import { randomBytes } from "node:crypto";
import { FIRST_SPACE } from "../src/space.js";
import type { SpacesAnswer } from "../src/types.js";
import { requireAccountId } from "./_lib/auth.js";
import { errorResponse, HttpError, json, methodNotAllowed, readJson } from "./_lib/http.js";
import { appLimits, cancelInvitation, invitationsOf, renameLedger, saveInvitation, setAppLimits, spacesOf, usesDatabase } from "./_lib/ledgerDatabase.js";
import { spaceOf } from "./_lib/requestSpace.js";
import { cleanName, createSpace, deleteAccount, deleteSpace, mayStart } from "./_lib/spaces.js";
import { acceptInvitation, fingerprintOf, leaveSpace, lookAtInvitation, resolveWorkspaceSession } from "./_lib/workspace.js";

const INVITATION_DAYS = 7;
const MAX_EARLY_EMAILS = 50;

type Body = { action?: string; name?: unknown; yourName?: unknown; personId?: unknown; token?: unknown; open?: unknown; earlyEmails?: unknown };

const runsTheApp = (accountId: string) => accountId === process.env.SPLITWISER_OWNER_USER_ID?.trim();

async function asOwner(accountId: string, spaceId: string) {
  const stored = await resolveWorkspaceSession(accountId, spaceId);
  if (!stored.session.capabilities.manageInvites) throw new HttpError(403, "Only the owner can do this.", "forbidden");
  return stored;
}

async function overview(accountId: string): Promise<SpacesAnswer> {
  if (!usesDatabase()) return { spaces: [], canStart: false };
  const [spaces, { open, early }, limits] = await Promise.all([spacesOf(accountId), mayStart(accountId), runsTheApp(accountId) ? appLimits() : undefined]);
  return { spaces, canStart: open || early, ...(limits && { limits }) };
}

async function act(accountId: string, space: string, body: Body): Promise<Response> {
  switch (body.action) {
    case "start": return json({ spaceId: await createSpace(accountId, body.name, body.yourName) }, 201);
    case "look": return json(await lookAtInvitation(body.token));
    case "accept": return json({ spaceId: await acceptInvitation(accountId, body.token) });
    case "leave":
      await leaveSpace(accountId, space);
      return json({ ok: true });
    case "rename":
      await asOwner(accountId, space);
      await renameLedger(space, cleanName(body.name, "The space's name"));
      return json({ ok: true });
    case "invitations":
      await asOwner(accountId, space);
      return json({ invitations: await invitationsOf(space) });
    case "invite": {
      const { envelope } = await asOwner(accountId, space);
      const person = envelope.state.people.find((item) => item.id === body.personId);
      if (!person) throw new HttpError(404, "Person was not found.");
      if (envelope.accountLinks.some((link) => link.personId === person.id && link.status === "active")) throw new HttpError(409, "This person already has an account here.");
      const token = randomBytes(32).toString("base64url");
      return json({ token, expiresAt: await saveInvitation(space, person.id, fingerprintOf(token), INVITATION_DAYS) }, 201);
    }
    case "cancelInvitation":
      await asOwner(accountId, space);
      if (typeof body.personId !== "string") throw new HttpError(400, "Choose a person.");
      await cancelInvitation(space, body.personId);
      return json({ ok: true });
    case "limits": {
      // Only whoever runs the app. It opens and closes the door; it shows nobody's space.
      if (!runsTheApp(accountId)) throw new HttpError(403, "Only whoever runs FairShare can change this.", "forbidden");
      const { open, earlyEmails } = body;
      if (typeof open !== "boolean" || !Array.isArray(earlyEmails) || earlyEmails.length > MAX_EARLY_EMAILS || !earlyEmails.every((email) => typeof email === "string" && email.length <= 320 && /^\S+@\S+\.\S+$/.test(email.trim()))) {
        throw new HttpError(400, "One of the email addresses is not valid.");
      }
      await setAppLimits(open, [...new Set((earlyEmails as string[]).map((email) => email.trim().toLowerCase()))]);
      return json(await overview(accountId));
    }
    default: throw new HttpError(400, "That was not recognized.");
  }
}

/** Starting, joining, leaving and deleting spaces, and deleting an account. */
export default {
  async fetch(request: Request): Promise<Response> {
    if (!["GET", "POST", "DELETE"].includes(request.method)) return methodNotAllowed(["GET", "POST", "DELETE"]);
    try {
      const accountId = await requireAccountId(request);
      if (request.method === "GET") return json(await overview(accountId));
      if (!usesDatabase()) throw new HttpError(409, "Separate spaces are not open yet.");
      const body = await readJson<Body & { delete?: unknown }>(request, 32_000);
      const space = spaceOf(request);
      if (request.method === "POST") return await act(accountId, space, body);
      if (body.delete === "account") return json(await deleteAccount(accountId));
      if (body.delete !== "space" || space === FIRST_SPACE) throw new HttpError(400, "This can't be deleted here.");
      return json(await deleteSpace(accountId, space));
    } catch (error) {
      return errorResponse(error, "That did not work. Please try again.");
    }
  },
};
