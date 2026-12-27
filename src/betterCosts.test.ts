import { describe, expect, it } from "vitest";
import { applyFinancialMutation, REMOVED_FOR_DAYS } from "./domain";
import { filterCosts, NO_FILTER, spendingBy } from "./costFilter";
import { dueTurns, nextTurn, turn } from "./repeats";
import { seedState } from "./seed";
import type { AppState, Expense, FinancialMutation } from "./types";
import { buildLedger, netBalances } from "./utils/balances";

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string) => Date.parse(`${date}T12:00:00Z`);
const ME = seedState().people[0].id;

function start(): AppState {
  let state = applyFinancialMutation(seedState(), { type: "addPerson", person: { id: "bo", name: "Bo", color: "#000000" } }, ME);
  state = applyFinancialMutation(state, { type: "addPerson", person: { id: "cy", name: "Cy", color: "#000000" } }, ME);
  return applyFinancialMutation(state, { type: "addGroup", group: { id: "home", name: "Home", type: "home", memberIds: [ME, "bo"], simplifyDebts: true, createdAt: 1, homeCurrency: "CAD" } }, ME);
}
const cost = (extra: Partial<Expense> = {}): Expense => ({
  id: "rent", description: "Rent", amount: 10_000, category: "lodging", date: "2027-01-31", groupId: "home", splitMethod: "equally",
  splits: [{ personId: ME, paid: 10_000, owes: 5_000 }, { personId: "bo", paid: 0, owes: 5_000 }], createdAt: 1, createdBy: ME, homeCurrency: "CAD", ...extra,
});
const run = (state: AppState, now: string, ...mutations: FinancialMutation[]) => mutations.reduce((current, mutation) => applyFinancialMutation(current, mutation, ME, at(now), "change"), state);
const net = (state: AppState) => netBalances(buildLedger(state, { groupId: "home" })).get(ME) ?? 0;
const costs = (state: AppState) => state.expenses.filter((item) => item.groupId === "home");

