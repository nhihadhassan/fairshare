import type { Page } from "@playwright/test";
import { expect, expectAccessible, expectNoSideScroll, test } from "./app";

const COSTS = "/groups/group-coast?view=costs";
const shot = async (page: Page, name: string, project: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${project}-${name}.png`, fullPage: true });
};
const addCost = async (page: Page, line: string) => {
  await page.getByRole("button", { name: "Add expense" }).filter({ visible: true }).first().click();
  const form = page.getByRole("dialog");
  await form.getByLabel("What was it, and how much?").fill(line);
  return form;
};
const save = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
const FILE = `Date,Description,Category,Cost,Currency,Demo,Sam,Robin

2026-01-05,"Dinner, late",Dining out,90.00,CAD,60.00,-30.00,-30.00
2026-01-06,Taxi,Taxi,12.00,CAD,-4.00,8.00,-4.00
2026-01-08,Sam paid,Payment,5.00,CAD,-5.00,5.00,0.00
2026-01-09,Odd,General,8.00,CAD,8.00,-1.00,0.00

2026-01-10,Total balance, , ,CAD,51.00,-17.00,-34.00
`;

test("costs can be searched, filtered and added up", async ({ page }, { project }) => {
  await page.goto(COSTS);
  await page.getByRole("heading", { name: "All costs" }).waitFor();
  await addCost(page, "Market snacks 12");
  await save(page);
  await page.getByText("Where the money went").click();
  await expect(page.getByRole("list", { name: "Spending by category" })).toContainText("Lodging");
  await shot(page, "costs", project.name);
  await expectNoSideScroll(page);
  await expectAccessible(page);
  await page.keyboard.press("Escape");
  await page.locator("h2").first().click();
  await page.keyboard.press("/");
  await expect(page.getByLabel("Search costs")).toBeFocused();
  await page.keyboard.type("market");
  await expect(page.getByText("2 of 7 · $96.25 in costs")).toBeVisible();
  await expect(page.getByText("Harbour lodge")).toBeHidden();
  await page.getByRole("button", { name: "Clear" }).click();
  await page.getByRole("button", { name: /^Transit/ }).click();
  await expect(page.getByLabel("Category", { exact: true })).toHaveValue("transit");
  await expect(page.getByText("1 of 7")).toBeVisible();
  await page.getByLabel("Search costs").fill("nothing like it");
  await expect(page.getByText("Nothing matches.")).toBeVisible();
});

test("a deleted cost can be put back", async ({ page, isMobile }) => {
  await page.goto(COSTS);
  await page.getByRole("button", { name: /Harbour lodge/ }).click();
  await page.getByRole("button", { name: "Delete expense" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete expense", exact: true }).click();
  await expect(page.getByRole("button", { name: /^(?!Put back).*Harbour lodge/ })).toBeHidden();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
  await page.getByText("Recently deleted (1)").click();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Put back Harbour lodge" }).click();
  await expect(page.getByText("Harbour lodge is back.")).toBeVisible();
  await expect(page.getByRole("button", { name: isMobile ? /Harbour lodge/ : "Harbour lodge" })).toBeVisible();
});

test("several costs can be changed at once on a computer", async ({ page, isMobile }, { project }) => {
  test.skip(isMobile, "Columns need a wide screen.");
  await page.goto(COSTS);
  await page.getByRole("button", { name: "Amount", exact: true }).click();
  await expect(page.locator("tbody tr").first()).toContainText("Harbour lodge");
  await page.getByRole("button", { name: "Harbour lodge" }).click();
  await expect(page.getByRole("complementary", { name: "Harbour lodge" })).toContainText("paid $486.00");
  await page.getByRole("button", { name: "Harbour lodge" }).press("ArrowDown");
  await expect(page.getByRole("button", { name: "Kayak rental" })).toBeFocused();
  await page.getByLabel("Choose Regional train").check();
  await page.getByLabel("Choose Kayak rental").check();
  await shot(page, "table", project.name);
  await expectNoSideScroll(page);
  await expectAccessible(page);
  // A window made narrow for a moment forgets nothing.
  await page.setViewportSize({ width: 800, height: 720 });
  await expect(page.locator(".costs-table")).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByText("2 chosen")).toBeVisible();
  await expect(page.locator("tbody tr").first()).toContainText("Harbour lodge");
  await expect(page.getByRole("complementary", { name: "Harbour lodge" })).toBeVisible();
  await page.getByLabel("Set category").selectOption("shopping");
  await page.getByLabel("Choose every cost shown").check();
  await page.getByRole("group", { name: "Change the chosen costs" }).getByRole("button", { name: "Delete" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("Recently deleted (5)")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(6);
});

test("rent can repeat, and is added when its day comes", async ({ page }, { project }) => {
  await page.goto(COSTS);
  const form = await addCost(page, "Storage 30");
  await form.getByRole("button", { name: /All details/ }).click();
  await form.getByText("Split details, date").click();
  await form.getByLabel("Repeats").selectOption("week");
  await shot(page, "repeat", project.name);
  await expectNoSideScroll(page);
  await expectAccessible(page);
  await save(page);
  await page.getByRole("button", { name: /Storage/ }).click();
  await expect(page.getByText("Every week. Next on Sunday, January 24.")).toBeVisible();
});

test("a group remembers its usual split", async ({ page }, { project }) => {
  await page.goto(COSTS);
  let form = await addCost(page, "Boat 100");
  await form.getByRole("button", { name: /All details/ }).click();
  await form.getByText("Split details, date").click();
  await form.getByRole("button", { name: "Shares" }).click();
  await form.getByLabel("Sam shares").fill("2");
  await form.getByRole("button", { name: "Make it the usual split" }).click();
  await expect(form.getByText("This is the usual split in Coastal Weekend.")).toBeVisible();
  await shot(page, "usual", project.name);
  await form.getByRole("button", { name: "Cancel" }).click();
  form = await addCost(page, "Boat 100");
  await expect(form.getByRole("button", { name: "Sam" })).toContainText("$50.00");
});

test("a Splitwise export becomes a group with the same balances", async ({ page }, { project }) => {
  await page.goto("/groups");
  await page.getByRole("button", { name: "Bring in from Splitwise" }).click();
  const sheet = page.getByRole("dialog", { name: "Bring in from Splitwise" });
  const choose = (name: string, text: string) => sheet.locator("input[type=file]").setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(text) });
  await choose("holiday.csv", "a,b\n1,2");
  await expect(sheet.getByRole("alert")).toContainText("isn't a Splitwise export");
  await choose("our-flat_2026-01-10_export.csv", FILE);
  await expect(sheet.getByLabel("Group name")).toHaveValue("our flat");
  await expect(sheet.getByText("1 line left out")).toBeVisible();
  await sheet.getByRole("button", { name: "Bring in 3 entries" }).click();
  await expect(sheet.getByRole("alert")).toContainText("which of these people is you");
  await sheet.getByLabel("Demo is").selectOption({ index: 1 });
  await shot(page, "import", project.name);
  await expectNoSideScroll(page);
  await expectAccessible(page);
  await sheet.getByRole("button", { name: "Bring in 3 entries" }).click();
  await expect(page.getByRole("heading", { name: "our flat" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /Robin\s*owes/ })).toContainText("$34.00");
  await expect(page.getByRole("listitem").filter({ hasText: /You\s*get back/ })).toContainText("$51.00");
});

test("the new pieces are readable in the dark", async ({ page }, { project }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(COSTS);
  await page.getByText("Where the money went").click();
  await page.getByRole("button", { name: /Harbour lodge/ }).click();
  await shot(page, "dark", project.name);
  await expectAccessible(page);
});
