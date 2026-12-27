// @vitest-environment node
// Rehearses moving a whole ledger into Postgres and compares every balance.
// LEDGER_COPY=<a downloaded backup> npx vitest run src/ledgerRehearsal.test.ts uses a real ledger.
// Only fingerprints are compared, so a failure never prints anyone's costs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { authorizedSnapshot, sessionFor } from "../api/_lib/authorization";
import type { Query } from "../api/_lib/ledgerDatabase";
import { applyMutationCommand, readWorkspace } from "../api/_lib/workspace";
// @ts-expect-error A plain script, without types.
import { run } from "../scripts/ledger-database.mjs";
// @ts-expect-error A plain script, without types.
import { preservationManifest } from "../scripts/migrate-workspace-v3.mjs";
import { applyFinancialMutation, changeIdOf } from "./domain";
import { seedState } from "./seed";
import type { AppState, FinancialMutation, MutationCommand, WorkspaceEnvelopeV3 } from "./types";
import { buildLedger, buildLedgersByCurrency, debtsByGroup, rawDebts, simplifyDebts } from "./utils/balances";

const blob = await vi.hoisted(async () => (await import("./testing/blobFake")).createLedgerFake());
vi.mock("@vercel/blob", () => blob.module);
vi.mock("../api/_lib/auth.js", () => ({ clerkClient: () => ({ users: {} }) }));

const PORT = 54_831;
const NOW = Date.UTC(2030, 5, 1, 12);
const account = (personId: string) => `rehearsal-${personId}`;
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let database: PGlite;
let server: PGLiteSocketServer;
let client: InstanceType<typeof pg.Client>;
const query: Query = (sql, values) => client.query(sql, values);
const tool = (command: string, options = {}) => run(command, { query, store: blob.module, token: "synthetic", ...options });

/** Downloaded copies leave sign-in links out, so everyone gets a made-up one. */
function startingLedger(): WorkspaceEnvelopeV3 {
  const path = process.env.LEDGER_COPY;
  const saved = path ? JSON.parse(readFileSync(path, "utf8")) as WorkspaceEnvelopeV3 : {
    version: 3, revision: 7, updatedAt: new Date(NOW).toISOString(), ownerPersonId: "me", appliedMutationIds: [], receiptUsageBytes: 0, state: seedState(), accountLinks: [],
  } as WorkspaceEnvelopeV3;
  return { ...saved, accountLinks: saved.state.people.map((person) => ({ accountId: account(person.id), personId: person.id, role: person.id === saved.ownerPersonId ? "owner" : "member", status: "active", linkedAt: 1 })) };
}

const print = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "none").digest("hex").slice(0, 16);
const balances = (state: AppState): Record<string, unknown> => ({
  repayments: debtsByGroup(state),
  betweenPeople: [...buildLedgersByCurrency(state)].map(([currency, ledger]) => [currency, rawDebts(ledger)]),
  groups: state.groups.map((group) => { const ledger = buildLedger(state, { groupId: group.id }); return [group.id, rawDebts(ledger), simplifyDebts(ledger)]; }),
});

/** One fingerprint for each thing anyone could notice had changed. */
function fingerprints(envelope: WorkspaceEnvelopeV3): Record<string, string> {
  return {
    everything: print(envelope),
    totals: print(preservationManifest(envelope.state)),
    ...Object.fromEntries(Object.entries(balances(envelope.state)).map(([name, value]) => [name, print(value)])),
    ...Object.fromEntries(envelope.state.people.map((person, index) => {
      const { state } = authorizedSnapshot(envelope, sessionFor(envelope, account(person.id)));
      return [`person ${index + 1} sees`, print([state, balances(state)])];
    })),
  };
}

