import { createHash } from "node:crypto";
import { BlobPreconditionFailedError, del, get, head, put } from "@vercel/blob";
import type { AccountLink, MutationCommand, ReceiptAttachment, WorkspaceEnvelopeV3 } from "../../src/types.js";
import { applyFinancialMutation, changeIdOf, kindOf, mayManageGroup, receiptAfterEdit } from "../../src/domain.js";
import { authorizeMutation, sessionFor } from "./authorization.js";
import { FIRST_SPACE, isSpaceId, receiptPath } from "../../src/space.js";
import { clerkClient } from "./auth.js";
import { keepBackup } from "./backups.js";
import { announceRevision, spendMemberWrites, spendWrites } from "./freshness.js";
import { HttpError } from "./http.js";
import { findInvitation, type LedgerChange, LedgerChangedError, readLedger, saveLedger, spacesOf, usesDatabase } from "./ledgerDatabase.js";
import { isReceiptPath } from "./receiptPaths.js";
import { validateMutation } from "./validation.js";

const WORKSPACE_PATH = "private/workspace-v3.json";
const MAX_MUTATION_IDS = 2_000;
/** Phones read the whole ledger in one answer, which the host limits in size. */
const LEDGER_LIMIT = 3_500_000;
const MAX_RETRIES = 4;

type StoredWorkspace = { envelope: WorkspaceEnvelopeV3; etag: string; spaceId: string };

export function blobToken(): string {
  // The dedicated name preserves compatibility with the isolated preview store.
  // Production Blob provisioning supplies Vercel's standard name automatically.
  const token = process.env.SPLITWISER_BLOB_READ_WRITE_TOKEN?.trim()
    ?? process.env.BLOB_READ_WRITE_TOKEN?.trim();
  if (!token) throw new HttpError(503, "Private financial storage is not configured.");
  return token;
}

const MAX_RECEIPT_BYTES = 1_000_000;
const MAX_WORKSPACE_RECEIPT_BYTES = 512_000_000;

/** Costs that can still be put back, with their photos. */
const deletedExpenses = (state: WorkspaceEnvelopeV3["state"]) => (state.removed ?? []).flatMap((item) => item.expense ? [item.expense] : []);

