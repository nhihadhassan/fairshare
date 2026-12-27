import { expect, expectAccessible, expectNoSideScroll, test } from "./app";

const PAGES = [
  ["the open trip", "/", "Coastal Weekend"],
  ["every balance", "/?view=all", "Overview"],
  ["a trip's places", "/groups/group-coast?view=places", "Coastal Weekend"],
  ["a trip's costs", "/groups/group-coast?view=costs", "Coastal Weekend"],
  ["a trip's balances", "/groups/group-coast?view=balances", "Coastal Weekend"],
  ["a trip's chat", "/groups/group-coast?view=chat", "Coastal Weekend"],
  ["a home group", "/groups/group-cabin", "Cabin House"],
  ["a closed trip", "/groups/group-city", "City Break"],
  ["a finished trip's recap", "/groups/group-city?view=recap", "City Break"],
  ["groups", "/groups", "Groups"],
  ["activity", "/activity", "Activity"],
  ["a friend", "/friends/person-sam", "Sam"],
  ["reconciliation", "/reconciliation", "Reconciliation review"],
  ["the privacy policy", "/privacy.html", "FairShare privacy"],
  ["the terms", "/terms.html", "FairShare terms"],
] as const;

for (const [name, path, heading] of PAGES) {
  test(`${name} opens, fits the screen and is accessible`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(heading);
    await expectNoSideScroll(page);
    await expectAccessible(page);
  });
}

test("a page that does not exist says so", async ({ page }) => {
  const response = await page.goto("/nothing-here");
  expect(response!.status()).toBe(404);
  await expectAccessible(page);
  await page.getByRole("link", { name: "Go to FairShare" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Coastal Weekend");
});
