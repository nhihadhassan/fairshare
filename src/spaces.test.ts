// @vitest-environment node
// Two unrelated ledgers, driven through the real server functions and a database.
// The built-in one answers one connection at a time. To test people arriving at
// the same moment, set TEST_DATABASE_URL to an empty Postgres on this machine:
// its "fairshare" schema is erased.
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Query } from "../api/_lib/ledgerDatabase";
import { seedState } from "./seed";
import { receiptPath, SPACE_HEADER } from "./space";
import type { AuthorizedSnapshot, MutationCommand, SocialItem, WorkspaceEnvelopeV3 } from "./types";

const blob = await vi.hoisted(async () => (await import("./testing/blobFake")).createLedgerFake());
const redis = await vi.hoisted(async () => (await import("./testing/redisFake")).createRedisFake());
const auth = vi.hoisted(() => ({ account: "", signedOut: [] as string[], deleted: [] as string[], invitations: 0, emails: {} as Record<string, string[]>, asked: 0 }));
vi.mock("@vercel/blob", () => blob.module);
vi.mock("@vercel/blob/client", () => ({
  handleUpload: async ({ body, onBeforeGenerateToken }: { body: { payload: { pathname: string; clientPayload: string } }; onBeforeGenerateToken: (path: string, payload: string) => Promise<unknown> }) => {
    await onBeforeGenerateToken(body.payload.pathname, body.payload.clientPayload);
    return { clientToken: "allowed" };
  },
}));
vi.mock("@upstash/redis", () => redis.module);
vi.mock("../api/_lib/auth.js", () => ({
  requireAccountId: async () => auth.account,
  signOutEverywhere: async (id: string) => { auth.signedOut.push(id); },
  accountWithEmail: async () => null,
  accountEmails: async (id: string) => auth.emails[id] ?? [],
  deleteSignIn: async (id: string) => { auth.deleted.push(id); },
  clerkClient: () => ({
    users: { getUser: async () => { auth.asked += 1; return { publicMetadata: {} }; } },
    invitations: { getInvitationList: async () => { auth.invitations += 1; return { data: [{ id: "invite-1", emailAddress: "someone@example.test", publicMetadata: { splitwiserPersonId: "person-jules" } }] }; } },
  }),
}));

const { createSpace, deleteSpace } = await import("../api/_lib/spaces.js");
const { readWorkspace } = await import("../api/_lib/workspace.js");
const { pack, saveLedger, spacesOf } = await import("../api/_lib/ledgerDatabase.js");
// @ts-expect-error A plain script, without types.
const { run } = await import("../scripts/ledger-database.mjs");
type Endpoint = { fetch(request: Request): Promise<Response> };
const endpoints: Record<string, Endpoint> = {
  "state": (await import("../api/state.js")).default,
  "mutations": (await import("../api/mutations.js")).default,
  "social": (await import("../api/social.js")).default,
  "session": (await import("../api/session.js")).default,
  "invitations": (await import("../api/invitations.js")).default,
  "backups": (await import("../api/backups.js")).default,
  "push": (await import("../api/push.js")).default,
  "assist": (await import("../api/assist.js")).default,
  "spaces": (await import("../api/spaces.js")).default,
  "receipts/upload": (await import("../api/receipts/upload.js")).default,
  "receipts/[id]": (await import("../api/receipts/[id].js")).default,
};

const PORT = 54_833;
const NOBODY = "00000000-0000-4000-8000-000000000000";
const ALEX = "account-me"; // Runs the app and owns the first space.
const SAM = "account-sam"; // A member of the first space.
const KIT = "account-kit"; // Owns a second space, and knows nobody in the first.
const real = process.env.TEST_DATABASE_URL;
let database: PGlite | undefined;
let server: PGLiteSocketServer | undefined;
let client: InstanceType<typeof pg.Client>;
const query: Query = (sql, values) => client.query(sql, values);
let second: string;

type Ask = { method?: string; body?: unknown; path?: string; space?: string };
/** Without `space`, the request names none, as an older app does. */
async function ask(account: string, name: string, { method = "GET", body, path = "", space }: Ask = {}) {
  auth.account = account;
  const response = await endpoints[name].fetch(new Request(`https://app.test/api/${name.replace("/[id]", "")}${path}`, {
    method, headers: { ...(space && { [SPACE_HEADER]: space }) }, ...(body !== undefined && { body: JSON.stringify(body) }),
  }));
  return { status: response.status, body: await response.json().catch(() => null) as Record<string, never> };
}
const open = async (account: string, space?: string) => (await ask(account, "state", { space })).body as unknown as AuthorizedSnapshot;
let step = 0;
const change = (mutation: unknown, extra = {}): MutationCommand => ({ id: `change-${step += 1}-abcdefgh`, baseRevision: 0, createdAt: step, mutation, ...extra } as MutationCommand);
const send = (account: string, mutation: unknown, space?: string) => ask(account, "mutations", { method: "POST", body: change(mutation), space });
// The same IDs as the first space uses, as someone up to no good would choose.
const group = { id: "group-coast", name: "Kit's trip", type: "trip", memberIds: ["me", "person-sam"], createdAt: 1, simplifyDebts: true };
const cost = (id: string, receipt?: unknown) => ({ type: "addExpense", expense: { id, description: id, amount: 1_000, category: "food", date: "2030-06-01", groupId: "group-coast", splitMethod: "equally", createdAt: 1, createdBy: "me", splits: [{ personId: "me", owes: 500, paid: 1_000 }, { personId: "person-sam", owes: 500, paid: 0 }], ...(receipt ? { receipt } : {}) } });
const photo = (space: string | undefined, account: string, id: string) => ({ id, storagePath: receiptPath(space, account, id), fileName: "r.webp", mimeType: "image/webp", sizeBytes: 1, width: 10, height: 10, createdAt: 1, createdBy: "me" });
const say = (account: string, body: string, space?: string) => ask(account, "social", { method: "POST", body: { action: "create", groupId: "group-coast", scope: "group", body }, space });
const setting = (sql: string) => query(`update fairshare.settings set ${sql}`);
const ledgers = async () => (await query("select id, revision, packed as ledger from fairshare.spaces order by id")).rows;

