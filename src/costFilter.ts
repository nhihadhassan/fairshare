import type { Expense, Person, Settlement } from "./types";
import { CATEGORY_META, CATEGORIES, normalizeExpenseCategory, type SelectableExpenseCategory } from "./utils/categories";
import { foldText } from "./utils/text";

export interface CostFilter { text: string; category: "" | SelectableExpenseCategory; personId: string; month: string }
export const NO_FILTER: CostFilter = { text: "", category: "", personId: "", month: "" };
export const isFiltering = (filter: CostFilter) => Object.values(filter).some((value) => value.trim() !== "");

/** Every word has to be somewhere: in the description, the notes, a name, the category, or the amount. */
export function filterCosts(expenses: Expense[], settlements: Settlement[], filter: CostFilter, people: Map<string, Person>): { expenses: Expense[]; settlements: Settlement[] } {
  const words = foldText(filter.text).split(/\s+/).filter(Boolean);
  const name = (id: string) => people.get(id)?.name ?? "";
  const says = (parts: Array<string | undefined>, amounts: number[]) => {
    const text = foldText(parts.filter(Boolean).join(" "));
    const numbers = amounts.map((amount) => (amount / 100).toFixed(2));
    return words.every((word) => text.includes(word) || numbers.some((number) => number.startsWith(word.replace(/^[^\d]+|,/g, "") || "?")));
  };
  return {
    expenses: expenses.filter((item) =>
      (!filter.category || normalizeExpenseCategory(item.category, item.description) === filter.category)
      && (!filter.personId || item.splits.some((split) => split.personId === filter.personId && (split.paid > 0 || split.owes > 0)))
      && (!filter.month || item.date.startsWith(filter.month))
      && says([item.description, item.notes, CATEGORY_META[item.category].label, ...item.splits.filter((split) => split.paid > 0).map((split) => name(split.personId))], [item.amount, ...(item.originalAmountMinor ? [item.originalAmountMinor] : [])])),
    settlements: filter.category ? [] : settlements.filter((item) =>
      (!filter.personId || item.fromId === filter.personId || item.toId === filter.personId)
      && (!filter.month || item.date.startsWith(filter.month))
      && says(["payment", name(item.fromId), name(item.toId)], [item.amount])),
  };
}

export interface SpendingBar { key: string; amount: number }
export type SpendingBy = "category" | "month" | "person";

/** What the costs add up to. Payments between people are not spending. */
export function spendingBy(expenses: Expense[], by: SpendingBy): SpendingBar[] {
  const totals = new Map<string, number>();
  const add = (key: string, amount: number) => { if (amount) totals.set(key, (totals.get(key) ?? 0) + amount); };
  for (const expense of expenses) {
    if (by === "category") add(normalizeExpenseCategory(expense.category, expense.description), expense.amount);
    else if (by === "month") add(expense.date.slice(0, 7), expense.amount);
    else expense.splits.forEach((split) => add(split.personId, split.owes));
  }
  const bars = [...totals].map(([key, amount]) => ({ key, amount }));
  if (by === "month") return bars.sort((a, b) => a.key.localeCompare(b.key));
  return bars.sort((a, b) => b.amount - a.amount || a.key.localeCompare(b.key));
}

export const categoriesIn = (expenses: Expense[]) => {
  const used = new Set(expenses.map((item) => normalizeExpenseCategory(item.category, item.description)));
  return CATEGORIES.filter((category) => used.has(category));
};
export const monthsIn = (items: Array<{ date: string }>) => [...new Set(items.map((item) => item.date.slice(0, 7)))].sort().reverse();