async function validateReceiptMutation(
  envelope: WorkspaceEnvelopeV3,
  accountId: string,
  personId: string,
  command: MutationCommand,
  spaceId: string,
): Promise<{ command: MutationCommand; receiptUsageBytes: number; removedReceiptPaths: string[] }> {
  const mutation = command.mutation;
  if (mutation.type === "deleteGroup") {
    const receipts = envelope.state.expenses.filter((expense) => expense.groupId === mutation.groupId).flatMap((expense) => expense.receipt ? [expense.receipt] : []);
    return { command, receiptUsageBytes: Math.max(0, envelope.receiptUsageBytes - receipts.reduce((sum, receipt) => sum + receipt.sizeBytes, 0)), removedReceiptPaths: receipts.map((receipt) => receipt.storagePath) };
  }
  const untouched = { command, receiptUsageBytes: envelope.receiptUsageBytes, removedReceiptPaths: [] };
  if (mutation.type !== "addExpense" && mutation.type !== "updateExpense" && mutation.type !== "updateLinkedExpense" && mutation.type !== "attachReceipt") return untouched;
  const expenseId = mutation.type === "attachReceipt" ? mutation.expenseId : mutation.expense.id;
  const existing = envelope.state.expenses.find((expense) => expense.id === expenseId);
  // Re-adding an existing expense changes nothing, so it must not touch its receipt.
  if (mutation.type === "addExpense" && existing) return untouched;
  const previous = existing?.receipt;
  const withReceipt = (receipt: ReceiptAttachment): MutationCommand => ({
    ...command,
    mutation: mutation.type === "attachReceipt" ? { ...mutation, receipt } : { ...mutation, expense: { ...mutation.expense, receipt } },
  });
  if (mutation.type === "attachReceipt" && previous) {
    if (previous.id === mutation.receipt.id) return untouched;
    if (previous.id !== mutation.replaces) throw new HttpError(409, "Someone else added a photo to this cost.", "clash");
  }
  const receipt = mutation.type === "attachReceipt" ? mutation.receipt
    : mutation.type === "addExpense" ? mutation.expense.receipt
      : receiptAfterEdit(mutation, previous);
  // The edit was made without knowing about this photo, so it stays.
  if (receipt && receipt === previous) return { ...untouched, command: withReceipt(previous) };
  if (!receipt) return { command, receiptUsageBytes: Math.max(0, envelope.receiptUsageBytes - (previous?.sizeBytes ?? 0)), removedReceiptPaths: previous ? [previous.storagePath] : [] };
  if (previous && receipt.id === previous.id && receipt.storagePath === previous.storagePath) {
    // Same attachment: the stored file details stay as the server recorded them.
    const { mimeType, sizeBytes, width, height, createdBy, createdAt } = previous;
    return { ...untouched, command: withReceipt({ ...receipt, mimeType, sizeBytes, width, height, createdBy, createdAt }) };
  }
  const usedElsewhere = [...envelope.state.expenses, ...deletedExpenses(envelope.state)].some((expense) => expense.id !== expenseId
    && (expense.receipt?.id === receipt.id || expense.receipt?.storagePath === receipt.storagePath));
  if (usedElsewhere || receipt.storagePath !== receiptPath(spaceId, accountId, receipt.id) || receipt.createdBy !== personId || receipt.width > 1600 || receipt.height > 1600 || receipt.width < 1 || receipt.height < 1) {
    throw new HttpError(400, "Receipt attachment metadata is invalid.", "invalid");
  }
  const metadata = await head(receipt.storagePath, { token: blobToken() }).catch((error: unknown) => {
    // A missing file will never appear: refuse the change rather than have it retried for ever.
    if (error instanceof Error && /does not exist/i.test(error.message)) throw new HttpError(400, "The receipt photo is no longer stored. Attach it again.", "invalid");
    throw error;
  });
  if (metadata.size > MAX_RECEIPT_BYTES || (metadata.contentType !== "image/jpeg" && metadata.contentType !== "image/webp")) {
    throw new HttpError(400, "Receipt must be a JPEG or WebP image no larger than 1 MB.", "invalid");
  }
  const receiptUsageBytes = envelope.receiptUsageBytes - (previous?.sizeBytes ?? 0) + metadata.size;
  if (receiptUsageBytes > MAX_WORKSPACE_RECEIPT_BYTES) throw new HttpError(413, "Receipt storage has reached its workspace safety limit.", "invalid");
  const normalizedReceipt = {
    ...receipt,
    mimeType: metadata.contentType as "image/jpeg" | "image/webp",
    sizeBytes: metadata.size,
    createdBy: personId,
    // Tells an edit made on an earlier photo from one that brings a newer photo.
    createdAt: Date.now(),
  };
  return {
    command: withReceipt(normalizedReceipt),
    receiptUsageBytes,
    removedReceiptPaths: previous ? [previous.storagePath] : [],
  };
}

function isWorkspaceEnvelope(value: unknown): value is WorkspaceEnvelopeV3 {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<WorkspaceEnvelopeV3>;
  return item.version === 3
    && Number.isInteger(item.revision)
    && typeof item.ownerPersonId === "string"
    && Array.isArray(item.accountLinks)
    && Array.isArray(item.appliedMutationIds)
    && typeof item.receiptUsageBytes === "number"
    && Boolean(item.state && Array.isArray(item.state.people) && Array.isArray(item.state.groups) && Array.isArray(item.state.expenses) && Array.isArray(item.state.settlements));
}

/** Two people saved at once and the other one was first. */
const cameSecond = (error: unknown) => error instanceof BlobPreconditionFailedError || error instanceof LedgerChangedError;

const noAccess = () => new HttpError(403, "This account does not have access to this space.");