describe("repeating costs", () => {
  it("keep the last day of a month, then go back to the 31st", () => {
    expect([1, 2, 3].map((count) => turn("2027-01-31", "month", count))).toEqual(["2027-02-28", "2027-03-31", "2027-04-30"]);
    expect(turn("2028-02-29", "year", 1)).toBe("2029-02-28");
    expect(turn("2027-12-27", "2weeks", 1)).toBe("2028-01-10");
  });

  it("add what is due once, whoever asks and however often", () => {
    const state = run(start(), "2027-01-31", { type: "addExpense", expense: cost({ repeat: { every: "month", through: "" } }) });
    const ask = { type: "makeRepeats", expenseId: "rent", upTo: "2027-04-01" } as const;
    const later = run(state, "2027-04-01", ask);
    expect(costs(later).map((item) => [item.id, item.date, item.repeat?.through])).toEqual([["rent", "2027-01-31", "2027-03-31"], ["rent~2027-02-28", "2027-02-28", undefined], ["rent~2027-03-31", "2027-03-31", undefined]]);
    expect(net(later)).toBe(15_000);
    expect(run(later, "2027-04-01", ask)).toBe(later);
  });

  it("do not come back after one is deleted, or for a phone with the wrong date", () => {
    let state = run(start(), "2027-01-31", { type: "addExpense", expense: cost({ repeat: { every: "month", through: "" } }) });
    expect(run(state, "2027-02-01", { type: "makeRepeats", expenseId: "rent", upTo: "2035-01-01" })).toBe(state);
    state = run(state, "2027-03-01", { type: "makeRepeats", expenseId: "rent", upTo: "2027-03-01" }, { type: "deleteExpense", expenseId: "rent~2027-02-28" });
    expect(run(state, "2027-03-02", { type: "makeRepeats", expenseId: "rent", upTo: "2027-03-02" })).toBe(state);
  });

  it("never add a day that is already there, even if the count was set back", () => {
    const ask = { type: "makeRepeats", expenseId: "rent", upTo: "2027-03-01" } as const;
    const state = run(start(), "2027-01-31", { type: "addExpense", expense: cost({ repeat: { every: "month", through: "" } }) });
    const made = run(state, "2027-03-01", ask);
    const back = { ...made, expenses: made.expenses.map((item) => item.id === "rent" ? { ...item, repeat: { every: "month" as const, through: "2027-01-31" } } : item) };
    expect(costs(run(back, "2027-03-01", ask))).toHaveLength(2);
  });

  it("never fill in days gone by, and stop on the last day", () => {
    const old = run(start(), "2027-01-31", { type: "addExpense", expense: cost({ date: "2025-01-15", repeat: { every: "month", through: "", until: "2027-03-01" } }) });
    const source = costs(old)[0];
    expect(nextTurn(source)).toBe("2027-02-15");
    expect(dueTurns(source, "2030-01-01")).toEqual(["2027-02-15"]);
  });

  it("charge no month twice when the day is moved", () => {
    let state = run(start(), "2027-01-01", { type: "addExpense", expense: cost({ date: "2027-01-01", repeat: { every: "month", through: "" } }) });
    state = run(state, "2027-02-02", { type: "makeRepeats", expenseId: "rent", upTo: "2027-02-02" });
    state = run(state, "2027-02-03", { type: "updateExpense", expense: { ...costs(state)[0], date: "2027-01-05" } });
    expect(nextTurn(costs(state)[0])).toBe("2027-03-05");
  });

  it("are refused in another currency, and wait while the group is closed", () => {
    expect(() => run(start(), "2027-01-31", { type: "addExpense", expense: cost({ originalCurrency: "EUR", originalAmountMinor: 7_000, fx: { rate: "1.42857143", rateDate: "2027-01-31", source: "manual" }, repeat: { every: "month", through: "" } }) })).toThrow("can't repeat");
    const closed = run(start(), "2027-01-31", { type: "addExpense", expense: cost({ repeat: { every: "week", through: "" } }) }, { type: "setTripStatus", groupId: "home", status: "closed", allowUnreconciled: true });
    expect(run(closed, "2027-05-01", { type: "makeRepeats", expenseId: "rent", upTo: "2027-05-01" })).toBe(closed);
  });
});

describe("deleted things", () => {
  it("come back exactly as they were", () => {
    const before = run(start(), "2027-01-31", { type: "addExpense", expense: cost() }, { type: "addSettlement", settlement: { id: "paid", fromId: "bo", toId: ME, amount: 2_000, date: "2027-01-31", groupId: "home", createdAt: 1, createdBy: ME } });
    const gone = run(before, "2027-02-01", { type: "deleteExpense", expenseId: "rent" }, { type: "deleteSettlement", settlementId: "paid" });
    expect([net(gone), gone.removed?.length]).toEqual([0, 2]);
    const back = run(gone, "2027-02-02", { type: "restoreRemoved", id: "rent" }, { type: "restoreRemoved", id: "paid" });
    expect([net(back), back.removed]).toEqual([net(before), []]);
    expect(costs(back)[0]).toEqual(costs(before)[0]);
    expect(run(back, "2027-02-02", { type: "restoreRemoved", id: "rent" })).toBe(back);
  });

  it("are gone for good once their time is up, and with their group", () => {
    const gone = run(start(), "2027-01-31", { type: "addExpense", expense: cost() }, { type: "deleteExpense", expenseId: "rent" });
    const other = { type: "addPerson", person: { id: "di", name: "Di", color: "#000000" } } as const;
    expect(applyFinancialMutation(gone, other, ME, at("2027-01-31") + REMOVED_FOR_DAYS * DAY).removed).toEqual([]);
    expect(applyFinancialMutation(gone, other, ME, at("2027-01-31") + (REMOVED_FOR_DAYS - 1) * DAY).removed).toHaveLength(1);
    expect(run(gone, "2027-02-01", { type: "deleteGroup", groupId: "home" }).removed).toEqual([]);
    expect(() => run({ ...gone, removed: [] }, "2027-02-01", { type: "restoreRemoved", id: "rent" })).toThrow("no longer kept");
  });

  it("cannot come back into a group that lost the person", () => {
    const gone = run(start(), "2027-01-31", { type: "addExpense", expense: cost() }, { type: "deleteExpense", expenseId: "rent" });
    const without = { ...gone, groups: gone.groups.map((group) => group.id === "home" ? { ...group, memberIds: [ME] } : group) };
    expect(() => run(without, "2027-02-01", { type: "restoreRemoved", id: "rent" })).toThrow();
  });
});

