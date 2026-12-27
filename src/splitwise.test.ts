import { expect, it } from "vitest";
import { applyFinancialMutation } from "./domain";
import { seedState } from "./seed";
import { balancesOf, batchesFor, MAX_COSTS_AT_ONCE, parseCsv, readSplitwise } from "./splitwise";
import { buildLedger, netBalances } from "./utils/balances";

const HEAD = "Date,Description,Category,Cost,Currency,Ana,Bo,Cy\n\n";
const FILE = `\uFEFF${HEAD}2026-01-05,"Dinner, with ""friends""",Dining out,90.00,CAD,60.00,-30.00,-30.00
2026-01-06,Taxi,Taxi,10.00,CAD,-3.34,6.67,-3.33
2026-01-07,Two paid,General,100.01,CAD,20.00,13.34,-33.34
2026-01-08,Ana paid Bo,Payment,5.00,CAD,5.00,-5.00,0.00
2026-01-09,Hostel,Hotel,40.00,EUR,20.00,-20.00,0.00
2026-02-30,Bad day,General,1.00,CAD,1.00,-1.00,0.00
2026-01-10,Alone,General,8.00,CAD,0.00,0.00,0.00
2026-01-11,Broken,General,8.00,CAD,8.00,-1.00,0.00
2026-01-12,Too much,General,8.00,CAD,9.00,-9.00,0.00
2026-01-13,Words,General,eight,CAD,8.00,-8.00,0.00

2026-01-14,Total balance, , ,CAD,81.66,-14.99,-66.67
`;

it("reads quotes, commas and line breaks", () => {
  expect(parseCsv('a,"b ""c"", d"\r\n"e\nf",g')).toEqual([["a", 'b "c", d'], ["e\nf", "g"]]);
});

it("keeps every balance to the cent and says what it left out", () => {
  const file = readSplitwise(FILE);
  expect(file.people).toEqual(["Ana", "Bo", "Cy"]);
  expect(file.currencies).toEqual(["CAD", "EUR"]);
  expect(Object.fromEntries(balancesOf(file.rows, "CAD"))).toEqual({ Ana: 8166, Bo: -1499, Cy: -6667 });
  expect(file.skipped.map((row) => row.what)).toEqual(["Bad day", "Alone", "Broken", "Too much", "Words"]);
  for (const row of file.rows) {
    if (row.kind !== "cost") continue;
    expect(row.splits.reduce((sum, split) => sum + split.paid, 0)).toBe(row.amount);
    expect(row.splits.reduce((sum, split) => sum + split.owes, 0)).toBe(row.amount);
    expect(row.splits.every((split) => split.paid >= 0 && split.owes >= 0)).toBe(true);
  }
});

it("refuses other files in plain words", () => {
  expect(() => readSplitwise("name,amount\nx,1")).toThrow("isn't a Splitwise export");
  expect(() => readSplitwise("Date,Description,Category,Cost,Currency,Ana,Ana\n")).toThrow("same name");
});

it("gives the ledger the same balances, once, however often it is sent", () => {
  const file = readSplitwise(FILE);
  let state = seedState();
  const me = state.people[0].id;
  const ids: Record<string, string> = { Ana: me, Bo: "bo", Cy: "cy" };
  for (const id of ["bo", "cy"]) state = applyFinancialMutation(state, { type: "addPerson", person: { id, name: id, color: "#000000" } }, me);
  state = applyFinancialMutation(state, { type: "addGroup", group: { id: "brought", name: "Brought", type: "other", memberIds: [me, "bo", "cy"], simplifyDebts: true, createdAt: 1, homeCurrency: "CAD" } }, me);
  const batches = batchesFor(file.rows, { groupId: "brought", currency: "CAD", personFor: (name) => ids[name], categoryFor: () => "other", you: me, now: 1 });
  expect(batches).toHaveLength(1);
  const mutation = { type: "addCosts" as const, groupId: "brought", ...batches[0] };
  state = applyFinancialMutation(state, mutation, me);
  expect(applyFinancialMutation(state, mutation, me)).toBe(state);
  expect(Object.fromEntries(netBalances(buildLedger(state, { groupId: "brought" })))).toMatchObject({ [me]: 8166, bo: -1499, cy: -6667 });
  expect(state.settlements.filter((item) => item.groupId === "brought").every((item) => item.received !== false)).toBe(true);
  expect(state.financialActivity!.filter((event) => event.groupId === "brought").map((event) => event.summary)).toContain("Brought in 4 entries from another app");
  // Nothing may slip into a group other than the one that was checked.
  expect(() => applyFinancialMutation(state, { ...mutation, groupId: "elsewhere" }, me)).toThrow();
});

it("sends a long file in parts the server takes", () => {
  const rows = Array.from({ length: 450 }, () => "2026-01-05,Bus,Taxi,2.00,CAD,1.00,-1.00,0.00").join("\n");
  const batches = batchesFor(readSplitwise(HEAD + rows).rows, { groupId: "g", currency: "CAD", personFor: (name) => name, categoryFor: () => "transit", you: "Ana", now: 1 });
  expect(batches.map((batch) => batch.expenses.length)).toEqual([MAX_COSTS_AT_ONCE, MAX_COSTS_AT_ONCE, 50]);
  expect(new Set(batches.flatMap((batch) => batch.expenses.map((item) => item.id))).size).toBe(450);
});