beforeAll(async () => {
  if (real && !["127.0.0.1", "localhost"].includes(new URL(real).hostname)) throw new Error("TEST_DATABASE_URL must be on this machine: the tests erase it.");
  if (!real) {
    database = await PGlite.create();
    server = new PGLiteSocketServer({ db: database, port: PORT, host: "127.0.0.1", maxConnections: 5 });
    await server.start();
  }
  const connectionString = real ?? `postgres://postgres:postgres@127.0.0.1:${PORT}/postgres`;
  for (const [name, value] of Object.entries({
    DATABASE_URL: connectionString, BLOB_READ_WRITE_TOKEN: "synthetic", LEDGER_PAUSED: "", KV_REST_API_URL: "https://redis.test", KV_REST_API_TOKEN: "synthetic",
    SPLITWISER_OWNER_USER_ID: ALEX, GEMINI_API_KEY: "synthetic", VAPID_PUBLIC_KEY: "public", VAPID_PRIVATE_KEY: "private",
  })) vi.stubEnv(name, value);
  client = new pg.Client({ connectionString });
  await client.connect();
});
afterAll(async () => {
  await client.end();
  await server?.stop();
  await database?.close();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  auth.signedOut = [];
  auth.deleted = [];
  auth.emails = {};
  auth.invitations = 0;
  redis.memory.values.clear();
  redis.memory.trouble = null;
  blob.memory.files.clear();
  blob.memory.etag = "etag-1";
  blob.memory.writes = 0;
  blob.memory.envelope = {
    version: 3, revision: 7, updatedAt: new Date().toISOString(), ownerPersonId: "me", appliedMutationIds: [], receiptUsageBytes: 0, state: seedState(),
    accountLinks: [{ accountId: ALEX, personId: "me", role: "owner", status: "active", linkedAt: 1 }, { accountId: SAM, personId: "person-sam", role: "member", status: "active", linkedAt: 1 }],
  } as WorkspaceEnvelopeV3;
  await query("drop schema if exists fairshare cascade");
  const tool = { query, store: blob.module, token: "synthetic", write: true };
  await run("prepare", tool);
  await run("copy", tool);
  vi.stubEnv("LEDGER_STORE", "postgres");
  await setting("new_spaces_open = true");
  second = await createSpace(KIT, "Kit's space", "Kit");
  expect(await send(KIT, { type: "addPerson", person: { id: "person-sam", name: "Not Sam", color: "#123456" } }, second)).toMatchObject({ status: 200 });
  expect(await send(KIT, { type: "addGroup", group }, second)).toMatchObject({ status: 200 });
});

