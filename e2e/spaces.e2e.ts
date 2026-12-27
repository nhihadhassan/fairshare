import type { Page } from "@playwright/test";
import jsQR from "jsqr";
import { expect, expectAccessible, expectNoSideScroll, test } from "./app";
import { seedState } from "../src/seed";
import type { AppState, MutationCommand, SpacesAnswer } from "../src/types";
import { applyFinancialMutation } from "../src/domain";

const NEW_SPACE = "22222222-2222-4222-8222-222222222222";
const TOKEN = "a".repeat(43);
type Server = { spaces: SpacesAnswer; ledgers: Record<string, AppState>; asked: Array<Record<string, unknown>>; accountDeleted: boolean };

/** Answers for the server, so the real screens can be used from end to end. */
async function serve(page: Page, start: Partial<SpacesAnswer> = {}): Promise<Server> {
  const server: Server = { spaces: { spaces: [], canStart: true, ...start }, ledgers: { first: seedState() }, asked: [], accountDeleted: false };
  let revision = 1;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const space = request.headers()["x-fairshare-space"] ?? server.spaces.spaces[0]?.id;
    const role = server.spaces.spaces.find((item) => item.id === space)?.role;
    const reply = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    const snapshot = () => ({
      version: 3, revision, updatedAt: "2027-01-17T12:00:00.000Z", state: server.ledgers[space],
      session: { accountId: "account-demo", personId: "me", role, displayName: "Alex", ...(space !== "first" && { spaceId: space }), capabilities: { spaces: true, manageInvites: role === "owner", manageAllGroups: role === "owner", reconcile: false, moderateSocial: false } },
    });
    if (path === "/api/state") return role ? reply(snapshot()) : reply({ error: "You are not in a space yet.", code: "no-space" }, 403);
    if (path === "/api/mutations") {
      const command = request.postDataJSON() as MutationCommand;
      server.ledgers[space] = applyFinancialMutation(server.ledgers[space], command.mutation, "me", command.createdAt, command.id);
      revision += 1;
      return reply(snapshot());
    }
    if (path === "/api/social") return reply({ items: [{ id: "m1", body: "See you there" }], unread: 0, unreadByGroup: {}, totalUnread: 0, readOnly: false });
    if (path !== "/api/spaces") return reply({ error: "Not part of this test." }, 404);
    if (request.method() === "GET") return reply(server.spaces);
    const body = request.postDataJSON() as Record<string, string>;
    server.asked.push({ ...body, space });
    if (body.delete === "account") { server.accountDeleted = true; server.spaces.spaces = []; return reply({ cleared: true }); }
    if (body.delete === "space" || body.action === "leave") {
      server.spaces.spaces = server.spaces.spaces.filter((item) => item.id !== space);
      return reply({ ok: true, cleared: true });
    }
    switch (body.action) {
      case "start":
        server.spaces.spaces.push({ id: NEW_SPACE, name: body.name, role: "owner" });
        server.ledgers[NEW_SPACE] = { ...seedState(), people: [{ id: "me", name: body.yourName, color: "#123456", claimed: true }], groups: [], expenses: [], settlements: [] };
        return reply({ spaceId: NEW_SPACE }, 201);
      case "look": return reply({ spaceName: "Lee's cabin", ownerName: "Lee", personName: "Alex" });
      case "accept":
        server.spaces.spaces.push({ id: "first", name: "Lee's cabin", role: "member" });
        return reply({ spaceId: "first" });
      case "invitations": return reply({ invitations: [] });
      case "invite": return reply({ token: TOKEN, expiresAt: "2027-01-24T12:00:00.000Z" }, 201);
      default: return reply({ ok: true });
    }
  });
  return server;
}
const menu = async (page: Page, item: string) => {
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: item }).click();
};
let shot = 0;
const check = async (page: Page) => {
  await expectNoSideScroll(page);
  await expectAccessible(page);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${test.info().project.name}-${test.info().title.slice(0, 18).replace(/\W/g, "_")}-${shot += 1}.png` });
};

test("a stranger starts a space, adds a friend and a trip, and invites the friend", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/?demo-account");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to FairShare");
  await expect(page.getByLabel("Name of the space")).toBeVisible();
  await check(page);
  await page.getByRole("button", { name: "Start the space" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByLabel("Name of the space").fill("Summer friends");
  await page.getByLabel("Your name").fill("Robin");
  await page.getByRole("button", { name: "Start the space" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Overview");
  await check(page);

  await page.getByRole("button", { name: "Create a group" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Group name").fill("Lake weekend");
  await form.getByLabel("Someone new").fill("Kai");
  await form.getByLabel("Someone new").press("Enter");
  await expect(form.getByRole("button", { name: "Kai" })).toHaveAttribute("aria-pressed", "true");
  await check(page);
  await form.getByRole("button", { name: "Create group" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Lake weekend");
  await expect.poll(() => server.ledgers[NEW_SPACE].groups.length).toBe(1);

  await menu(page, "People and invitations");
  await page.getByRole("button", { name: "Invite Kai" }).click();
  await expect(page.getByText("Sunday, January 24")).toBeVisible();
  await check(page);
  const box = page.getByRole("img", { name: /Kai’s invitation/ });
  // The picture is what the other person's camera sees, so read it like one.
  const png = (await box.screenshot()).toString("base64");
  const pixels = await page.evaluate(async (data) => {
    const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = new OffscreenCanvas(picture.width, picture.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(picture, 0, 0);
    return { data: [...context.getImageData(0, 0, picture.width, picture.height).data], width: picture.width, height: picture.height };
  }, png);
  expect(jsQR(Uint8ClampedArray.from(pixels.data), pixels.width, pixels.height)?.data).toBe(`${new URL(page.url()).origin}/invite#${TOKEN}`);
});

