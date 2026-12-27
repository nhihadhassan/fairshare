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
const auth = vi.hoisted(() => ({ account: "", signedOut: [] as string[], invitations: 0 }));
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
  clerkClient: () => ({
    users: { getUser: async () => ({ publicMetadata: { splitwiserPersonId: "me" } }) },
    invitations: { getInvitationList: async () => { auth.invitations += 1; return { data: [{ id: "invite-1", emailAddress: "someone@example.test", publicMetadata: { splitwiserPersonId: "person-jules" } }] }; } },
  }),
}));

const { createSpace, deleteSpace } = await import("../api/_lib/spaces.js");
const { readWorkspace } = await import("../api/_lib/workspace.js");
const { saveLedger, spacesOf } = await import("../api/_lib/ledgerDatabase.js");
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
const ledgers = async () => (await query("select id, revision, envelope::text as ledger from fairshare.spaces order by id")).rows;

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
        expect([name, request.method ?? request.path, (await ask(KIT, name, { ...request, space })).status]).toEqual([name, request.method ?? request.path, 409]);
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
    await query("update fairshare.spaces set max_ledger_bytes = octet_length(envelope::text) where id = $1", [second]);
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