describe("a usual split", () => {
  const split = { method: "percentage" as const, parts: [{ personId: ME, value: 60 }, { personId: "bo", value: 40 }] };
  const usual = (state: AppState) => state.groups.find((group) => group.id === "home")!.usualSplit;
  it("is kept by an older app's edit, and dropped when someone in it leaves", () => {
    const state = run(start(), "2027-01-31", { type: "setUsualSplit", groupId: "home", split });
    expect(usual(state)).toEqual(split);
    const { usualSplit: _gone, ...group } = state.groups.find((item) => item.id === "home")!;
    expect(usual(run(state, "2027-02-01", { type: "updateGroup", group: { ...group, name: "Flat", memberIds: [ME, "bo", "cy"] } }))).toEqual(split);
    expect(usual(run(state, "2027-02-01", { type: "updateGroup", group: { ...group, memberIds: [ME, "cy"] } }))).toBeUndefined();
    expect(usual(run(state, "2027-02-01", { type: "setUsualSplit", groupId: "home" }))).toBeUndefined();
  });
  it("has to add up, between people in the group", () => {
    const wrong = (parts: typeof split.parts) => () => run(start(), "2027-01-31", { type: "setUsualSplit", groupId: "home", split: { method: "percentage", parts } });
    expect(wrong([{ personId: ME, value: 60 }, { personId: "bo", value: 30 }])).toThrow("100%");
    expect(wrong([{ personId: ME, value: 60 }, { personId: "cy", value: 40 }])).toThrow("in the group");
    expect(wrong([{ personId: ME, value: 140 }, { personId: "bo", value: -40 }])).toThrow();
  });
});

describe("finding costs", () => {
  const people = new Map(start().people.map((person) => [person.id, person]));
  const all = [cost(), cost({ id: "cafe", description: "Café Olé", category: "food", amount: 1_250, date: "2027-02-03", notes: "with Dana" })];
  const paid = [{ id: "paid", fromId: "bo", toId: ME, amount: 2_000, date: "2027-02-04", groupId: "home", createdAt: 1, createdBy: ME }];
  const find = (filter: Partial<typeof NO_FILTER>) => { const found = filterCosts(all, paid, { ...NO_FILTER, ...filter }, people); return [...found.expenses, ...found.settlements].map((item) => item.id); };
  it("goes by words, amounts, category, person and month", () => {
    expect(find({ text: "cafe dana" })).toEqual(["cafe"]);
    expect(find({ text: "$12.5" })).toEqual(["cafe"]);
    expect(find({ text: "zzz" })).toEqual([]);
    expect(find({ category: "food" })).toEqual(["cafe"]);
    expect(find({ month: "2027-02" })).toEqual(["cafe", "paid"]);
    expect(find({ text: "bo payment" })).toEqual(["paid"]);
    expect(find({ personId: "cy" })).toEqual([]);
  });
  it("adds up spending without counting payments", () => {
    expect(spendingBy(all, "category")).toEqual([{ key: "lodging", amount: 10_000 }, { key: "food", amount: 1_250 }]);
    expect(spendingBy(all, "month").map((bar) => bar.key)).toEqual(["2027-01", "2027-02"]);
    // The second cost copies the first one's shares, so 100 of owed money each.
    expect(spendingBy(all, "person").map((bar) => bar.amount)).toEqual([10_000, 10_000]);
  });
});
