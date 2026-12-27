import { describe, expect, it } from "vitest";
import { previewDelimitedImport } from "./reconciliation";
import { seedState } from "./seed";
import type { AppState, Expense, Group, Settlement } from "./types";
import { balancesWith, buildLedgersByCurrency, closedBetween, debtsByGroup, paymentParts } from "./utils/balances";
import { shareInputsFromAmounts, splitByWeights } from "./utils/money";

const group = (id: string, status?: "closed") => ({ id, name: id, type: "trip", memberIds: ["me", "jo"], simplifyDebts: false, status }) as unknown as Group;
/** `amount` cents paid by `by`, all of it owed by the other person. */
const owed = (id: string, groupId: string, amount: number, by: "me" | "jo" = "me") => ({
  id, groupId, amount, description: id, date: "2027-01-01", createdAt: 1, createdBy: by, category: "other", splitMethod: "exact",
  splits: [{ personId: by, paid: amount, owes: 0 }, { personId: by === "me" ? "jo" : "me", paid: 0, owes: amount }],
}) as unknown as Expense;

const state = (groups: Group[], expenses: Expense[], settlements: Settlement[] = []): AppState =>
  ({ ...seedState(), defaultCurrency: "CAD", groups, expenses, settlements });
const request = { fromId: "jo", toId: "me", currency: "CAD" as const };
const open = state([group("a"), group("b")], [owed("1", "a", 3_000), owed("2", "b", 1_000, "jo")]);

describe("payments made away from a group", () => {
  it("clears every group both ways when the whole balance is paid", () => {
    const parts = paymentParts(open, { ...request, amount: 2_000 });
    expect(parts).toEqual([
      { groupId: "a", fromId: "jo", toId: "me", amount: 3_000 },
      { groupId: "b", fromId: "me", toId: "jo", amount: 1_000 },
    ]);
    const paid = state(open.groups, open.expenses, parts.map((part, index) => ({ ...part, id: `${index}`, currency: "CAD", date: "2027-01-02", createdAt: 2, createdBy: "me" }) as Settlement));
    expect(debtsByGroup(paid)).toEqual([]);
  });

  it("puts part of a balance on the largest debt and keeps any excess outside a group", () => {
    expect(paymentParts(open, { ...request, amount: 500 })).toEqual([{ groupId: "a", fromId: "jo", toId: "me", amount: 500 }]);
    expect(paymentParts(open, { ...request, amount: 4_000 })).toEqual([
      { groupId: "a", fromId: "jo", toId: "me", amount: 3_000 },
      { groupId: null, fromId: "jo", toId: "me", amount: 1_000 },
    ]);
  });

  it("leaves a closed group alone and says what is owed there", () => {
    const mixed = state([group("a"), group("old", "closed")], [owed("1", "a", 3_000), owed("2", "old", 700)]);
    expect(balancesWith(buildLedgersByCurrency(mixed).get("CAD")!, "me").get("jo")).toBe(3_700);
    expect(closedBetween(mixed, request)).toEqual({ amount: 700, groupIds: ["old"] });
    expect(paymentParts(mixed, { ...request, amount: 3_000 })).toEqual([{ groupId: "a", fromId: "jo", toId: "me", amount: 3_000 }]);
  });
});

describe("editing a split by shares", () => {
  it("shows share counts that give the saved amounts, not cents", () => {
    expect(shareInputsFromAmounts([2_000, 1_000, 1_000])).toEqual(["2", "1", "1"]);
    const shares = shareInputsFromAmounts([3_334, 3_333, 3_333]);
    expect(shares).toEqual(["1", "1", "1"]);
    expect(splitByWeights(10_000, shares.map(Number))).toEqual([3_334, 3_333, 3_333]);
  });
});

describe("statement files from other banks", () => {
  it("reads a comma as the decimal mark and the day first", () => {
    const [row] = previewDelimitedImport("Date;Description;Amount\n05/03/2027;Padaria;45,90", [], "source");
    expect(row).toMatchObject({ valid: true, date: "2027-03-05", amountCents: 4_590 });
  });

  it("leaves refunds out instead of counting them as costs", () => {
    const rows = previewDelimitedImport("Date,Description,Amount\n2027-03-01,Shop,-10.00\n2027-03-02,Cafe,-4.00\n2027-03-03,Refund,10.00", [], "source");
    expect(rows.map((row) => row.valid)).toEqual([true, true, false]);
  });
});
