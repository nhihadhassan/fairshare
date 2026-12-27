import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";

/** During the demo's trip, so dates on screen never depend on the day the tests run. */
const DURING_THE_TRIP = new Date("2027-01-17T15:00:00-05:00");

/** Every page must open without errors, blocked content or calls to other services. */
export const test = base.extend<{ page: Page; blocksScripts: boolean }>({
  /** Set by a test that makes the browser block something on purpose. */
  blocksScripts: [false, { option: true }],
  page: async ({ page, baseURL, blocksScripts }, use) => {
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(`Error: ${error.message}`));
    page.on("console", (message) => {
      // The browser's own note about a missing file: covered by the tests that expect one.
      if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) problems.push(`Console: ${message.text()}`);
    });
    await page.route((url) => url.origin !== baseURL, (route) => route.abort());
    await page.clock.setFixedTime(DURING_THE_TRIP);
    await use(page);
    expect(problems.filter((problem) => !(blocksScripts && problem.includes("Content Security Policy")))).toEqual([]);
  },
});

export { expect };

export async function expectAccessible(page: Page) {
  // A sheet that is still fading in would be measured with the wrong colours.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => undefined))));
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id, nodes }) => `${id}: ${nodes.map((node) => `${node.target.join(" ")} (${node.any[0]?.message ?? node.failureSummary})`).join("; ")}`)).toEqual([]);
}

export async function expectNoSideScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}
