import { expect, test } from "./app";

test("pages carry the live site's protections", async ({ page }) => {
  const response = await page.goto("/");
  const headers = response!.headers();
  const policy = headers["content-security-policy"];
  expect(policy).toContain("frame-ancestors 'none'");
  const scripts = policy.split(";").find((rule) => rule.trim().startsWith("script-src"))!;
  expect(scripts).not.toContain("'unsafe-inline'");
  expect(scripts).not.toContain("'unsafe-eval'");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["x-robots-tag"]).toContain("noindex");
});

test.describe("with a script added to the page", () => {
  test.use({ blocksScripts: true });
  test("it does not run", async ({ page }) => {
    await page.goto("/privacy.html");
    const blocked = await page.evaluate(() => new Promise<boolean>((resolve) => {
      document.addEventListener("securitypolicyviolation", () => resolve(true), { once: true });
      const script = document.createElement("script");
      script.textContent = "window.injected = true";
      document.head.append(script);
      setTimeout(() => resolve(false), 1_000);
    }));
    expect(blocked).toBe(true);
    expect(await page.evaluate(() => "injected" in window)).toBe(false);
  });
});

test("text that looks like code is only text", async ({ page }) => {
  await page.goto("/groups/group-coast?view=costs");
  await page.getByRole("button", { name: "Add expense" }).filter({ visible: true }).first().click();
  const form = page.getByRole("dialog");
  await form.getByLabel("What was it, and how much?").fill("<img src=x onerror=alert(1)> 12");
  await form.getByRole("button", { name: /^(Save|Add)/ }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText("<img src=x", { exact: false }).first()).toBeVisible();
  await expect(page.locator("img[src=x]")).toHaveCount(0);
});

test("the demo holds no way to reach real ledgers", async ({ page }) => {
  const response = await page.request.get("/api/state");
  expect(response.status()).toBe(404);
});