describe("two unrelated spaces", () => {
  it("open their own ledger, whichever way they are asked for", async () => {
    const mine = await open(KIT);
    expect(mine.session).toMatchObject({ spaceId: second, role: "owner", displayName: "Kit" });
    expect(mine.state.groups.map((item) => item.name)).toEqual(["Kit's trip"]);
    expect(await open(KIT, second)).toEqual(mine);
    const first = await open(ALEX);
    expect(first.session.spaceId).toBeUndefined();
    expect(await open(ALEX, "first")).toEqual(first);
    expect(JSON.stringify(first)).not.toContain("Kit");
  });

  it("refuse every request from the other side, and nothing changes", async () => {
    blob.memory.files.set(receiptPath(second, KIT, "photo-0001"), { body: "kits photo", uploadedAt: new Date() });
    expect((await send(KIT, cost("kits-dinner", photo(second, KIT, "photo-0001")), second)).status).toBe(200);
    blob.memory.files.set(receiptPath("first", ALEX, "photo-0002"), { body: "alexs photo", uploadedAt: new Date() });
    expect((await send(ALEX, cost("alexs-dinner", photo("first", ALEX, "photo-0002")))).status).toBe(200);
    const message = (await say(KIT, "from Kit", second)).body as unknown as SocialItem;
    const theirs = (await say(ALEX, "from Alex")).body as unknown as SocialItem;
    const before = await ledgers();
    const files = [...blob.memory.files.keys()];

    const attempts = (messageId: string, photoId: string): Array<[string, Ask]> => [
      ["state", {}],
      ["state", { path: "?since=3" }],
      ["session", {}],
      ["session", { method: "POST", body: { signOut: "me" } }],
      ["mutations", { method: "POST", body: change(cost("intruder")) }],
      ["mutations", { method: "POST", body: change({ type: "deleteGroup", groupId: "group-coast" }) }],
      ["social", { path: "?all=1" }],
      ["social", { path: "?summary=1" }],
      ["social", { path: "?groupId=group-coast" }],
      ["social", { method: "POST", body: { action: "create", groupId: "group-coast", scope: "group", body: "hello" } }],
      ["social", { method: "POST", body: { action: "read", groupId: "group-coast", cursor: 1 } }],
      ["social", { method: "POST", body: { action: "react", id: messageId, emoji: "👍" } }],
      ["social", { method: "PATCH", body: { id: messageId, body: "changed" } }],
      ["social", { method: "DELETE", body: { id: messageId } }],
      ["invitations", {}],
      ["invitations", { method: "POST", body: { email: "a@example.test", personId: "person-sam" } }],
      ["invitations", { method: "DELETE", body: { personId: "person-sam" } }],
      ["invitations", { method: "DELETE", body: { id: "invite-1" } }],
      ["backups", {}],
      ["backups", { path: "?copy=now" }],
      ["backups", { path: "?copy=1" }],
      ["push", {}],
      ...["leave", "invitations", "rename", "invite", "cancelInvitation"].map((action): [string, Ask] => ["spaces", { method: "POST", body: { action, name: "Mine now", personId: "person-sam" } }]),
      ["assist", { method: "POST", body: { question: "receipt", image: Buffer.from([0xff, 0xd8, 0xff, 0]).toString("base64") } }],
      ["receipts/[id]", { path: `/${photoId}` }],
      ["receipts/upload", { method: "POST", body: { type: "blob.generate-client-token", payload: { pathname: receiptPath(second, ALEX, "photo-0009"), clientPayload: JSON.stringify({ receiptId: "photo-0009" }) } } }],
    ];
    // Alex runs the app, Sam is only a member, and each has a ledger already open.
    for (const account of [ALEX, SAM]) {
      await open(account);
      for (const [name, request] of attempts(message.id, "photo-0001")) {
        expect([account, name, request.method ?? request.path, (await ask(account, name, { ...request, space: second })).status]).toEqual([account, name, request.method ?? request.path, 403]);
      }
    }
    // Kit asks for the first, by name and as an older app would.
    for (const space of ["first", undefined]) {
      for (const [name, request] of attempts(theirs.id, "photo-0002").filter(([name]) => space || !["state", "push"].includes(name))) {
        expect([name, request.method ?? request.path, (await ask(KIT, name, { ...request, space })).status]).toEqual([name, request.method ?? request.path, 403]);
      }
    }
    expect(await ledgers()).toEqual(before);
    expect([...blob.memory.files.keys()]).toEqual(files);
    expect(auth.signedOut).toEqual([]);
    expect(auth.invitations).toBe(0);
  });

  it("never show one owner the invitations of another", async () => {
    expect((await ask(ALEX, "invitations")).body).toMatchObject({ invitations: [{ id: "invite-1" }] });
    auth.invitations = 0;
    expect((await ask(KIT, "invitations", { space: second })).body).toEqual({ invitations: [] });
    expect((await ask(KIT, "invitations", { method: "DELETE", body: { id: "invite-1" }, space: second })).status).toBe(404);
    expect((await ask(KIT, "invitations", { method: "POST", body: { email: "a@example.test", personId: "person-sam" }, space: second })).status).toBe(409);
    expect(auth.invitations).toBe(0);
  });

  it("give the same answer for a space that does not exist, and refuse a made-up name", async () => {
    const theirs = await ask(ALEX, "state", { space: second });
    expect(await ask(ALEX, "state", { space: NOBODY })).toEqual(theirs);
    for (const space of ["../first", "FIRST", `${second}/x`, second.toUpperCase()]) expect((await ask(KIT, "state", { space })).status).toBe(400);
  });

  it("keep chat apart even when their groups have the same ID", async () => {
    await say(ALEX, "from Alex");
    const message = (await say(KIT, "from Kit", second)).body as unknown as SocialItem;
    const words = async (account: string, space?: string) => ((await ask(account, "social", { path: "?groupId=group-coast", space })).body as unknown as { items: SocialItem[] }).items.map((item) => item.body);
    expect(await words(ALEX)).toEqual(["from Alex"]);
    expect(await words(KIT, second)).toEqual(["from Kit"]);
    // Knowing a message's ID is no help from inside another space.
    expect((await ask(ALEX, "social", { method: "PATCH", body: { id: message.id, body: "changed" } })).status).toBe(404);
    expect((await ask(ALEX, "social", { path: "?summary=1" })).body).toMatchObject({ totalUnread: 0 });
  });

  it("keep photos and backups apart", async () => {
    const upload = (account: string, space: string | undefined, path: string) => ask(account, "receipts/upload", { method: "POST", space, body: { type: "blob.generate-client-token", payload: { pathname: path, clientPayload: JSON.stringify({ groupId: "group-coast", receiptId: "photo-0003" }) } } });
    expect((await upload(KIT, second, receiptPath(second, KIT, "photo-0003"))).status).toBe(200);
    expect((await upload(KIT, second, receiptPath("first", KIT, "photo-0003"))).status).toBe(400);
    // A photo stored in one space can't be put on a cost in another.
    blob.memory.files.set(receiptPath("first", KIT, "photo-0004"), { body: "x", uploadedAt: new Date() });
    expect((await send(KIT, cost("borrowed", photo("first", KIT, "photo-0004")), second)).status).toBe(400);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3_600_000 });
    try {
      await send(KIT, cost("kits-next-day"), second);
      await send(ALEX, cost("alexs-next-day"));
    } finally {
      vi.useRealTimers();
    }
    const kept = [...blob.memory.files.keys()].filter((path) => path.includes("backups"));
    expect(kept).toHaveLength(2);
    expect(kept.some((path) => path.startsWith(`private/spaces/${second}/backups/day-`))).toBe(true);
    const listed = (await ask(KIT, "backups", { space: second })).body as unknown as { backups: Array<{ slot: number }> };
    expect(listed.backups).toHaveLength(1);
    const copy = JSON.stringify((await ask(KIT, "backups", { space: second, path: `?copy=${listed.backups[0].slot}` })).body);
    expect(copy).toContain("Kit's trip");
    expect(copy).not.toContain("account-");
  });

  it("never let a change meant for one land in another", async () => {
    // Kit also joins the first space. An older app never says which space it means, and it only knows the first.
    const { envelope } = await readWorkspace();
    await saveLedger({ ...envelope, revision: 8, accountLinks: [...envelope.accountLinks, { accountId: KIT, personId: "person-jules", role: "member", status: "active", linkedAt: 5 }] }, 7, { kind: "connectAccount", personId: "person-jules", at: 1 });
    expect((await spacesOf(KIT)).map((space) => space.id)).toEqual(["first", second]);
    const before = (await ledgers()).find((row) => row.id === second);
    await send(KIT, { type: "setPayPal", name: "kitpays" });
    expect((await ledgers()).find((row) => row.id === second)).toEqual(before);
    expect((await open(KIT, "first")).state.people.find((person) => person.id === "person-jules")?.payPal).toBe("kitpays");
    expect((await open(KIT, second)).state.people.find((person) => person.id === "me")?.payPal).toBeUndefined();

    // One owner can't sign someone out of another's space, only end their access to this one.
    expect((await ask(ALEX, "session", { method: "POST", body: { signOut: "person-jules" } })).status).toBe(403);
    expect((await ask(ALEX, "invitations", { method: "DELETE", body: { personId: "person-jules" } })).status).toBe(200);
    expect(auth.signedOut).toEqual([]);
    expect((await ask(KIT, "state", { space: "first" })).status).toBe(403);
    expect((await open(KIT)).session.spaceId).toBe(second);
  });

  it("keep reading with Google to the first space", async () => {
    expect((await open(ALEX)).session.capabilities.readPictures).toBe(true);
    expect((await open(KIT)).session.capabilities.readPictures).toBeUndefined();
    const picture = { question: "receipt", image: Buffer.from([0xff, 0xd8, 0xff, 0]).toString("base64") };
    expect((await ask(KIT, "assist", { method: "POST", body: picture, space: second })).status).toBe(403);
  });
});

