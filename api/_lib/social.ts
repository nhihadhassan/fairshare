import type { Redis } from "@upstash/redis";
import type { Reaction, SessionProfile, SocialItem, WorkspaceEnvelopeV3 } from "../../src/types.js";
import { FIRST_SPACE } from "../../src/space.js";
import type { CheckedAccess } from "./freshness.js";
import { HttpError } from "./http.js";
import { connectRedis } from "./redis.js";

const ACCOUNT_MONTHLY_WRITE_LIMIT = 2_500;
const WORKSPACE_MONTHLY_WRITE_LIMIT = 200_000;
const ALLOWED_REACTIONS = new Set<Reaction["emoji"]>(["👍", "❤️", "😂", "👀", "✅"]);

function redisClient(): Redis {
  const redis = connectRedis();
  if (!redis) throw new HttpError(503, "Discussion is temporarily read-only.");
  return redis;
}

/** Groups in two spaces can have the same ID, so every key says whose it is. */
export const socialKey = (spaceId: string | undefined, name: string) => !spaceId || spaceId === FIRST_SPACE ? `social:${name}` : `social:space:${spaceId}:${name}`;

type InSpace = Pick<SessionProfile, "spaceId">;
const groupKey = ({ spaceId }: InSpace, groupId: string) => socialKey(spaceId, `group:${groupId}`);
const itemKey = ({ spaceId }: InSpace, itemId: string) => socialKey(spaceId, `item:${itemId}`);
const readKey = ({ spaceId, accountId }: SessionProfile, groupId: string) => socialKey(spaceId, `read:${accountId}:${groupId}`);

export function requireGroupMember(envelope: WorkspaceEnvelopeV3, session: SessionProfile, groupId: string) {
  const group = envelope.state.groups.find((item) => item.id === groupId);
  if (!group || (session.role !== "owner" && !group.memberIds.includes(session.personId))) {
    throw new HttpError(403, "You are not a member of this group.");
  }
  return group;
}

/** Reading needs only the group list, so it works without opening the ledger. */
function requireVisibleGroup(access: CheckedAccess, groupId: string): void {
  if (!access.groupIds.includes(groupId)) throw new HttpError(403, "You are not a member of this group.");
}

export function canManageSocialItem(session: SessionProfile, item: SocialItem): boolean {
  return item.authorPersonId === session.personId || session.capabilities.moderateSocial;
}

export function withinSocialWriteAllowance(accountCount: number, workspaceCount: number): boolean {
  return accountCount <= ACCOUNT_MONTHLY_WRITE_LIMIT && workspaceCount <= WORKSPACE_MONTHLY_WRITE_LIMIT;
}

export function toggleReaction(
  reactions: Reaction[],
  personId: string,
  emoji: Reaction["emoji"],
): Reaction[] {
  const next = reactions.map((reaction) => ({ ...reaction, personIds: [...reaction.personIds] }));
  const target = next.find((reaction) => reaction.emoji === emoji);
  if (target?.personIds.includes(personId)) {
    target.personIds = target.personIds.filter((id) => id !== personId);
  } else if (target) {
    target.personIds.push(personId);
  } else {
    next.push({ emoji, personIds: [personId] });
  }
  return next.filter((reaction) => reaction.personIds.length > 0);
}

async function consumeWriteAllowance(redis: Redis, accountId: string): Promise<void> {
  const month = new Date().toISOString().slice(0, 7);
  const accountKey = `social:limit:${month}:account:${accountId}`;
  const workspaceKey = `social:limit:${month}:workspace`;
  const [accountCount, workspaceCount] = await Promise.all([
    redis.incr(accountKey),
    redis.incr(workspaceKey),
  ]);
  if (accountCount === 1) void redis.expire(accountKey, 3_456_000);
  if (workspaceCount === 1) void redis.expire(workspaceKey, 3_456_000);
  if (!withinSocialWriteAllowance(accountCount, workspaceCount)) {
    // A refused write is not one, and must not count against everyone.
    await Promise.all([redis.decr(accountKey), redis.decr(workspaceKey)]);
    throw new HttpError(429, "Discussion has reached its free monthly safety limit and is read-only.");
  }
}