/** Reads without asking who wants to know. Only resolveWorkspaceSession decides who may. */
export async function readWorkspace(spaceId: string = FIRST_SPACE): Promise<StoredWorkspace> {
  // A space that does not exist gets the same answer as one that belongs to others.
  if (!isSpaceId(spaceId) || (spaceId !== FIRST_SPACE && !usesDatabase())) throw noAccess();
  if (usesDatabase()) {
    const envelope = await readLedger(spaceId);
    if (!envelope && spaceId !== FIRST_SPACE) throw noAccess();
    if (!envelope) throw new HttpError(503, "The private workspace has not been migrated yet.");
    if (!isWorkspaceEnvelope(envelope)) throw new HttpError(500, "The private workspace is invalid.");
    return { envelope, etag: String(envelope.revision), spaceId };
  }
  const result = await get(WORKSPACE_PATH, {
    access: "private",
    token: blobToken(),
    useCache: false,
  });
  if (!result || result.statusCode !== 200) throw new HttpError(503, "The private workspace has not been migrated yet.");
  const envelope = (await new Response(result.stream).json()) as unknown;
  if (!isWorkspaceEnvelope(envelope)) throw new HttpError(500, "The private workspace is invalid.");
  // Blob reads return a weak ETag (`W/"…"`), while `put({ ifMatch })`
  // requires the corresponding strong validator. The resource is read with
  // caching disabled above, so stripping the weak prefix preserves the exact
  // version precondition without allowing a blind overwrite.
  return { envelope, etag: result.blob.etag.replace(/^W\//, ""), spaceId };
}

async function writeWorkspace(envelope: WorkspaceEnvelopeV3, stored: StoredWorkspace, change: LedgerChange): Promise<void> {
  // While the ledger is being moved. Not a refusal: the change stays queued on the phone.
  if (process.env.LEDGER_PAUSED?.trim() === "1") {
    throw new HttpError(503, "Saving is paused for a few minutes. Your change is safe on this device and will be sent later.");
  }
  if (usesDatabase()) {
    await announceRevision(envelope.revision, stored.spaceId);
    await saveLedger(envelope, stored.envelope.revision, change, stored.spaceId);
    await keepBackup(stored.envelope, blobToken(), stored.spaceId);
    return;
  }
  // Not a refusal: the change stays queued on the phone.
  if (!await spendWrites("ledger")) {
    throw new HttpError(503, "The free storage allowance is almost used up, so saving is paused. Your change is safe on this device and will be sent later.");
  }
  await announceRevision(envelope.revision);
  await put(WORKSPACE_PATH, JSON.stringify(envelope), {
    access: "private",
    token: blobToken(),
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 60,
    ifMatch: stored.etag,
  });
  // After the save, so that only the phone that won the race makes the copy.
  await keepBackup(stored.envelope, blobToken());
}

async function invitedPersonId(accountId: string): Promise<string | null> {
  const { users } = clerkClient();
  const user = await users.getUser(accountId).catch(async (error: unknown) => {
    if ((error as { status?: number }).status !== 404) throw error;
    // Someone moved from Clerk's development setup is listed under a new ID there.
    const { data } = await users.getUserList({ externalId: [accountId], limit: 1 });
    return data[0];
  });
  const value = user?.publicMetadata.splitwiserPersonId;
  return typeof value === "string" && value.length <= 128 ? value : null;
}

/** The one door into a ledger: every request passes here before it sees or changes anything. Without a space, opens the account's own. */
export async function resolveWorkspaceSession(accountId: string, named?: string): Promise<StoredWorkspace & { session: ReturnType<typeof sessionFor> }> {
  const mine = usesDatabase() ? await spacesOf(accountId) : undefined;
  const spaceId = named ?? mine?.[0]?.id ?? FIRST_SPACE;
  /** With separate spaces, someone who is in none is not turned away: they can start or join one. */
  const code = mine?.length === 0 ? "no-space" as const : undefined;
  if (mine && !mine.some((space) => space.id === spaceId)) {
    if (spaceId !== FIRST_SPACE) throw code ? new HttpError(403, "You are not in a space any more.", code) : noAccess();
    // Answered without reading the ledger, so strangers can't use up what the database may send.
    if (accountId !== process.env.SPLITWISER_OWNER_USER_ID?.trim() && !await invitedPersonId(accountId)) {
      throw code ? new HttpError(403, "You are not in a space yet.", code) : noAccess();
    }
  }
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const stored = await readWorkspace(spaceId);
    try {
      return { ...stored, session: sessionFor(stored.envelope, accountId, spaceId) };
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 403) throw error;
    }
    // Everything below belongs to the first space. Nobody, whoever runs the app, gets into another this way.
    if (spaceId !== FIRST_SPACE) throw noAccess();

    if (stored.envelope.accountLinks.some((link) => link.accountId === accountId && link.status === "disabled")) {
      throw new HttpError(403, "This account no longer has access to FairShare.", code);
    }
    const ownerAccountId = process.env.SPLITWISER_OWNER_USER_ID?.trim();
    const personId = accountId === ownerAccountId
      ? stored.envelope.ownerPersonId
      : await invitedPersonId(accountId);
    if (!personId || !stored.envelope.state.people.some((person) => person.id === personId)) {
      throw new HttpError(403, "This sign-in has not been invited yet. Ask the person who runs your group to invite the email address you signed in with, or sign out and use another one.", code);
    }
    if (stored.envelope.accountLinks.some((link) => link.personId === personId && link.status === "active")) {
      throw new HttpError(409, "This person has already been claimed by another account.");
    }
    const role = personId === stored.envelope.ownerPersonId ? "owner" as const : "member" as const;
    const envelope: WorkspaceEnvelopeV3 = {
      ...stored.envelope,
      revision: stored.envelope.revision + 1,
      updatedAt: new Date().toISOString(),
      accountLinks: [...stored.envelope.accountLinks, { accountId, personId, role, status: "active", linkedAt: Date.now() }],
      state: {
        ...stored.envelope.state,
        people: stored.envelope.state.people.map((person) => person.id === personId ? { ...person, claimed: true } : person),
      },
    };
    try {
      await writeWorkspace(envelope, stored, { kind: "linkAccount", personId, at: Date.now() });
      return { ...stored, envelope, session: sessionFor(envelope, accountId) };
    } catch (error) {
      if (!cameSecond(error)) throw error;
    }
  }
  throw new HttpError(409, "The workspace changed while linking this account. Please try again.", "busy");
}