describe("limits, for owners too", () => {
  it("stop a ledger that is full, but never making it smaller", async () => {
    await send(KIT, cost("small"), second);
    await query("update fairshare.spaces set max_ledger_bytes = ledger_bytes where id = $1", [second]);
    expect(await send(KIT, cost("one-more"), second)).toMatchObject({ status: 413, body: { code: "invalid", error: expect.stringContaining("full") } });
    const { expenses } = (await open(KIT)).state;
    const without = await ask(KIT, "mutations", { method: "POST", space: second, body: change({ type: "deleteExpense", expenseId: "small" }, { basedOnChangeId: expenses[0].lastChangeId ?? "none" }) });
    expect(without.status).toBe(200);
  });

  it("hold back too many saves in a day without losing the change", async () => {
    await query("update fairshare.spaces set max_saves_day = 3 where id = $1", [second]);
    const refused = await send(KIT, cost("too-soon"), second);
    // 503 keeps it queued on the phone; a 4xx would hold it for a decision.
    expect(refused).toMatchObject({ status: 503, body: { error: expect.stringContaining("safe on this device") } });
    expect((await send(ALEX, cost("unaffected"))).status).toBe(200);
  });

  it("stop at the history and photo limits", async () => {
    await query("update fairshare.spaces set max_history_bytes = history_bytes + 10 where id = $1", [second]);
    expect((await send(KIT, cost("history"), second)).status).toBe(413);
    await query("update fairshare.spaces set max_history_bytes = 10000000, max_photo_bytes = 3 where id = $1", [second]);
    blob.memory.files.set(receiptPath(second, KIT, "photo-0005"), { body: "four", uploadedAt: new Date() });
    expect((await send(KIT, cost("photo", photo(second, KIT, "photo-0005")), second)).status).toBe(413);
    expect((await send(KIT, cost("no-photo"), second)).status).toBe(200);
  });

  it("refuse one account too many", async () => {
    await setting("max_accounts = 4");
    const results = await Promise.allSettled(["a", "b", "c"].map((name) => createSpace(`account-${name}`, "Space", name)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ status: 409, message: expect.stringContaining("no room") });
    expect((await query("select count(*)::int as n from fairshare.spaces")).rows[0].n).toBe(3);
  });

  it.runIf(real)("give the last place to one of two people who arrive at the same moment", async () => {
    await setting("max_accounts = 4");
    const other = new pg.Client({ connectionString: real });
    await other.connect();
    const join = (by: Query, account: string) => saveLedger({
      version: 3, revision: 1, updatedAt: "", ownerPersonId: "me", appliedMutationIds: [], receiptUsageBytes: 0, state: seedState(),
      accountLinks: [{ accountId: account, personId: "me", role: "owner", status: "active", linkedAt: 1 }],
    }, null, { kind: "start", personId: "me", at: 1 }, crypto.randomUUID(), by, "Space");
    try {
      await query("begin");
      await join(query, "account-a");
      // The first has not finished, so the second cannot see them yet.
      const late = join((sql, values) => other.query(sql, values), "account-b").then(() => "let in", (error: Error) => error.message);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      await query("commit");
      expect(await late).toContain("no room");
    } finally {
      await other.end();
    }
  });

  it("refuse new spaces while they are closed, when all are taken, and past each person's share", async () => {
    await setting("new_spaces_open = false");
    await expect(createSpace(KIT, "Another", "Kit")).rejects.toMatchObject({ status: 409 });
    await setting("new_spaces_open = true, max_spaces = 2");
    await expect(createSpace(KIT, "Another", "Kit")).rejects.toMatchObject({ status: 409 });
    await setting("max_spaces = 10");
    await createSpace(KIT, "Another", "Kit");
    await expect(createSpace(KIT, "A third", "Kit")).rejects.toMatchObject({ status: 409, message: expect.stringContaining("as many spaces") });
  });

  it("are closed until someone opens them", async () => {
    await query("drop schema fairshare cascade");
    await run("prepare", { query, store: blob.module, token: "synthetic", write: true });
    expect((await query("select new_spaces_open, max_accounts from fairshare.settings")).rows).toEqual([{ new_spaces_open: false, max_accounts: 10 }]);
  });
});