const LOCK_SECONDS = 5;

/** One change to a message at a time, so two taps cannot undo each other or bring back a deleted one. */
async function alone<T>(redis: Redis, session: SessionProfile, itemId: string, work: () => Promise<T>): Promise<T> {
  const lock = socialKey(session.spaceId, `lock:${itemId}`);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await redis.set(lock, 1, { nx: true, ex: LOCK_SECONDS })) {
      try {
        return await work();
      } finally {
        await redis.del(lock);
      }
    }
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  throw new HttpError(409, "That message is busy. Try again.");
}

/** One command for a whole page of messages, to spare the free allowance. */
async function readItems(redis: Redis, session: SessionProfile, ids: string[]): Promise<Array<SocialItem | null>> {
  return ids.length ? redis.mget<Array<SocialItem | null>>(...ids.map((id) => itemKey(session, id))) : [];
}

type SocialFeed = { items: SocialItem[]; unread: number; readOnly: false };

/** `whole` is for someone's own copy. Screens only show the latest. */
export async function listSocial(access: CheckedAccess, groupId: string, after = 0, whole = false): Promise<SocialFeed> {
  requireVisibleGroup(access, groupId);
  const { session } = access;
  const redis = redisClient();
  const ids = await redis.zrange<string[]>(groupKey(session, groupId), after ? `(${after}` : "-inf", "+inf", { byScore: true });
  const wanted = whole ? ids : ids.slice(-100);
  const values: Array<SocialItem | null> = [];
  for (let start = 0; start < wanted.length; start += 500) values.push(...await readItems(redis, session, wanted.slice(start, start + 500)));
  const items = values.filter((item): item is SocialItem => Boolean(item));
  const readCursor = Number(await redis.get<number>(readKey(session, groupId)) ?? 0);
  return { items, unread: items.filter((item) => item.createdAt > readCursor && item.authorPersonId !== session.personId).length, readOnly: false };
}

/** Every group this account can see, in one request. */
export async function listAllSocial(access: CheckedAccess, whole = false): Promise<SocialFeed> {
  const feeds = await Promise.all(access.groupIds.map((groupId) => listSocial(access, groupId, 0, whole)));
  return { items: feeds.flatMap((feed) => feed.items), unread: feeds.reduce((sum, feed) => sum + feed.unread, 0), readOnly: false };
}

/** One authorized request for every group badge. The server derives the group
 * list from the workspace, so callers cannot probe unread state elsewhere. */
export async function unreadSocialSummary(
  { session, groupIds }: CheckedAccess,
): Promise<{ unreadByGroup: Record<string, number>; totalUnread: number }> {
  const redis = redisClient();
  const pairs = await Promise.all(groupIds.map(async (groupId) => {
    const ids = await redis.zrange<string[]>(groupKey(session, groupId), "-inf", "+inf", { byScore: true });
    const [values, cursor] = await Promise.all([
      readItems(redis, session, ids.slice(-100)),
      redis.get<number>(readKey(session, groupId)),
    ]);
    const readCursor = Number(cursor ?? 0);
    const unread = values.filter((item): item is SocialItem => Boolean(item)).filter((item) => item.createdAt > readCursor && item.authorPersonId !== session.personId).length;
    return [groupId, unread] as const;
  }));
  const unreadByGroup = Object.fromEntries(pairs);
  return { unreadByGroup, totalUnread: Object.values(unreadByGroup).reduce((sum, count) => sum + count, 0) };
}

type CreateSocial = { groupId?: string; scope?: "group" | "expense"; scopeId?: string; body?: string };

