import type { Pool } from "pg";
import { FIRST_SPACE } from "../../src/space.js";
import type { AccountRole, MutationCommand, WorkspaceEnvelopeV3 } from "../../src/types.js";
import { HttpError } from "./http.js";

export type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/** What a save did, for the history. */
export type LedgerChange = { kind: string; personId: string; at: number; command?: MutationCommand };

/** Someone else saved first: read again and retry. */
export class LedgerChangedError extends Error {}

/** Off unless it is asked for by name, so adding a database cannot move the ledger by itself. */
export const usesDatabase = () => process.env.LEDGER_STORE?.trim() === "postgres";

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
  const { rows } = await (query ?? await connected())("select envelope from fairshare.spaces where id = $1", [spaceId]);
  return rows[0]?.envelope ?? null;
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
  let saved: unknown;
  try {
    const { rows } = await save("select fairshare.save($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) as saved", [
      spaceId, previousRevision, envelope.revision, JSON.stringify(envelope), JSON.stringify(envelope.accountLinks), envelope.receiptUsageBytes,
      change.command?.id ?? null, change.kind, change.personId, change.at, JSON.stringify(change.command ?? (previousRevision === null ? envelope : {})), name,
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
