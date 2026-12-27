import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { Pool } from "pg";
import { FIRST_SPACE } from "../../src/space.js";
import type { AccountRole, AppLimits, MutationCommand, WorkspaceEnvelopeV3 } from "../../src/types.js";
import { HttpError } from "./http.js";

export type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/** What a save did, for the history. */
export type LedgerChange = { kind: string; personId: string; at: number; command?: MutationCommand; /** The fingerprint of the invitation being accepted. */ invitation?: string; /** This person may start a space before they are open to everyone. */ early?: boolean };

/** Someone else saved first: read again and retry. */
export class LedgerChangedError extends Error {}

/** Off unless it is asked for by name, so adding a database cannot move the ledger by itself. */
export const usesDatabase = () => process.env.LEDGER_STORE?.trim() === "postgres";

/** How a ledger is kept: a seventh of its size, because the free plan limits what the database may send. */
export const pack = async (json: string) => (await promisify(gzip)(json)).toString("base64");
export const unpack = async (packed: string): Promise<unknown> => JSON.parse((await promisify(gunzip)(Buffer.from(packed, "base64"))).toString("utf8"));

let pool: Pool | undefined;

async function connected(): Promise<Query> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new HttpError(503, "Private financial storage is not configured.");
  if (!pool) {
    // Loaded only here, so the app does not pay for it while the ledger is a file.
    const [{ Pool }, { attachDatabasePool }] = await Promise.all([import("pg"), import("@vercel/functions")]);
    pool ??= new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5_000, query_timeout: 10_000, idleTimeoutMillis: 5_000 });
    pool.on("error", (error) => console.error("A database connection was lost.", error.message));
    attachDatabasePool(pool);
  }
  const ready = pool;
  return (sql, values) => ready.query(sql, values);
}

export async function readLedger(spaceId: string = FIRST_SPACE, query?: Query): Promise<unknown> {
  const { rows } = await (query ?? await connected())("select packed from fairshare.spaces where id = $1", [spaceId]);
  return rows[0] ? unpack(String(rows[0].packed)) : null;
}

/** The spaces this account can open. The first is the one the app opens by itself. */
export async function spacesOf(accountId: string, query?: Query): Promise<Array<{ id: string; name: string; role: AccountRole }>> {
  const { rows } = await (query ?? await connected())(
    `select s.id, s.name, m.role from fairshare.members m join fairshare.spaces s on s.id = m.space_id
     where m.account_id = $1 and m.status = 'active' order by s.id <> 'first', m.linked_at, s.id`,
    [accountId],
  );
  return rows as Array<{ id: string; name: string; role: AccountRole }>;
}

/** What the database says when a limit is reached. Its words are written for people. */
const REFUSALS: Record<string, [status: number, code?: "invalid"]> = { FS413: [413, "invalid"], FS409: [409, "invalid"], FS503: [503] };

/** The ledger, its members and its history change together or not at all. `previousRevision` is null for a new space. */
export async function saveLedger(envelope: WorkspaceEnvelopeV3, previousRevision: number | null, change: LedgerChange, spaceId: string = FIRST_SPACE, query?: Query, name = "FairShare"): Promise<void> {
  const save = query ?? await connected();
  const json = JSON.stringify(envelope);
  let saved: unknown;
  try {
    const { rows } = await save("select fairshare.save($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) as saved", [
      spaceId, previousRevision, envelope.revision, await pack(json), Buffer.byteLength(json), JSON.stringify(envelope.accountLinks), envelope.receiptUsageBytes,
      change.command?.id ?? null, change.kind, change.personId, change.at, JSON.stringify(change.command ?? (previousRevision === null ? envelope : {})), name, change.invitation ?? null, change.early ?? false,
    ]);
    saved = rows[0]?.saved;
  } catch (error) {
    const refusal = REFUSALS[(error as { code?: string }).code ?? ""];
    if (refusal) throw new HttpError(refusal[0], (error as Error).message, refusal[1]);
    throw error;
  }
  if (saved !== true) throw new LedgerChangedError("The ledger changed first.");
}

