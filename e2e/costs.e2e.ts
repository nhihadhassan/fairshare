import type { Page } from "@playwright/test";
import { expect, expectAccessible, expectNoSideScroll, test } from "./app";

const openForm = async (page: Page) => {
  await page.getByRole("button", { name: "Add expense" }).filter({ visible: true }).first().click();
  const form = page.getByRole("dialog");
  await expect(form.getByLabel("What was it, and how much?")).toBeFocused();
  return form;
};
const balance = (page: Page) => page.getByRole("region", { name: "Your balance" });

test("a cost typed in one line is split, saved and can be undone", async ({ page }) => {
  await page.goto("/");
  await expect(balance(page)).toContainText("$390.91");
  const form = await openForm(page);
  await form.getByLabel("What was it, and how much?").fill("Dinner 90");
  await expect(form.getByRole("button", { name: "Sam" })).toContainText("$30.00");
  await expectNoSideScroll(page);
  await expectAccessible(page);
  await form.getByRole("button", { name: /^(Save|Add)/ }).click();
  await expect(form).toBeHidden();
  // You paid 90 and owe 30 of it.
  await expect(balance(page)).toContainText("$450.91");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(balance(page)).toContainText("$390.91");
});

test("the typing box is ready even when the form is slow to load", async ({ page }) => {
  await page.route("**/assets/AddExpenseModal-*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 900));
    await route.continue();
  });
  await page.goto("/");
  await expect(balance(page)).toBeVisible();
  const opener = page.getByRole("button", { name: "Add expense" }).filter({ visible: true }).first();
  await opener.click();
  await expect(page.getByRole("dialog", { name: "Preparing expense form" })).toBeVisible();
  await expect(page.getByLabel("What was it, and how much?")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("someone left out owes nothing", async ({ page }) => {
  await page.goto("/groups/group-coast?view=balances");
  const form = await openForm(page);
  await form.getByLabel("What was it, and how much?").fill("Lunch 40, not Sam");
  await expect(form.getByRole("button", { name: "Sam" })).toHaveAttribute("aria-pressed", "false");
  await form.getByRole("button", { name: /^(Save|Add)/ }).click();
  await expect(page.getByRole("listitem").filter({ hasText: /Jules\s*owes/ })).toContainText("$263.33");
  await expect(page.getByRole("listitem").filter({ hasText: /Sam\s*owes/ })).toContainText("$147.58");
});

test("a repayment clears what someone owes", async ({ page }) => {
  await page.goto("/groups/group-coast?view=balances");
  await page.getByRole("button", { name: "Mark paid: Sam to you" }).click();
  const sheet = page.getByRole("dialog");
  await expectAccessible(page);
  await sheet.getByRole("button", { name: /paid|save|record/i }).last().click();
  await expect(page.getByRole("button", { name: "Mark paid: Sam to you" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Mark paid: Jules to you" })).toBeVisible();
});

test("the form opens and closes with the keyboard", async ({ page, isMobile }) => {
  test.skip(isMobile, "Phones have no keyboard shortcuts.");
  await page.goto("/");
  await expect(balance(page)).toBeVisible();
  await page.keyboard.press("n");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
});

test("amounts can be hidden", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Hide amounts" }).click();
  await expect(page.getByText("$390.91")).toHaveCount(0);
});