describe("the list of members", () => {
  it("always matches the ledger it was saved with", async () => {
    await ask(ALEX, "invitations", { method: "DELETE", body: { personId: "person-sam" } });
    const { envelope } = await readWorkspace();
    const { rows } = await query("select account_id, person_id, role, status, linked_at::int from fairshare.members where space_id = 'first' order by account_id");
    expect(rows).toEqual(envelope.accountLinks.map((link) => ({ account_id: link.accountId, person_id: link.personId, role: link.role, status: link.status, linked_at: link.linkedAt })));
    expect(rows.map((row) => row.status)).toEqual(["active", "disabled"]);
  });
});

describe("deleting a space", () => {
  it("removes all of it and nothing else", async () => {
    blob.memory.files.set(receiptPath(second, KIT, "photo-0006"), { body: "x", uploadedAt: new Date() });
    await send(KIT, cost("dinner", photo(second, KIT, "photo-0006")), second);
    await say(KIT, "from Kit", second);
    blob.memory.files.set(receiptPath("first", ALEX, "photo-0007"), { body: "x", uploadedAt: new Date() });
    await say(ALEX, "from Alex");
    await open(KIT, second);
    const first = (await ledgers())[0].id === "first" ? (await ledgers())[0] : (await ledgers())[1];

    for (const account of [ALEX, SAM]) await expect(deleteSpace(account, second)).rejects.toMatchObject({ status: 403 });
    expect(await deleteSpace(KIT, second)).toEqual({ cleared: true });

    expect((await ask(KIT, "state", { space: second })).status).toBe(403);
    for (const table of ["members", "changes"]) expect((await query(`select 1 from fairshare.${table} where space_id = $1`, [second])).rows).toEqual([]);
    expect([...blob.memory.files.keys()]).toEqual([receiptPath("first", ALEX, "photo-0007")]);
    expect([...redis.memory.values.keys()].filter((key) => key.includes(second))).toEqual([`ledger:development:space:${second}:revision`]);
    expect(await ledgers()).toEqual([first]);
    expect(((await ask(ALEX, "social", { path: "?groupId=group-coast" })).body as unknown as { items: unknown[] }).items).toHaveLength(1);
  });

  it("never deletes the first space, and finishes later what it could not clear", async () => {
    await expect(deleteSpace(ALEX, "first")).rejects.toMatchObject({ status: 403 });
    blob.memory.files.set(receiptPath(second, KIT, "photo-0008"), { body: "x", uploadedAt: new Date() });
    await say(KIT, "from Kit", second);
    redis.memory.trouble = "failing";
    expect(await deleteSpace(KIT, second)).toEqual({ cleared: false });
    redis.memory.trouble = null;
    expect((await ask(KIT, "state", { space: second })).status).toBe(403);
    const other = await createSpace(KIT, "Another", "Kit");
    expect(await deleteSpace(KIT, other)).toEqual({ cleared: true });
    expect([...redis.memory.values.keys()].filter((key) => key.startsWith(`social:space:${second}`))).toEqual([]);
    expect((await query("select 1 from fairshare.deleted_spaces where cleared_at is null")).rows).toEqual([]);
  });
});

const spaces = (account: string, body?: unknown, space?: string) => ask(account, "spaces", { method: body ? "POST" : "GET", body, space });
const LEE = "account-lee";
const invite = async (account = KIT, space: string | undefined = second, personId = "person-sam") => (await spaces(account, { action: "invite", personId }, space)).body as unknown as { token: string; expiresAt: string };

describe("someone who is in no space", () => {
  it("is told so without the first ledger being read, and can start one when allowed", async () => {
    // Reading this would fail, so an answer proves that it was not read.
    await query("update fairshare.spaces set packed = 'broken' where id = 'first'");
    expect(await ask(LEE, "state")).toMatchObject({ status: 403, body: { code: "no-space" } });
    expect(await ask(LEE, "state", { space: "first" })).toMatchObject({ status: 403, body: { code: "no-space" } });
    expect((await spaces(LEE)).body).toEqual({ spaces: [], canStart: true });
    const { spaceId } = (await spaces(LEE, { action: "start", name: " Lee's ", yourName: "Lee" })).body as unknown as { spaceId: string };
    expect((await open(LEE)).session).toMatchObject({ spaceId, role: "owner", displayName: "Lee", capabilities: { spaces: true } });
    expect((await spaces(LEE)).body).toMatchObject({ spaces: [{ id: spaceId, name: "Lee's", role: "owner" }] });
  });

  it("can start early only with a confirmed address on the list, and the limits still hold", async () => {
    await setting("new_spaces_open = false");
    expect((await spaces(LEE, { action: "start", name: "Lee's", yourName: "Lee" })).status).toBe(409);
    expect((await spaces(ALEX, { action: "limits", open: false, earlyEmails: [" Lee@Example.test "] })).body).toMatchObject({ limits: { open: false, earlyEmails: ["lee@example.test"], accounts: 3, maxAccounts: 10, spaces: 2 } });
    expect((await spaces(LEE)).body).toEqual({ spaces: [], canStart: false });
    auth.emails[LEE] = ["lee@example.test"];
    await setting("max_accounts = 3");
    expect((await spaces(LEE, { action: "start", name: "Lee's", yourName: "Lee" })).status).toBe(409);
    await setting("max_accounts = 10");
    expect((await spaces(LEE)).body).toMatchObject({ canStart: true });
    expect((await spaces(LEE, { action: "start", name: "Lee's", yourName: "Lee" })).status).toBe(201);
  });

  it("can't open or close sign-ups, or see how full FairShare is", async () => {
    for (const account of [KIT, SAM, LEE]) {
      expect((await spaces(account, { action: "limits", open: true, earlyEmails: [] })).status).toBe(403);
      expect((await spaces(account)).body).not.toHaveProperty("limits");
    }
    expect((await spaces(ALEX, { action: "limits", open: true, earlyEmails: ["nonsense"] })).status).toBe(400);
  });

  it("can't make and delete spaces without end", async () => {
    await query("insert into fairshare.deleted_spaces (id, cleared_at) select gen_random_uuid()::text, now() from generate_series(1, 20)");
    expect((await spaces(LEE, { action: "start", name: "Lee's", yourName: "Lee" })).status).toBe(409);
  });
});