type AccessChange = {
  kind: "removeAccess" | "connectAccount" | "acceptInvitation" | "leave";
  personId: string;
  invitation?: string;
  /** Opens the ledger after checking that this person may make the change. */
  open: () => Promise<StoredWorkspace>;
  change: (links: AccountLink[]) => AccountLink[];
  /** Also drops what others don't need to work out who owes what. */
  forget?: boolean;
};

/** The only way who can sign in changes. Never the owner's own access. */
async function saveAccess({ kind, personId, invitation, open, change, forget }: AccessChange): Promise<void> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const stored = await open();
    const { envelope } = stored;
    if (personId === envelope.ownerPersonId) throw new HttpError(409, "The owner's own access can't be changed here.");
    if (!envelope.state.people.some((person) => person.id === personId)) throw new HttpError(404, "Person was not found.");
    const accountLinks = change(envelope.accountLinks);
    const claimed = accountLinks.some((link) => link.personId === personId && link.status === "active");
    const next: WorkspaceEnvelopeV3 = {
      ...envelope,
      revision: envelope.revision + 1,
      updatedAt: new Date().toISOString(),
      accountLinks,
      state: { ...envelope.state, people: envelope.state.people.map((person) => person.id === personId ? { ...person, ...(forget && { email: undefined, payPal: undefined, avatarUrl: undefined }), claimed } : person) },
    };
    try {
      return await writeWorkspace(next, stored, { kind, personId, at: Date.now(), invitation });
    } catch (error) {
      if (!cameSecond(error)) throw error;
    }
  }
  throw new HttpError(409, "The workspace changed at the same time. Please try again.", "busy");
}

/** Only the owner can change someone else's access. */
const changeAccess = (ownerAccount: string, spaceId: string, personId: string, kind: "removeAccess" | "connectAccount", change: AccessChange["change"]) => saveAccess({
  kind, personId, change,
  open: async () => {
    const stored = await resolveWorkspaceSession(ownerAccount, spaceId);
    if (!stored.session.capabilities.manageInvites) throw new HttpError(403, "Only the owner can change who has access.");
    return stored;
  },
});

/** What is stored in place of an invitation's link. */
export const fingerprintOf = (token: string) => createHash("sha256").update(token).digest("hex");

const invitationFor = async (token: unknown) => {
  const found = typeof token === "string" && /^[\w-]{43}$/.test(token) ? await findInvitation(fingerprintOf(token)) : null;
  if (!found) throw new HttpError(404, "This invitation was used or cancelled, or it has expired. Ask for a new one.");
  return found;
};

/** What someone sees before they decide to join. Holding the link is what allows it. */
export async function lookAtInvitation(token: unknown) {
  const { spaceId, spaceName, personId } = await invitationFor(token);
  const { envelope } = await readWorkspace(spaceId);
  const nameOf = (id: string) => envelope.state.people.find((person) => person.id === id)?.name ?? "Someone";
  return { spaceName, ownerName: nameOf(envelope.ownerPersonId), personName: nameOf(personId) };
}

/** Joins as the person the invitation is for. It is used up in the same step, so it works once. */
export async function acceptInvitation(accountId: string, token: unknown): Promise<string> {
  const { spaceId, personId } = await invitationFor(token);
  await saveAccess({
    kind: "acceptInvitation", personId, invitation: fingerprintOf(token as string), open: () => readWorkspace(spaceId),
    change: (links) => {
      if (links.some((link) => link.accountId === accountId && link.status === "active")) throw new HttpError(409, "You are already in this space.");
      if (links.some((link) => link.personId === personId && link.status === "active")) throw new HttpError(409, "Someone has already joined with this invitation.");
      return [...links.filter((link) => link.accountId !== accountId), { accountId, personId, role: "member", status: "active", linkedAt: Date.now() }];
    },
  });
  return spaceId;
}

