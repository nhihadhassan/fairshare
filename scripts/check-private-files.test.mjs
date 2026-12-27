import { expect, it } from "vitest";
import { problemWith } from "./check-private-files.mjs";

const pretend = "a1".repeat(15);

it.each([
  [".env.local", ""],
  ["data/fairshare-backup-2030-01-01T0000.json", "{}"],
  ["notes.json", JSON.stringify({ version: 3, revision: 9, updatedAt: "2030-01-01", ownerPersonId: "someone" })],
  ["src/a.ts", `const key = "${["sk", "live", pretend].join("_")}"`],
  ["src/b.ts", `const token = "${["vercel", "blob", "rw", pretend].join("_")}"`],
  ["src/c.ts", `connect("${"postgres" + "://user:"}${pretend}@db.example.test/app")`],
])("stops %s", (path, text) => {
  const problem = problemWith(path, text);
  expect(problem).toContain(path);
  expect(problem).not.toContain(pretend);
});

it("lets ordinary code through", () => {
  expect(problemWith("src/seed.ts", 'export const key = process.env.CLERK_SECRET_KEY; const envelope = { version: 3 };')).toBeNull();
  expect(problemWith("src/a.test.ts", "postgres://postgres:postgres@127.0.0.1:5432/postgres")).toBeNull();
});