describe("invitation links", () => {
  it("show what they are for, need accepting, and work once", async () => {
    const { token, expiresAt } = await invite();
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    // Looking changes nothing.
    expect((await spaces(LEE, { action: "look", token })).body).toEqual({ spaceName: "Kit's space", ownerName: "Kit", personName: "Not Sam" });
    expect((await ask(LEE, "state")).status).toBe(403);
    expect((await spaces(LEE, { action: "accept", token })).body).toEqual({ spaceId: second });
    expect((await open(LEE)).session).toMatchObject({ spaceId: second, role: "member", personId: "person-sam" });
    expect((await spaces("account-other", { action: "accept", token })).status).toBe(404);
    expect((await spaces(KIT, { action: "invitations" }, second)).body).toEqual({ invitations: [] });
    // The link itself is nowhere in the database.
    const everything = JSON.stringify([await ledgers(), (await query("select * from fairshare.invitations")).rows, (await query("select detail::text from fairshare.changes")).rows]);
    expect(everything).not.toContain(token);
  });

  it("stop working when replaced, cancelled or expired", async () => {
    const first = await invite();
    const next = await invite();
    expect((await spaces(LEE, { action: "accept", token: first.token })).status).toBe(404);
    await spaces(KIT, { action: "cancelInvitation", personId: "person-sam" }, second);
    expect((await spaces(LEE, { action: "accept", token: next.token })).status).toBe(404);
    const last = await invite();
    await query("update fairshare.invitations set expires_at = now() - interval '1 second'");
    for (const action of ["look", "accept"]) expect((await spaces(LEE, { action, token: last.token })).status).toBe(404);
    for (const token of [undefined, "", "a".repeat(43), { a: 1 }, "'; drop table fairshare.spaces; --"]) expect((await spaces(LEE, { action: "accept", token })).status).toBe(404);
  });

  it("let one of two people in when both accept at the same moment", async () => {
    const { token } = await invite();
    auth.account = LEE;
    const results = await Promise.all(["account-x", "account-y"].map((account) => import("../api/_lib/workspace.js").then(({ acceptInvitation }) => acceptInvitation(account, token)).then(() => "in", () => "refused")));
    expect(results.sort()).toEqual(["in", "refused"]);
    expect((await query("select count(*)::int as n from fairshare.members where space_id = $1 and status = 'active'", [second])).rows[0].n).toBe(2);
  });

  it("are checked again in the step that saves, whatever was found before it", async () => {
    const { saveLedger } = await import("../api/_lib/ledgerDatabase.js");
    const { fingerprintOf } = await import("../api/_lib/workspace.js");
    const { token } = await invite();
    const { envelope: before } = await readWorkspace(second);
    const next = { ...before, revision: before.revision + 1, accountLinks: [...before.accountLinks, { accountId: LEE, personId: "person-sam", role: "member" as const, status: "active" as const, linkedAt: 1 }] };
    await query("update fairshare.invitations set expires_at = now() - interval '1 second'");
    await expect(saveLedger(next, before.revision, { kind: "acceptInvitation", personId: "person-sam", at: 1, invitation: fingerprintOf(token) }, second)).rejects.toThrow(/expired/);
    expect((await ask(LEE, "state")).status).toBe(403);
  });

  it("can't take the place of someone who joined another way meanwhile", async () => {
    const { token } = await invite(ALEX, "first", "person-jules");
    const { envelope } = await readWorkspace("first");
    const joined: WorkspaceEnvelopeV3 = { ...envelope, accountLinks: [...envelope.accountLinks, { accountId: "account-jules", personId: "person-jules", role: "member", status: "active", linkedAt: 1 }] };
    await query("update fairshare.spaces set packed = $1 where id = 'first'", [await pack(JSON.stringify(joined))]);
    expect(await spaces(LEE, { action: "accept", token })).toMatchObject({ status: 409, body: { error: expect.stringContaining("already joined") } });
  });

  it("respect the account limit, and keep working once there is room", async () => {
    const { token } = await invite();
    await setting("max_accounts = 3");
    expect(await spaces(LEE, { action: "accept", token })).toMatchObject({ status: 409, body: { error: expect.stringContaining("no room") } });
    await setting("max_accounts = 4");
    expect((await spaces(LEE, { action: "accept", token })).status).toBe(200);
  });

  it("can't be used by someone already in the space, or made for someone who has joined or by a member", async () => {
    const { token } = await invite();
    expect((await spaces(KIT, { action: "accept", token })).status).toBe(409);
    await spaces(LEE, { action: "accept", token });
    expect((await spaces(KIT, { action: "invite", personId: "person-sam" }, second)).status).toBe(409);
    expect((await spaces(KIT, { action: "invite", personId: "me" }, second)).status).toBe(409);
    expect((await spaces(KIT, { action: "invite", personId: "nobody" }, second)).status).toBe(404);
    expect((await spaces(LEE, { action: "invite", personId: "me" }, second)).status).toBe(403);
  });

  it("work for the first space too, and bring back someone whose access was removed", async () => {
    await ask(ALEX, "invitations", { method: "DELETE", body: { personId: "person-sam" } });
    expect((await ask(SAM, "state")).status).toBe(403);
    const { token } = await invite(ALEX, "first");
    expect((await spaces(SAM, { action: "accept", token })).body).toEqual({ spaceId: "first" });
    expect((await open(SAM)).session.personId).toBe("person-sam");
  });
});

