import { useState } from "react";
import { spendingBy, type CostFilter, type SpendingBy } from "../costFilter";
import { useStore } from "../store";
import type { Expense } from "../types";
import { expenseCurrency } from "../utils/currency";
import { CATEGORY_META } from "../utils/categories";
import { monthLabel } from "../utils/dates";
import { formatMoney } from "../utils/money";

const WAYS: Array<[SpendingBy, string]> = [["category", "Category"], ["month", "Month"], ["person", "Person"]];
const FIELD = { category: "category", month: "month", person: "personId" } as const;

/** One bar for each part of the spending on screen. Tapping one filters the list to it. */
export function SpendingChart({ expenses, filter, onFilter }: { expenses: Expense[]; filter: CostFilter; onFilter: (change: Partial<CostFilter>) => void }) {
  const { state, peopleById, currentPersonId } = useStore();
  const [by, setBy] = useState<SpendingBy>("category");
  const currencies = [...new Set(expenses.map((expense) => expenseCurrency(state, expense)))].sort();
  const nameOf = (key: string) => by === "category" ? CATEGORY_META[key as keyof typeof CATEGORY_META].label
    : by === "month" ? monthLabel(`${key}-01`)
      : key === currentPersonId ? "You" : peopleById.get(key)?.name ?? "Someone";
  return (
    <details className="spending">
      <summary>Where the money went</summary>
      <div className="chip-row" role="group" aria-label="Show spending by">
        {WAYS.map(([way, label]) => <button key={way} type="button" className={`chip ${by === way ? "on" : ""}`} aria-pressed={by === way} onClick={() => setBy(way)}>{label}</button>)}
      </div>
      {by === "person" && <p className="quick-hint">Each person’s share of the costs, whoever paid.</p>}
      {currencies.map((currency) => {
        const bars = spendingBy(expenses.filter((expense) => expenseCurrency(state, expense) === currency), by);
        const total = bars.reduce((sum, bar) => sum + bar.amount, 0);
        const most = Math.max(1, ...bars.map((bar) => bar.amount));
        return (
          <ul key={currency} aria-label={`Spending by ${by}${currencies.length > 1 ? ` in ${currency}` : ""}`}>
            {bars.map(({ key, amount }) => {
              const chosen = filter[FIELD[by]] === key;
              const part = Math.round((amount / total) * 100);
              return (
                <li key={key}>
                  <button type="button" aria-pressed={chosen} title={chosen ? "Show everything again" : `Show only ${nameOf(key)}`} onClick={() => onFilter({ [FIELD[by]]: chosen ? "" : key })}>
                    <span className="spending-label"><strong>{nameOf(key)}</strong><span>{formatMoney(amount, currency)} · {part < 1 ? "under 1" : part}%</span></span>
                    <span className="spending-bar" style={{ width: `${Math.max(0.6, (amount / most) * 100)}%` }} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        );
      })}
    </details>
  );
}