/** Everyday changes in every open group: a cost, an edit, a repayment and a removal. */
async function useTheApp(start: WorkspaceEnvelopeV3) {
  const owner = account(start.ownerPersonId);
  let step = 0;
  const save = async (mutation: FinancialMutation, by = owner) => {
    const { envelope } = await readWorkspace();
    const basedOnChangeId = changeIdOf(envelope.state, mutation);
    step += 1;
    const command = { id: `rehearsal-change-${step}`, baseRevision: envelope.revision, createdAt: NOW, mutation, ...(basedOnChangeId && { basedOnChangeId }) } as MutationCommand;
    await applyMutationCommand(by, copy(command));
  };
  for (const [index, group] of start.state.groups.filter((item) => item.status !== "closed" && item.memberIds.length > 1).entries()) {
    const [payer, other] = group.memberIds;
    const expense = (id: string, amount: number) => ({
      id: `rehearsal-${index}-${id}`, description: "Rehearsal", amount, category: "food", date: "2030-06-01", groupId: group.id, splitMethod: "exact",
      splits: [{ personId: payer, owes: Math.ceil(amount / 3), paid: amount }, { personId: other, owes: amount - Math.ceil(amount / 3), paid: 0 }], createdAt: NOW, createdBy: payer,
    });
    await save({ type: "addExpense", expense: expense("kept", 1_001) } as FinancialMutation, account(payer));
    await save({ type: "addExpense", expense: expense("gone", 777) } as FinancialMutation, account(other));
    await save({ type: "updateExpense", expense: expense("kept", 2_003) } as FinancialMutation, account(payer));
    await save({ type: "addSettlement", settlement: { id: `rehearsal-${index}-paid`, fromId: other, toId: payer, amount: 333, date: "2030-06-01", groupId: group.id, createdAt: NOW } } as FinancialMutation, account(other));
    await save({ type: "deleteExpense", expenseId: `rehearsal-${index}-gone` } as FinancialMutation, account(other));
  }
  return step;
}

beforeAll(async () => {
  // Only the clock is fixed, so both runs record the same times.
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  database = await PGlite.create();
  server = new PGLiteSocketServer({ db: database, port: PORT, host: "127.0.0.1", maxConnections: 5 });
  await server.start();
  const connectionString = `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;
  vi.stubEnv("DATABASE_URL", connectionString);
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "synthetic");
  vi.stubEnv("LEDGER_PAUSED", "");
  client = new pg.Client({ connectionString });
  await client.connect();
});
afterAll(async () => {
  await client.end();
  await server.stop();
  await database.close();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("moves a whole ledger, keeps every balance while it is used, and moves it back", { timeout: 60_000 }, async () => {
  const start = startingLedger();
  const before = fingerprints(start);

  // What the same changes give today, saved to the file.
  vi.stubEnv("LEDGER_STORE", "");
  blob.memory.envelope = copy(start);
  const changes = await useTheApp(start);
  const usedFile = fingerprints((await readWorkspace()).envelope);
  expect(changes).toBeGreaterThan(0);
  expect(usedFile.repayments).not.toBe(before.repayments);

  // The move.
  blob.memory.envelope = copy(start);
  await tool("prepare", { write: true });
  expect((await tool("copy", { write: true })).same).toBe(true);
  vi.stubEnv("LEDGER_STORE", "postgres");
  const writes = blob.memory.writes;
  expect(fingerprints((await readWorkspace()).envelope)).toEqual(before);

  // The same changes, saved to the database.
  await useTheApp(start);
  const { envelope: used } = await readWorkspace();
  expect(fingerprints(used)).toEqual(usedFile);
  expect(blob.memory.writes).toBe(writes);

  // The history alone gives the same ledger.
  const { rows } = await query("select person_id, saved_at, detail from fairshare.changes order by revision");
  expect(rows.length).toBe(changes + 1);
  // Everyone has a sign-in here, which saving records on each person.
  const first = (rows[0].detail as WorkspaceEnvelopeV3).state;
  const rebuilt = rows.slice(1).reduce<AppState>((state, row) => {
    const command = row.detail as MutationCommand;
    return applyFinancialMutation(state, command.mutation, row.person_id as string, Number(row.saved_at), command.id);
  }, { ...first, people: first.people.map((person) => ({ ...person, claimed: true })) });
  expect(print(balances(copy(rebuilt)))).toBe(print(balances(used.state)));

  // And back to the file, with everything saved since.
  expect((await tool("back", { write: true })).same).toBe(true);
  vi.stubEnv("LEDGER_STORE", "");
  expect(fingerprints((await readWorkspace()).envelope)).toEqual(usedFile);

  if (process.env.LEDGER_COPY) {
    const report = { ...preservationManifest(start.state).counts, repaymentsCompared: debtsByGroup(start.state).length, changesMade: changes, fingerprintsCompared: Object.keys(before).length, different: 0 };
    process.stdout.write(`\nRehearsed with ${process.env.LEDGER_COPY}\n${JSON.stringify(report, null, 2)}\n`);
  }
});
