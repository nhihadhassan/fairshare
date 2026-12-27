/* One phone and one account in two spaces, running the real store. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyFinancialMutation } from "./domain";
import { countUnsentChanges, lockEverySpace, type OfflineAccountRecord } from "./offline";
import { keepUnfinishedLine, unfinishedLine } from "./quickAdd";
import { seedState } from "./seed";
import { chosenSpace, deviceKey, SPACE_HEADER } from "./space";
import { installBrowser } from "./testing/browser";
import type { AppState, Expense, MutationCommand } from "./types";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("@clerk/react", () => ({
  ClerkProvider: ({ children }: { children: unknown }) => children,
  SignIn: () => "Sign-in form",
  UserButton: () => null,
  useAuth: () => auth.current,
  useClerk: () => ({ status: "ready" }),
}));
const probe = vi.hoisted(() => ({ store: null as unknown, go: null as unknown }));
vi.mock("./components/Layout", async () => {
  const { useStore } = await import("./store");
  return { Layout: () => { probe.store = useStore(); probe.go = useNavigate(); return "LEDGER"; } };
});
const { AuthenticatedProduct } = await import("./App");
type Store = ReturnType<typeof import("./store").useStore>;

const ALEX = "user_alex";
const OTHER = "11111111-1111-4111-8111-111111111111";
let browser: ReturnType<typeof installBrowser>;
let root: Root;
let ledgers: Record<string, { revision: number; state: AppState }>;
/** What the server opens when no space is named. */
let own: string;
let requests: Array<{ path: string; space: string | null }>;
let refused: { space: string; status: number } | null;