/** Someone's own choice. Their costs stay for the others. */
export async function leaveSpace(accountId: string, spaceId: string, forget = false): Promise<void> {
  const { session } = await resolveWorkspaceSession(accountId, spaceId);
  await saveAccess({
    kind: "leave", personId: session.personId, forget, open: () => resolveWorkspaceSession(accountId, spaceId),
    change: (links) => links.flatMap((link) => link.accountId !== accountId ? [link] : forget ? [] : [{ ...link, status: "disabled" as const }]),
  });
}

/** Their costs stay. The account stays listed as disabled, so its old invitation can't let it back in. Answers which accounts lost access. */
export async function removeAccess(ownerAccount: string, personId: string, spaceId: string = FIRST_SPACE): Promise<string[]> {
  let removed: string[] = [];
  await changeAccess(ownerAccount, spaceId, personId, "removeAccess", (links) => {
    const isTheirs = (link: AccountLink) => link.personId === personId && link.status === "active";
    removed = links.filter(isTheirs).map((link) => link.accountId);
    if (!removed.length) throw new HttpError(404, "This person has no account to remove.");
    return links.map((link) => isTheirs(link) ? { ...link, status: "disabled" } : link);
  });
  return removed;
}

/** For someone who already has a sign-in, which an invitation can't be sent to. Also gives removed access back. */
export async function connectAccount(ownerAccount: string, personId: string, accountId: string): Promise<void> {
  await changeAccess(ownerAccount, FIRST_SPACE, personId, "connectAccount", (links) => {
    if (links.some((link) => link.personId === personId && link.status === "active")) throw new HttpError(409, "This person has already claimed an account.");
    if (accountId === process.env.SPLITWISER_OWNER_USER_ID?.trim() || links.some((link) => link.accountId === accountId && link.status === "active")) {
      throw new HttpError(409, "That email address already belongs to someone else here.");
    }
    return [...links.filter((link) => link.accountId !== accountId), { accountId, personId, role: "member", status: "active", linkedAt: Date.now() }];
  });
}

const isId = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 160;

/** Anyone who signs in can be asked to confirm a payment, including accounts linked before "claimed" was recorded. */
function withAccounts({ state, accountLinks }: WorkspaceEnvelopeV3): WorkspaceEnvelopeV3["state"] {
  const linked = new Set(accountLinks.filter((link) => link.status === "active").map((link) => link.personId));
  if (state.people.every((person) => person.claimed || !linked.has(person.id))) return state;
  return { ...state, people: state.people.map((person) => linked.has(person.id) ? { ...person, claimed: true } : person) };
}

function addsExistingId(state: WorkspaceEnvelopeV3["state"], mutation: MutationCommand["mutation"]): boolean {
  switch (mutation.type) {
    case "addExpense": return state.expenses.some((item) => item.id === mutation.expense.id);
    case "addSettlement": return state.settlements.some((item) => item.id === mutation.settlement.id);
    case "addPerson": return state.people.some((item) => item.id === mutation.person.id);
    case "addGroup": return state.groups.some((item) => item.id === mutation.group.id);
    case "addTripItems": return Boolean(state.tripItems?.some((item) => mutation.items.some((added) => added.id === item.id)));
    default: return false;
  }
}

/** An edit that opens or closes a group is held to the same rule as closing a trip. */
function changesGroupStatus(state: WorkspaceEnvelopeV3["state"], mutation: MutationCommand["mutation"]): boolean {
  if (mutation.type !== "updateGroup") return false;
  const current = state.groups.find((group) => group.id === mutation.group.id);
  return Boolean(current) && ((current!.status ?? "open") !== (mutation.group.status ?? "open") || current!.closedAt !== mutation.group.closedAt);
}

/**
 * True when nothing has happened since the sender looked, apart from the changes
 * it says it had queued ahead. Counting revisions alone is not enough: a refused
 * change and someone else's saved one would cancel out.
 */
function isUpToDate(envelope: WorkspaceEnvelopeV3, command: MutationCommand): boolean {
  if (command.baseRevision !== envelope.revision) return false;
  const after = command.after;
  if (!after?.length) return true;
  const recent = new Set(envelope.appliedMutationIds.slice(-after.length));
  return after.every((id) => recent.has(id));
}