/** Its ledger, members and history go at once. False unless this account owns it. */
export async function deleteLedger(spaceId: string, accountId: string, query?: Query): Promise<boolean> {
  const { rows } = await (query ?? await connected())("select fairshare.delete_space($1, $2) as deleted", [spaceId, accountId]);
  return rows[0]?.deleted === true;
}

/** Deleted spaces whose photos and chat are not confirmed gone. */
export async function unclearedSpaces(query?: Query): Promise<string[]> {
  const { rows } = await (query ?? await connected())("select id from fairshare.deleted_spaces where cleared_at is null order by deleted_at");
  return rows.map((row) => String(row.id));
}

export async function markCleared(spaceId: string, query?: Query): Promise<void> {
  await (query ?? await connected())("update fairshare.deleted_spaces set cleared_at = now() where id = $1", [spaceId]);
}

export async function renameLedger(spaceId: string, name: string, query?: Query): Promise<void> {
  await (query ?? await connected())("update fairshare.spaces set name = $2 where id = $1", [spaceId, name]);
}

/** Replaces any earlier invitation for the same person. */
export async function saveInvitation(spaceId: string, personId: string, fingerprint: string, days: number, query?: Query): Promise<string> {
  const { rows } = await (query ?? await connected())(
    `insert into fairshare.invitations (space_id, person_id, fingerprint, expires_at) values ($1, $2, $3, now() + make_interval(days => $4))
     on conflict (space_id, person_id) do update set fingerprint = excluded.fingerprint, expires_at = excluded.expires_at returning expires_at`,
    [spaceId, personId, fingerprint, days],
  );
  return new Date(rows[0].expires_at as string).toISOString();
}

export async function invitationsOf(spaceId: string, query?: Query): Promise<Array<{ personId: string; expiresAt: string }>> {
  const { rows } = await (query ?? await connected())("select person_id, expires_at from fairshare.invitations where space_id = $1 and expires_at > now()", [spaceId]);
  return rows.map((row) => ({ personId: String(row.person_id), expiresAt: new Date(row.expires_at as string).toISOString() }));
}

/** Who an invitation is for, while it still works. */
export async function findInvitation(fingerprint: string, query?: Query): Promise<{ spaceId: string; spaceName: string; personId: string } | null> {
  const { rows } = await (query ?? await connected())(
    "select i.space_id, s.name, i.person_id from fairshare.invitations i join fairshare.spaces s on s.id = i.space_id where i.fingerprint = $1 and i.expires_at > now()",
    [fingerprint],
  );
  return rows[0] ? { spaceId: String(rows[0].space_id), spaceName: String(rows[0].name), personId: String(rows[0].person_id) } : null;
}

export async function cancelInvitation(spaceId: string, personId: string, query?: Query): Promise<void> {
  await (query ?? await connected())("delete from fairshare.invitations where space_id = $1 and person_id = $2", [spaceId, personId]);
}

export async function appLimits(query?: Query): Promise<AppLimits> {
  const { rows } = await (query ?? await connected())(
    `select max_accounts, max_spaces, new_spaces_open, early_emails,
       (select count(distinct account_id)::int from fairshare.members where status = 'active') as accounts, (select count(*)::int from fairshare.spaces) as spaces
     from fairshare.settings`,
  );
  const row = rows[0] as { max_accounts: number; max_spaces: number; new_spaces_open: boolean; early_emails: string[]; accounts: number; spaces: number };
  return { accounts: row.accounts, maxAccounts: row.max_accounts, spaces: row.spaces, maxSpaces: row.max_spaces, open: row.new_spaces_open, earlyEmails: row.early_emails };
}

export async function setAppLimits(open: boolean, earlyEmails: string[], query?: Query): Promise<void> {
  await (query ?? await connected())("update fairshare.settings set new_spaces_open = $1, early_emails = $2", [open, earlyEmails]);
}
