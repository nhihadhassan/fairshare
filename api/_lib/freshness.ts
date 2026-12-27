import type { Redis } from "@upstash/redis";
import type { SessionProfile, WorkspaceEnvelopeV3 } from "../../src/types.js";
import { FIRST_SPACE } from "../../src/space.js";
import { connectRedis } from "./redis.js";

/** A minute longer than phones rely on, so theirs always runs out first. */
const ACCESS_SECONDS = 11 * 60;
/** If a save is announced but never lands, this clears the announcement. */
const REVISION_SECONDS = 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What one account could see when the ledger was last read for it. */
export interface CheckedAccess {
  revision: number;
  session: SessionProfile;
  groupIds: string[];
}

// Previews keep their own ledger, so they must never share a revision with the live one.
const key = (name: string, spaceId: string = FIRST_SPACE) => `ledger:${process.env.VERCEL_ENV ?? "development"}:${spaceId === FIRST_SPACE ? "" : `space:${spaceId}:`}${name}`;

/** Redis only saves storage reads here. When it is off, slow or failing, the answer is null and the caller carries on. */
async function ask<T>(work: (redis: Redis) => Promise<T>): Promise<T | null> {
  const redis = connectRedis({ retry: false });
  if (!redis) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Redis took too long.")), REDIS_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work(redis), tooSlow]);
  } catch (error) {
    console.warn("Redis could not be used, so the ledger is read directly.", error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function accessFor(envelope: WorkspaceEnvelopeV3, session: SessionProfile): CheckedAccess {
  return {
    revision: envelope.revision,
    session,
    groupIds: envelope.state.groups
      .filter((group) => session.role === "owner" || group.memberIds.includes(session.personId))
      .map((group) => group.id),
  };
}

/** The account's access, if the ledger has not changed since it was read. Null means: read the ledger. */
export async function currentAccess(accountId: string, spaceId: string = FIRST_SPACE): Promise<CheckedAccess | null> {
  if (process.env.SPLITWISER_DIRECT_READS === "1") return null;
  const answer = await ask((redis) => Promise.all([
    redis.zscore(key("revision", spaceId), "latest"),
    redis.get<CheckedAccess>(key(`access:${accountId}`, spaceId)),
  ]));
  if (!answer) return null;
  const [latest, access] = answer;
  return access && latest !== null && Number(latest) === access.revision && access.session.accountId === accountId && (access.session.spaceId ?? FIRST_SPACE) === spaceId ? access : null;
}

/** Call after reading or saving the ledger for this account. */
export async function recordAccess(envelope: WorkspaceEnvelopeV3, session: SessionProfile): Promise<CheckedAccess> {
  const access = accessFor(envelope, session);
  await ask((redis) => Promise.all([
    // GT: the number only ever goes up, so a slow reader cannot hide a newer save.
    redis.zadd(key("revision", session.spaceId), { gt: true }, { score: envelope.revision, member: "latest" }),
    redis.set(key(`access:${session.accountId}`, session.spaceId), access, { ex: ACCESS_SECONDS }),
  ]));
  return access;
}

/**
 * Call before a save. If the server stops halfway, phones read the ledger once
 * more than they needed to, rather than being told that nothing changed.
 */
export async function announceRevision(revision: number, spaceId?: string): Promise<void> {
  await ask((redis) => Promise.all([
    redis.zadd(key("revision", spaceId), { gt: true }, { score: revision, member: "latest" }),
    redis.expire(key("revision", spaceId), REVISION_SECONDS),
  ]));
}

/**
 * The free plan locks all storage for 30 days after 2,000 writes in 30 days.
 * Backups stop first, then photos, so that costs can still be saved.
 */
const WRITE_LIMITS = { backup: 1_400, photo: 1_700, ledger: 1_900 };

/** One member can use a part of the allowance, never enough to pause saving for everyone. */
const MEMBER_WRITES_A_DAY = 150;
const MEMBER_WRITES_A_MONTH = 600;
/** Photos and backups share one allowance, so a later space can only use a small part of it. */
const SPACE_WRITES_A_DAY = 40;
const SPACE_WRITES_A_MONTH = 120;

async function spendOwn(name: string, count: number, now: number, day: number, month: number): Promise<boolean> {
  const allowed = await ask(async (redis) => {
    const [today, lately] = await Promise.all([redis.zcount(name, now - DAY_MS, "+inf"), redis.zcount(name, now - 30 * DAY_MS, "+inf")]);
    if (today + count > day || lately + count > month) return false;
    await Promise.all([
      redis.zremrangebyscore(name, 0, now - 30 * DAY_MS),
      ...Array.from({ length: count }, () => redis.zadd(name, { score: now, member: crypto.randomUUID() })),
    ]);
    return true;
  });
  return allowed ?? true;
}

/** Counts a member's own storage writes. False when they have to wait. */
export const spendMemberWrites = (accountId: string, count = 1, now = Date.now()) =>
  spendOwn(key(`writes:${accountId}`), count, now, MEMBER_WRITES_A_DAY, MEMBER_WRITES_A_MONTH);

/** Counts a later space's photos and backups, its owner's included. False when they have to wait. */
export const spendSpaceWrites = async (spaceId: string | undefined, count = 1, now = Date.now()) =>
  !spaceId || spaceId === FIRST_SPACE || spendOwn(key("writes", spaceId), count, now, SPACE_WRITES_A_DAY, SPACE_WRITES_A_MONTH);

/** Counts storage writes over the last 30 days. False when this kind has to wait. */
export async function spendWrites(kind: keyof typeof WRITE_LIMITS, count = 1, now = Date.now()): Promise<boolean> {
  const allowed = await ask(async (redis) => {
    const used = await redis.zcount(key("writes"), now - 30 * DAY_MS, "+inf");
    if (used + count > WRITE_LIMITS[kind]) return false;
    await Promise.all([
      redis.zremrangebyscore(key("writes"), 0, now - 30 * DAY_MS),
      ...Array.from({ length: count }, () => redis.zadd(key("writes"), { score: now, member: crypto.randomUUID() })),
    ]);
    return true;
  });
  if (allowed === false) console.warn(`Storage writes are close to the free limit, so this ${kind} was not saved.`);
  return allowed ?? true;
}