export async function applyMutationCommand(accountId: string, command: MutationCommand, spaceId: string = FIRST_SPACE): Promise<WorkspaceEnvelopeV3> {
  if (!command || typeof command.id !== "string" || command.id.length < 8 || command.id.length > 160 || !Number.isInteger(command.baseRevision) || !command.mutation
    || (command.basedOnChangeId !== undefined && !isId(command.basedOnChangeId))
    || (command.after !== undefined && !(Array.isArray(command.after) && command.after.length <= MAX_MUTATION_IDS && command.after.every(isId)))) {
    throw new HttpError(400, "Mutation command is invalid.", "invalid");
  }
  validateMutation(command.mutation);
  // A full ledger gives up what was deleted lately before it refuses anything.
  let makeRoom = false;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt += 1) {
    const stored = await resolveWorkspaceSession(accountId, spaceId);
    if (stored.envelope.appliedMutationIds.includes(command.id)) return stored.envelope;
    const kind = kindOf(command);
    // Only those who may edit a group may learn that its status differs.
    const { mutation } = command;
    const strict = kind === "strict" || (mutation.type === "updateGroup" && mayManageGroup(stored.session, stored.envelope.state.groups.find((group) => group.id === mutation.group.id)) && changesGroupStatus(stored.envelope.state, command.mutation));
    if (strict && !isUpToDate(stored.envelope, command)) {
      throw new HttpError(409, "This item changed on another device. Refresh before trying again.", "stale");
    }
    authorizeMutation(stored.envelope, stored.session, command);
    if (kind === "add" && addsExistingId(stored.envelope.state, command.mutation)) {
      throw new HttpError(409, "This has already been added.", "invalid");
    }
    if (kind === "item") {
      const current = changeIdOf(stored.envelope.state, command.mutation);
      if (current === undefined) throw new HttpError(404, "This was removed on another device.", "gone");
      if (current !== command.basedOnChangeId) throw new HttpError(409, "Someone else changed this.", "clash");
    }
    const validated = await validateReceiptMutation(stored.envelope, accountId, stored.session.personId, command, spaceId);
    const now = Date.now();
    let state: WorkspaceEnvelopeV3["state"];
    try {
      state = applyFinancialMutation(withAccounts(stored.envelope), validated.command.mutation, stored.session.personId, now, command.id);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Financial mutation is invalid.", "invalid");
    }
    if (makeRoom) state = { ...state, removed: undefined };
    // A deleted cost's photo goes when the cost can no longer be put back.
    const wanted = new Set([...state.expenses, ...deletedExpenses(state)].map((expense) => expense.receipt?.id));
    const letGo = deletedExpenses(stored.envelope.state).flatMap(({ receipt }) => receipt && !wanted.has(receipt.id) ? [receipt] : []);
    const envelope: WorkspaceEnvelopeV3 = {
      ...stored.envelope,
      revision: stored.envelope.revision + 1,
      updatedAt: new Date().toISOString(),
      appliedMutationIds: [...stored.envelope.appliedMutationIds, command.id].slice(-MAX_MUTATION_IDS),
      receiptUsageBytes: Math.max(0, validated.receiptUsageBytes - letGo.reduce((sum, receipt) => sum + receipt.sizeBytes, 0)),
      state,
    };
    const size = JSON.stringify(envelope.state).length;
    if (size > LEDGER_LIMIT && size > JSON.stringify(stored.envelope.state).length) {
      if (state.removed?.length) { makeRoom = true; continue; }
      throw new HttpError(413, "The ledger is full, so nothing more can be added. Remove something first.", "invalid");
    }
    if (stored.session.role !== "owner") {
      // Not a refusal: the change stays queued on the phone.
      if (!await spendMemberWrites(accountId)) throw new HttpError(503, "You have saved a lot in a short time, so this will be sent later. It is safe on this device.");
    }
    try {
      await writeWorkspace(envelope, stored, { kind: command.mutation.type, personId: stored.session.personId, at: now, command: validated.command });
      const removable = [...validated.removedReceiptPaths, ...letGo.map((receipt) => receipt.storagePath)].filter((path) => isReceiptPath(path, spaceId));
      if (removable.length) {
        void del(removable, { token: blobToken() }).catch(() => undefined);
      }
      return envelope;
    } catch (error) {
      if (error instanceof HttpError && error.status === 413 && state.removed?.length) makeRoom = true;
      else if (!cameSecond(error)) throw error;
    }
  }
  throw new HttpError(409, "The workspace is busy. Refresh and try again.", "busy");
}