describe("members", () => {
  const person = (id: string, extra = {}) => ({ type: "addPerson", person: { id, name: id, color: "#123456", ...extra } });
  const trip = (id: string, memberIds: string[], extra = {}) => ({ type: "addGroup", group: { id, name: id, type: "trip", memberIds, createdAt: 1, simplifyDebts: true, ...extra } });

  it("can add people and groups, and see only what is theirs", async () => {
    // Nothing they claim about the new person's account is believed.
    expect((await send(SAM, person("person-new", { claimed: true, addedBy: "me", payPal: "thief" }))).status).toBe(200);
    expect((await open(SAM)).state.people.find((item) => item.id === "person-new")).toEqual({ id: "person-new", name: "person-new", color: "#123456", addedBy: "person-sam" });
    expect((await send(SAM, trip("sams-trip", ["person-sam", "person-new"], { createdBy: "me" }))).status).toBe(200);
    expect((await open(SAM)).state.groups.find((item) => item.id === "sams-trip")?.createdBy).toBe("person-sam");
    expect((await open(ALEX)).state.groups.some((item) => item.id === "sams-trip")).toBe(true);
  });

  it("can't make groups without themselves or with people they can't see", async () => {
    await send(ALEX, person("person-hidden"));
    expect((await open(SAM)).state.people.some((item) => item.id === "person-hidden")).toBe(false);
    expect((await send(SAM, trip("a", ["person-sam", "person-hidden"]))).status).toBe(403);
    expect((await send(SAM, trip("b", ["me", "person-jules"]))).status).toBe(400);
  });

  it("can change and close a group they made, and no other", async () => {
    await send(SAM, person("person-new"));
    await send(SAM, trip("sams-trip", ["person-sam", "person-new"]));
    const edit = async (id: string, extra = {}) => {
      const { revision, state } = await open(SAM);
      const item = state.groups.find((entry) => entry.id === id) ?? { ...state.groups[0], id };
      return (await ask(SAM, "mutations", { method: "POST", body: change({ type: "updateGroup", group: { ...item, name: "Renamed", ...extra } }, { baseRevision: revision, basedOnChangeId: item.lastChangeId ?? "none" }) })).status;
    };
    expect(await edit("sams-trip")).toBe(200);
    expect(await edit("sams-trip", { memberIds: ["person-sam", "person-jules"] })).toBe(200);
    expect(await edit("group-coast")).toBe(403);
    // Not visible to Sam, so it is as if it did not exist.
    expect(await edit("group-city")).toBe(404);
    const status = async (groupId: string) => (await ask(SAM, "mutations", { method: "POST", body: change({ type: "setTripStatus", groupId, status: "closed" }, { baseRevision: (await open(SAM)).revision }) })).status;
    expect(await status("sams-trip")).toBe(200);
    expect(await status("group-coast")).toBe(403);
    expect((await ask(SAM, "mutations", { method: "POST", body: change({ type: "deleteGroup", groupId: "sams-trip" }, { baseRevision: (await open(SAM)).revision }) })).status).toBe(403);
  });
});