export async function createSocial(
  envelope: WorkspaceEnvelopeV3,
  session: SessionProfile,
  input: CreateSocial,
): Promise<SocialItem> {
  const groupId = input.groupId?.trim();
  const body = input.body?.trim();
  if (!groupId || !body || body.length > 2_000) throw new HttpError(400, "Message must be between 1 and 2,000 characters.");
  const group = requireGroupMember(envelope, session, groupId);
  if (group.status === "closed") throw new HttpError(409, "This group is closed and read-only.");
  const scope = input.scope === "expense" ? "expense" : "group";
  const scopeId = scope === "expense" ? input.scopeId?.trim() : groupId;
  if (!scopeId || (scope === "expense" && !envelope.state.expenses.some((expense) => expense.id === scopeId && expense.groupId === groupId))) {
    throw new HttpError(404, "Expense was not found in this group.");
  }
  const redis = redisClient();
  await consumeWriteAllowance(redis, session.accountId);
  const item: SocialItem = {
    id: crypto.randomUUID(),
    groupId,
    scope,
    scopeId,
    authorPersonId: session.personId,
    body,
    createdAt: Date.now(),
    reactions: [],
  };
  await Promise.all([
    redis.set(itemKey(session, item.id), item),
    redis.zadd(groupKey(session, groupId), { score: item.createdAt, member: item.id }),
  ]);
  return item;
}

async function mutableItem(redis: Redis, envelope: WorkspaceEnvelopeV3, session: SessionProfile, itemId: string): Promise<SocialItem> {
  const item = await redis.get<SocialItem>(itemKey(session, itemId));
  if (!item) throw new HttpError(404, "Message was not found.");
  const group = requireGroupMember(envelope, session, item.groupId);
  if (group.status === "closed") throw new HttpError(409, "This group is closed and read-only.");
  return item;
}

export async function editSocial(
  envelope: WorkspaceEnvelopeV3,
  session: SessionProfile,
  itemId: string,
  body: string,
): Promise<SocialItem> {
  const cleanBody = body.trim();
  if (!cleanBody || cleanBody.length > 2_000) throw new HttpError(400, "Message must be between 1 and 2,000 characters.");
  const redis = redisClient();
  return alone(redis, session, itemId, async () => {
    const item = await mutableItem(redis, envelope, session, itemId);
    if (!canManageSocialItem(session, item)) throw new HttpError(403, "You can only edit your own message.");
    await consumeWriteAllowance(redis, session.accountId);
    const next = { ...item, body: cleanBody, updatedAt: Date.now() };
    await redis.set(itemKey(session, item.id), next);
    return next;
  });
}

export async function deleteSocial(
  envelope: WorkspaceEnvelopeV3,
  session: SessionProfile,
  itemId: string,
): Promise<SocialItem> {
  const redis = redisClient();
  return alone(redis, session, itemId, async () => {
    const item = await mutableItem(redis, envelope, session, itemId);
    if (!canManageSocialItem(session, item)) throw new HttpError(403, "You can only delete your own message.");
    await consumeWriteAllowance(redis, session.accountId);
    const next = { ...item, body: "", deletedAt: Date.now(), updatedAt: Date.now(), reactions: [] };
    await redis.set(itemKey(session, item.id), next);
    return next;
  });
}

export async function reactToSocial(
  envelope: WorkspaceEnvelopeV3,
  session: SessionProfile,
  itemId: string,
  emoji: Reaction["emoji"],
): Promise<SocialItem> {
  if (!ALLOWED_REACTIONS.has(emoji)) throw new HttpError(400, "Reaction is not supported.");
  const redis = redisClient();
  return alone(redis, session, itemId, async () => {
    const item = await mutableItem(redis, envelope, session, itemId);
    if (item.deletedAt) throw new HttpError(409, "Deleted messages cannot be reacted to.");
    await consumeWriteAllowance(redis, session.accountId);
    const reactions = toggleReaction(item.reactions, session.personId, emoji);
    const next = { ...item, reactions, updatedAt: Date.now() };
    await redis.set(itemKey(session, item.id), next);
    return next;
  });
}

export async function markSocialRead(access: CheckedAccess, groupId: string, cursor: number): Promise<void> {
  requireVisibleGroup(access, groupId);
  if (!Number.isFinite(cursor) || cursor < 0) throw new HttpError(400, "Read cursor is invalid.");
  const redis = redisClient();
  await redis.set(readKey(access.session, groupId), Math.floor(cursor));
}