test("an invitation leaves the address at once and joins only when accepted", async ({ page }) => {
  const server = await serve(page, { canStart: false });
  await page.goto(`/invite?demo-account#${TOKEN}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Join Lee's cabin?");
  expect(page.url()).not.toContain(TOKEN);
  expect(server.spaces.spaces).toEqual([]);
  await check(page);
  await page.getByRole("button", { name: "Join as Alex" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Coastal Weekend");
  expect(server.asked.map((item) => item.action)).toEqual(expect.arrayContaining(["look", "accept"]));
  // A member can leave, and is never offered what belongs to the owner.
  await menu(page, "Spaces and account");
  await expect(page.getByRole("button", { name: "Delete this space" })).toHaveCount(0);
  await check(page);
  await page.getByRole("button", { name: "Leave this space" }).click();
  await page.getByRole("button", { name: "Leave", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to FairShare");
  await expect(page.getByText("New spaces are closed right now.")).toBeVisible();
});

test("not now keeps someone out", async ({ page }) => {
  const server = await serve(page);
  await page.goto(`/invite?demo-account#${TOKEN}`);
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to FairShare");
  expect(server.asked.some((item) => item.action === "accept")).toBe(false);
});

test("the sample trip says what it is, keeps nothing and can be left", async ({ page }) => {
  await serve(page);
  await page.goto("/?demo-account");
  await page.getByRole("button", { name: "Open the sample trip" }).click();
  await expect(page.getByRole("heading", { name: "This is a sample trip" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Coastal Weekend");
  await check(page);
  await page.getByRole("button", { name: "Leave the sample" }).first().click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Welcome to FairShare");
});

test("someone with two spaces switches, and deletes one by typing its name", async ({ page }) => {
  const server = await serve(page, { spaces: [{ id: "first", name: "Family", role: "member" }, { id: NEW_SPACE, name: "Flat 4", role: "owner" }] });
  server.ledgers[NEW_SPACE] = { ...seedState(), groups: [], expenses: [], settlements: [] };
  await page.goto("/?demo-account");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Coastal Weekend");
  await menu(page, "Spaces and account");
  await page.getByRole("button", { name: /Flat 4/ }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Overview");
  await menu(page, "Spaces and account");
  await page.getByRole("button", { name: "Delete this space" }).click();
  const confirm = page.getByRole("button", { name: "Delete the space" });
  await expect(confirm).toBeDisabled();
  // Has a visible box to type in, not just a cursor.
  expect(await page.getByLabel(/Type Flat 4/).evaluate((box) => getComputedStyle(box).backgroundColor !== getComputedStyle(box.closest("[role=dialog]")!).backgroundColor && box.clientHeight >= 40)).toBe(true);
  await check(page);
  await page.getByLabel(/Type Flat 4/).fill("Flat 4");
  await confirm.click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Coastal Weekend");
  expect(server.asked[server.asked.length - 1]).toEqual({ delete: "space", space: NEW_SPACE });
});

test("deleting an account asks first, then signs out", async ({ page }) => {
  const server = await serve(page);
  await page.goto("/?demo-account");
  await page.getByRole("button", { name: "Delete my account" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Delete my account" })).toBeDisabled();
  await check(page);
  expect(server.accountDeleted).toBe(false);
  await dialog.getByLabel(/Type delete/).fill("delete");
  await dialog.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByRole("heading", { name: "Signed out" })).toBeVisible();
  expect(server.accountDeleted).toBe(true);
});

test("whoever runs FairShare opens and closes sign-ups", async ({ page }) => {
  const server = await serve(page, { spaces: [{ id: "first", name: "Family", role: "owner" }], limits: { accounts: 3, maxAccounts: 10, spaces: 1, maxSpaces: 10, open: false, earlyEmails: [] } });
  await page.goto("/?demo-account");
  await menu(page, "Spaces and account");
  await expect(page.getByText("3 of 10 accounts")).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete my account" })).toHaveCount(0);
  await check(page);
  await page.getByLabel(/before that, by email/).fill("one@example.test, two@example.test");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => server.asked.find((item) => item.action === "limits")).toMatchObject({ open: false, earlyEmails: ["one@example.test", "two@example.test"] });
});

test("a copy of everything downloads", async ({ page }) => {
  await page.goto("/");
  await menu(page, "Download your data");
  await check(page);
  const sheet = (await page.getByRole("dialog").boundingBox())!;
  for (const button of await page.getByRole("dialog").getByRole("button").all()) {
    const box = (await button.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(sheet.x + sheet.width - 8);
  }
  const csv = page.waitForEvent("download");
  await page.getByRole("button", { name: "Costs as a spreadsheet" }).click();
  expect((await csv).suggestedFilename()).toBe("fairshare-costs-2027-01-17.csv");
  const zip = page.waitForEvent("download");
  await page.getByRole("button", { name: /^Everything/ }).click();
  expect((await zip).suggestedFilename()).toBe("fairshare-2027-01-17.zip");
});