describe("putting back, repeating and bringing in", () => {
  const settlement = (id: string, fromId: string, toId: string) => ({ id, fromId, toId, amount: 500, date: "2030-06-01", groupId: "group-coast", createdAt: 1, createdBy: "me" });
  const secret = { ...cost("city-secret").expense, groupId: null, splits: [{ personId: "me", owes: 500, paid: 1_000 }, { personId: "person-jules", owes: 500, paid: 0 }] };

  it("shows members only the deleted things they could see before, and lets nobody else reach them", async () => {
    await send(ALEX, cost("shared"));
    await send(ALEX, { type: "addExpense", expense: secret });
    for (const expenseId of ["shared", "city-secret"]) {
      const { lastChangeId } = (await open(ALEX)).state.expenses.find((item) => item.id === expenseId)!;
      expect((await ask(ALEX, "mutations", { method: "POST", body: change({ type: "deleteExpense", expenseId }, { basedOnChangeId: lastChangeId }) })).status).toBe(200);
    }
    const seen = async (account: string) => (await open(account)).state.removed?.map((item) => item.expense?.id);
    expect(await seen(ALEX)).toEqual(["shared", "city-secret"]);
    expect(await seen(SAM)).toEqual(["shared"]);
    expect((await send(SAM, { type: "restoreRemoved", id: "city-secret" })).status).toBe(403);
    expect((await send(KIT, { type: "restoreRemoved", id: "shared" }, second)).status).toBe(404);
    expect((await send(SAM, { type: "restoreRemoved", id: "shared" })).status).toBe(200);
    expect((await open(ALEX)).state.expenses.some((item) => item.id === "shared")).toBe(true);
  });

  it("lets only whoever runs a group bring costs into it", async () => {
    const bring = (settlements: unknown[]) => ({ type: "addCosts", groupId: "group-coast", expenses: [cost("brought").expense], settlements });
    expect((await send(SAM, bring([settlement("forged", "person-sam", "me")]))).status).toBe(403);
    expect((await send(ALEX, bring([settlement("true", "person-sam", "me")]))).status).toBe(200);
    expect((await open(ALEX)).state.expenses.filter((item) => item.id === "brought")).toHaveLength(1);
    expect((await send(ALEX, { ...bring([]), expenses: [{ ...secret, id: "elsewhere" }] })).status).toBe(400);
    expect((await send(ALEX, { ...bring([]), expenses: Array.from({ length: 201 }, (_, index) => cost(`many-${index}`).expense) })).status).toBe(400);
  });

  it("adds a repeating cost once when two phones ask, and never for someone outside", async () => {
    const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await send(ALEX, { type: "addExpense", expense: { ...cost("rent").expense, date: day, repeat: { every: "week", through: "" } } });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 7 * 86_400_000 });
    try {
      const upTo = new Date().toISOString().slice(0, 10);
      const answers = await Promise.all([send(ALEX, { type: "makeRepeats", expenseId: "rent", upTo }), send(SAM, { type: "makeRepeats", expenseId: "rent", upTo })]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect((await open(ALEX)).state.expenses.filter((item) => item.repeatOf === "rent")).toHaveLength(1);
      expect((await send(KIT, { type: "makeRepeats", expenseId: "rent", upTo }, second)).status).toBe(200);
      expect((await open(KIT)).state.expenses).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a usual split from someone outside the group", async () => {
    const split = { method: "shares", parts: [{ personId: "me", value: 2 }, { personId: "person-sam", value: 1 }] };
    expect((await send(SAM, { type: "setUsualSplit", groupId: "group-coast", split })).status).toBe(200);
    expect((await send(ALEX, { type: "setUsualSplit", groupId: "group-coast", split: { ...split, method: "exact" } })).status).toBe(400);
    expect((await send(KIT, { type: "setUsualSplit", groupId: "group-city" , split }, second)).status).toBe(404);
  });
});

describe("leaving", () => {
  it("ends someone's access and keeps their costs", async () => {
    const { token } = await invite();
    await spaces(LEE, { action: "accept", token });
    await send(LEE, cost("lees-dinner"), second);
    expect((await spaces(LEE, { action: "leave" }, second)).status).toBe(200);
    expect((await ask(LEE, "state", { space: second })).status).toBe(403);
    const { state } = await open(KIT);
    expect(state.expenses.map((item) => item.id)).toEqual(["lees-dinner"]);
    expect(state.people.find((item) => item.id === "person-sam")?.claimed).toBe(false);
    // The owner can't walk away from a space and leave nobody in charge.
    expect((await spaces(KIT, { action: "leave" }, second)).status).toBe(409);
  });

  it("deletes an account with its own spaces, and only its place in others", async () => {
    const { token } = await invite(ALEX, "first", "person-jules");
    await spaces(KIT, { action: "accept", token });
    await say(KIT, "from Kit", second);
    await ask(KIT, "social", { method: "POST", body: { action: "read", groupId: "group-coast", cursor: 1 }, space: "first" });
    expect((await ask(KIT, "spaces", { method: "DELETE", body: { delete: "account" } })).body).toEqual({ cleared: true });
    expect(auth.deleted).toEqual([KIT]);
    expect((await ledgers()).map((row) => row.id)).toEqual(["first"]);
    // No trace of the account itself, anywhere.
    const left = JSON.stringify([(await ledgers())[0].ledger, (await query("select * from fairshare.members")).rows, (await query("select detail::text, person_id from fairshare.changes")).rows, [...redis.memory.values.entries()], [...blob.memory.files.keys()]]);
    expect(left).not.toContain(KIT);
    expect((await open(ALEX)).state.people.some((item) => item.id === "person-jules")).toBe(true);
  });

  it("never deletes the account that runs the app, or the first space", async () => {
    expect((await ask(ALEX, "spaces", { method: "DELETE", body: { delete: "account" } })).status).toBe(409);
    expect((await ask(ALEX, "spaces", { method: "DELETE", body: { delete: "space" } })).status).toBe(400);
    expect((await ask(ALEX, "spaces", { method: "DELETE", body: { delete: "space" }, space: second })).status).toBe(403);
    expect((await ledgers())).toHaveLength(2);
    expect(auth.deleted).toEqual([]);
  });

  it("refuses to delete the account that runs the app even when it owns no first space", async () => {
    vi.stubEnv("SPLITWISER_OWNER_USER_ID", SAM);
    expect((await ask(SAM, "spaces", { method: "DELETE", body: { delete: "account" } })).status).toBe(409);
    expect(auth.deleted).toEqual([]);
  });

  it("deletes a space on its owner's word", async () => {
    expect((await ask(KIT, "spaces", { method: "DELETE", body: { delete: "space" }, space: second })).body).toEqual({ cleared: true });
    expect(await ask(KIT, "state")).toMatchObject({ status: 403, body: { code: "no-space" } });
  });
});

it("offers none of this while the ledger is a file", async () => {
  vi.stubEnv("LEDGER_STORE", "");
  expect((await spaces(ALEX)).body).toEqual({ spaces: [], canStart: false });
  for (const action of ["start", "invite", "accept", "look", "limits", "leave"]) expect((await spaces(ALEX, { action })).status).toBe(409);
  expect((await ask(ALEX, "spaces", { method: "DELETE", body: { delete: "account" } })).status).toBe(409);
  expect((await open(ALEX)).session.capabilities.spaces).toBeUndefined();
});
