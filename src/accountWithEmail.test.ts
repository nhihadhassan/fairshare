import { afterEach, beforeEach, expect, it, vi } from "vitest";

type User = { id: string; externalId: string | null; publicMetadata: Record<string, unknown>; emailAddresses: { emailAddress: string; verification: { status: string } | null }[] };
const store = vi.hoisted(() => ({ users: [] as User[] }));
vi.mock("@clerk/backend", () => ({ createClerkClient: () => ({ users: { getUserList: async () => ({ data: store.users }) } }) }));
import { accountWithEmail } from "../api/_lib/auth.js";

const user = (status: string, more: Partial<User> = {}): User => ({ id: "user_new", externalId: null, publicMetadata: {}, emailAddresses: [{ emailAddress: "Sam@example.test", verification: { status } }], ...more });
beforeEach(() => {
  vi.stubEnv("CLERK_SECRET_KEY", "live");
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_live_x");
});
afterEach(() => vi.unstubAllEnvs());

it("only trusts an address that was confirmed", async () => {
  store.users = [user("unverified")];
  expect(await accountWithEmail("sam@example.test")).toBeNull();
  store.users = [user("verified")];
  expect(await accountWithEmail("sam@example.test")).toBe("user_new");
  expect(await accountWithEmail("other@example.test")).toBeNull();
});

it("uses the earlier ID of someone who was moved", async () => {
  store.users = [user("verified", { externalId: "user_old" })];
  expect(await accountWithEmail("sam@example.test")).toBe("user_old");
  store.users = [user("verified", { publicMetadata: { earlierAccountId: "user_old" } })];
  expect(await accountWithEmail("sam@example.test")).toBe("user_old");
});