const store = () => probe.store as Store;
const settle = () => act(async () => { for (let turn = 0; turn < 60; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const start = async (path = "/groups") => {
  root = createRoot(browser.root);
  await act(async () => { root.render(<MemoryRouter initialEntries={[path]}><AuthenticatedProduct /></MemoryRouter>); });
  await settle();
};
const reopen = async (path?: string) => { await act(async () => root.unmount()); await start(path); };
const go = async (path: string) => { await act(async () => { (probe.go as ReturnType<typeof useNavigate>)(path); }); await settle(); };
const add = async (id: string) => {
  const expense: Expense = { ...seedState().expenses[0], id, description: id, createdBy: "me", receipt: undefined };
  await act(async () => store().saveExpense({ type: "addExpense", expense }));
  await settle();
};
const has = (state: AppState, id: string) => state.expenses.some((expense) => expense.id === id);
const records = () => browser.database.rows as Map<string, OfflineAccountRecord>;

beforeEach(async () => {
  browser = installBrowser();
  ledgers = { first: { revision: 3, state: seedState() }, [OTHER]: { revision: 90, state: { ...seedState(), expenses: [], settlements: [] } } };
  own = "first";
  requests = [];
  refused = null;
  auth.current = {
    isLoaded: true, isSignedIn: true, userId: ALEX, sessionId: "session",
    getToken: async () => `header.${btoa(JSON.stringify({ sub: ALEX }))}.signature`,
    signOut: async () => { auth.current = { ...auth.current, isSignedIn: false, userId: null, sessionId: null }; },
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    if (!browser.navigator.onLine) throw new TypeError("offline");
    const named = new Headers(init.headers).get(SPACE_HEADER);
    requests.push({ path, space: named });
    const space = named ?? (path.startsWith("/api/state") ? own : "first");
    if (refused?.space === space) return Response.json({ error: "Refused." }, { status: refused.status });
    const ledger = ledgers[space];
    if (path === "/api/mutations") {
      const command = JSON.parse(init.body as string) as MutationCommand;
      ledger.state = applyFinancialMutation(ledger.state, command.mutation, "me", 1, command.id);
      ledger.revision += 1;
    } else if (!path.startsWith("/api/state")) return Response.json({});
    return Response.json({
      version: 3, revision: ledger.revision, updatedAt: "2027-01-01T00:00:00.000Z", state: ledger.state,
      session: { accountId: ALEX, personId: "me", role: "owner", displayName: "Alex", capabilities: {}, ...(space !== "first" && { spaceId: space }) },
    });
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("names its space on every request once a ledger is open", async () => {
  await start();
  expect(requests[0]).toEqual({ path: "/api/state", space: null });
  await add("expense-a");
  expect(requests.filter((request) => request.path === "/api/mutations")).toEqual([{ path: "/api/mutations", space: "first" }]);
  // Someone already using the app sees no difference on their phone.
  expect([...records().keys()]).toEqual([ALEX]);
});

it("opens an account's only space, with storage of its own", async () => {
  own = OTHER;
  await start();
  expect(store().session.spaceId).toBe(OTHER);
  expect([...records().keys()]).toEqual([deviceKey(ALEX, OTHER)]);
  await add("expense-a");
  expect(requests[requests.length - 1]).toEqual({ path: "/api/mutations", space: OTHER });
  // And opens it again without internet.
  browser.navigator.onLine = false;
  await reopen();
  expect(has(store().state, "expense-a")).toBe(true);
});

it("keeps offline changes through switching spaces and sends each to its own", async () => {
  await start();
  browser.navigator.onLine = false;
  await add("expense-first");
  await go(`/groups?space=${OTHER}`);
  // Never opened here before, so there is nothing to show without internet.
  expect(browser.text()).toContain("Workspace unavailable offline");
  browser.navigator.onLine = true;
  await reopen();
  expect(store().session.spaceId).toBe(OTHER);
  expect(has(store().state, "expense-first")).toBe(false);
  browser.navigator.onLine = false;
  await add("expense-other");
  expect(store().cloud.pendingCount).toBe(1);

  await go("/groups?space=first");
  expect(store().session.spaceId).toBeUndefined();
  expect(has(store().state, "expense-first")).toBe(true);
  expect(has(store().state, "expense-other")).toBe(false);
  expect(await countUnsentChanges(ALEX)).toBe(2);

  browser.navigator.onLine = true;
  await reopen();
  await reopen(`/groups?space=${OTHER}`);
  expect(await countUnsentChanges(ALEX)).toBe(0);
  expect([has(ledgers.first.state, "expense-first"), has(ledgers.first.state, "expense-other")]).toEqual([true, false]);
  expect([has(ledgers[OTHER].state, "expense-first"), has(ledgers[OTHER].state, "expense-other")]).toEqual([false, true]);
});

it("does not send a first-space change to another space after losing the first", async () => {
  await start();
  browser.navigator.onLine = false;
  await add("expense-first");
  browser.navigator.onLine = true;
  refused = { space: "first", status: 403 };
  await reopen();
  expect(browser.text()).toContain("1 unsent change is still on this device");
  own = OTHER;
  await reopen();
  expect(store().session.spaceId).toBe(OTHER);
  expect(has(ledgers[OTHER].state, "expense-first")).toBe(false);
  expect(records().get(ALEX)?.outbox).toHaveLength(1);
  expect(records().get(ALEX)?.state).toBeUndefined();
});

it("opens another space after losing one, but remembers it through an expired sign-in", async () => {
  await start(`/groups?space=${OTHER}`);
  expect(chosenSpace(ALEX)).toBe(OTHER);
  refused = { space: OTHER, status: 401 };
  await reopen();
  expect(chosenSpace(ALEX)).toBe(OTHER);
  refused = { space: OTHER, status: 403 };
  await reopen();
  await reopen();
  expect(store().session.spaceId).toBeUndefined();
});

it("ignores a space that is not one", async () => {
  await start("/groups?space=../../other");
  expect(store().session.spaceId).toBeUndefined();
  expect(chosenSpace(ALEX)).toBeUndefined();
});

it("clears every space at sign-out, and only hides them for someone else", async () => {
  await start();
  await reopen(`/groups?space=${OTHER}`);
  browser.navigator.onLine = false;
  await add("expense-other");
  keepUnfinishedLine(deviceKey(ALEX, OTHER), "group-coast", "Taxi 30");
  await lockEverySpace(ALEX);
  expect(records().get(ALEX)).toBeUndefined();
  expect(records().get(deviceKey(ALEX, OTHER))).toMatchObject({ outbox: [{}] });
  expect(records().get(deviceKey(ALEX, OTHER))?.state).toBeUndefined();
  records().set("user_alex2", { accountId: "user_alex2", revision: 1, outbox: [], updatedAt: 1 });
  const { clearOfflineAccount } = await import("./offline");
  await clearOfflineAccount(ALEX);
  expect([...records().keys()]).toEqual(["user_alex2"]);
  expect(unfinishedLine(deviceKey(ALEX, OTHER), "group-coast")).toBe("");
  expect(chosenSpace(ALEX)).toBeUndefined();
});
