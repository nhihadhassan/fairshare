import { useEffect, useMemo, useRef, useState, type Dispatch, type KeyboardEvent as ReactKeyboardEvent, type SetStateAction } from "react";
import { categoriesIn, filterCosts, isFiltering, monthsIn, NO_FILTER, type CostFilter } from "../costFilter";
import { useStore } from "../store";
import type { Expense, Settlement } from "../types";
import { CATEGORIES, CATEGORY_META, type SelectableExpenseCategory } from "../utils/categories";
import { expenseCurrency, settlementCurrency } from "../utils/currency";
import { monthDay, monthLabel } from "../utils/dates";
import { formatMoney } from "../utils/money";
import { ConfirmDialog } from "./Dialog";
import { ExpenseDetail, ExpenseList, useDeletePayment } from "./ExpenseList";
import { CategoryIcon, PaymentIcon } from "./Icons";
import { RecentlyDeleted } from "./RecentlyDeleted";
import { SpendingChart } from "./SpendingChart";

/** Where the sidebar appears, so there is a mouse and room for columns. */
const DESK = "(min-width: 1121px)";
/** Fewer than this is quicker to read than to search. */
const WORTH_SEARCHING = 6;

function useDesk() {
  const [desk, setDesk] = useState(() => window.matchMedia?.(DESK).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(DESK);
    const change = () => setDesk(query.matches);
    query?.addEventListener("change", change);
    return () => query?.removeEventListener("change", change);
  }, []);
  return desk;
}

/** All costs of one group: searched, filtered, added up, and on a wide screen in columns. */
export function CostsView({ groupId, expenses, settlements, readOnly = false, openFirst = null }: { groupId: string; expenses: Expense[]; settlements: Settlement[]; readOnly?: boolean; openFirst?: string | null }) {
  const { state, peopleById, currentPersonId } = useStore();
  const desk = useDesk();
  const [filter, setFilter] = useState<CostFilter>(NO_FILTER);
  // Kept here so that narrowing the window for a moment loses none of it.
  const [sort, setSort] = useState<Sort>({ by: "date", down: true });
  const [openId, setOpenId] = useState<string | null>(openFirst);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const searchBox = useRef<HTMLInputElement>(null);
  const total = expenses.length + settlements.length;
  const searchable = total >= WORTH_SEARCHING || isFiltering(filter);
  const found = useMemo(() => filterCosts(expenses, settlements, filter, peopleById), [expenses, settlements, filter, peopleById]);
  const change = (part: Partial<CostFilter>) => setFilter((current) => ({ ...current, ...part }));
  const people = [...new Set([...expenses.flatMap((item) => item.splits.map((split) => split.personId)), ...settlements.flatMap((item) => [item.fromId, item.toId])])];
  const sums = new Map<string, number>();
  found.expenses.forEach((item) => { const currency = expenseCurrency(state, item); sums.set(currency, (sums.get(currency) ?? 0) + item.amount); });

  useEffect(() => {
    if (!searchable) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if ((event.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]") || document.querySelector("[role=dialog], [data-locked]")) return;
      event.preventDefault();
      searchBox.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchable]);

  return (
    <div className="costs">
      {searchable && (
        <div className="cost-tools" role="search">
          <input ref={searchBox} type="search" aria-label="Search costs" placeholder={desk ? "Search costs (press /)" : "Search costs"} aria-keyshortcuts="/" value={filter.text} onChange={(event) => change({ text: event.target.value })} />
          <select aria-label="Category" value={filter.category} onChange={(event) => change({ category: event.target.value as CostFilter["category"] })}>
            <option value="">Category</option>
            {categoriesIn(expenses).map((category) => <option key={category} value={category}>{CATEGORY_META[category].label}</option>)}
          </select>
          <select aria-label="Person" value={filter.personId} onChange={(event) => change({ personId: event.target.value })}>
            <option value="">Person</option>
            {people.map((id) => <option key={id} value={id}>{id === currentPersonId ? "You" : peopleById.get(id)?.name ?? "Someone"}</option>)}
          </select>
          <select aria-label="Month" value={filter.month} onChange={(event) => change({ month: event.target.value })}>
            <option value="">Month</option>
            {monthsIn([...expenses, ...settlements]).map((month) => <option key={month} value={month}>{monthLabel(`${month}-01`)}</option>)}
          </select>
        </div>
      )}
      {isFiltering(filter) && (
        <p className="cost-found">
          <span role="status">{found.expenses.length + found.settlements.length} of {total}{sums.size > 0 && ` · ${[...sums].map(([currency, amount]) => formatMoney(amount, currency)).join(" + ")} in costs`}</span>
          <button type="button" className="btn btn-secondary" onClick={() => setFilter(NO_FILTER)}>Clear</button>
        </p>
      )}
      {found.expenses.length > 1 && <SpendingChart expenses={found.expenses} filter={filter} onFilter={change} />}
      {desk && found.expenses.length + found.settlements.length > 0
        ? <CostsTable expenses={found.expenses} settlements={found.settlements} readOnly={readOnly} sort={sort} setSort={setSort} openId={openId} setOpenId={setOpenId} ticked={ticked} setTicked={setTicked} />
        : <ExpenseList expenses={found.expenses} settlements={found.settlements} emptyMessage={isFiltering(filter) ? "Nothing matches. Try fewer words, or clear the filters." : "No costs yet."} readOnly={readOnly} openFirst={openFirst} />}
      <RecentlyDeleted groupId={groupId} readOnly={readOnly} />
    </div>
  );
}

type SortBy = "date" | "what" | "payer" | "amount" | "share";
type Sort = { by: SortBy; down: boolean };
type Row = { id: string; date: string; createdAt: number; what: string; payer: string; amount: number; currency: string; share: number | null; expense?: Expense; settlement?: Settlement };
const COLUMNS: Array<[SortBy, string]> = [["date", "Date"], ["what", "What"], ["payer", "Paid by"], ["amount", "Amount"], ["share", "Your share"]];

interface TableProps {
  expenses: Expense[]; settlements: Settlement[]; readOnly: boolean;
  sort: Sort; setSort: (sort: Sort) => void;
  openId: string | null; setOpenId: (id: string | null) => void;
  ticked: Set<string>; setTicked: Dispatch<SetStateAction<Set<string>>>;
}

function CostsTable({ expenses, settlements, readOnly, sort, setSort, openId, setOpenId, ticked, setTicked }: TableProps) {
  const { state, dispatch, peopleById, currentPersonId, offerUndo } = useStore();
  const { deletePayment, dialog } = useDeletePayment();
  const [deleting, setDeleting] = useState(false);
  const body = useRef<HTMLTableSectionElement>(null);
  const name = (id: string) => (id === currentPersonId ? "You" : peopleById.get(id)?.name ?? "Someone");

  const rows = [
    ...expenses.map((expense): Row => {
      const payers = expense.splits.filter((split) => split.paid > 0);
      return {
        id: expense.id, date: expense.date, createdAt: expense.createdAt, what: expense.description, amount: expense.amount, currency: expenseCurrency(state, expense), expense,
        payer: payers.length === 1 ? name(payers[0].personId) : `${payers.length} people`,
        share: expense.splits.find((split) => split.personId === currentPersonId)?.owes ?? null,
      };
    }),
    ...settlements.map((settlement): Row => ({ id: settlement.id, date: settlement.date, createdAt: settlement.createdAt, what: `Payment to ${settlement.toId === currentPersonId ? "you" : name(settlement.toId)}`, payer: name(settlement.fromId), amount: settlement.amount, currency: settlementCurrency(state, settlement), share: null, settlement })),
  ].sort((a, b) => {
    const order = sort.by === "date" ? a.date.localeCompare(b.date) : sort.by === "what" || sort.by === "payer" ? a[sort.by].localeCompare(b[sort.by]) : (a[sort.by] ?? -1) - (b[sort.by] ?? -1);
    return (sort.down ? -order : order) || b.date.localeCompare(a.date) || b.createdAt - a.createdAt;
  });
  // Only what is on screen counts, so a filter can't hide something about to be deleted.
  const chosen = expenses.filter((expense) => ticked.has(expense.id));
  const open = expenses.find((expense) => expense.id === openId);

  const tick = (id: string) => setTicked((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  function move(event: ReactKeyboardEvent<HTMLTableSectionElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const buttons = [...(body.current?.querySelectorAll<HTMLButtonElement>(".cost-open") ?? [])];
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    buttons[at + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  }

  function setCategory(category: SelectableExpenseCategory) {
    chosen.forEach((expense) => { if (expense.category !== category) dispatch({ type: "updateExpense", expense: { ...expense, category } }); });
    setTicked(new Set());
  }

  function deleteChosen() {
    const ids = chosen.map((expense) => expense.id);
    ids.forEach((expenseId) => dispatch({ type: "deleteExpense", expenseId }));
    setDeleting(false);
    setTicked(new Set());
    offerUndo(`Deleted ${ids.length === 1 ? "1 cost" : `${ids.length} costs`}`, () => ids.forEach((id) => dispatch({ type: "restoreRemoved", id })));
  }

  return (
    <div className={`costs-desk ${open ? "costs-desk-open" : ""}`}>
      <div className="costs-table">
        {chosen.length > 0 && (
          <div className="costs-bulk" role="group" aria-label="Change the chosen costs">
            <strong role="status">{chosen.length} chosen</strong>
            <select aria-label="Set category" value="" onChange={(event) => setCategory(event.target.value as SelectableExpenseCategory)}>
              <option value="" disabled>Set category</option>
              {CATEGORIES.map((category) => <option key={category} value={category}>{CATEGORY_META[category].label}</option>)}
            </select>
            <button type="button" className="btn btn-secondary" onClick={() => setDeleting(true)}>Delete</button>
            <button type="button" className="btn btn-secondary" onClick={() => setTicked(new Set())}>Cancel</button>
          </div>
        )}
        <table>
          <caption className="sr-only">Costs and payments. Use the up and down arrows to move between them.</caption>
          <thead>
            <tr>
              {!readOnly && <th className="costs-tick"><input type="checkbox" aria-label="Choose every cost shown" checked={expenses.length > 0 && chosen.length === expenses.length} disabled={!expenses.length} onChange={(event) => setTicked(new Set(event.target.checked ? expenses.map((expense) => expense.id) : []))} /></th>}
              {COLUMNS.map(([by, label]) => (
                <th key={by} className={`costs-${by}`} aria-sort={sort.by === by ? (sort.down ? "descending" : "ascending") : undefined}>
                  <button type="button" onClick={() => setSort({ by, down: sort.by === by ? !sort.down : by !== "what" && by !== "payer" })}>{label}<span aria-hidden="true">{sort.by === by ? (sort.down ? " ↓" : " ↑") : ""}</span></button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={body} onKeyDown={move}>
            {rows.map((row) => {
              const { month, day } = monthDay(row.date);
              return (
                <tr key={row.id} className={row.id === openId ? "on" : undefined}>
                  {!readOnly && <td className="costs-tick">{row.expense && <input type="checkbox" aria-label={`Choose ${row.what}`} checked={ticked.has(row.id)} onChange={() => tick(row.id)} />}</td>}
                  <td className="costs-date">{month} {day} <small>{row.date.slice(0, 4)}</small></td>
                  <td className="costs-what">
                    {row.expense ? (
                      <button type="button" className="cost-open" aria-expanded={row.id === openId} onClick={() => setOpenId(row.id === openId ? null : row.id)}>
                        <CategoryIcon category={row.expense.category} size={20} /><span>{row.what}{row.expense.repeat && <small> Repeats</small>}</span>
                      </button>
                    ) : (
                      <span className="cost-paid"><PaymentIcon size={20} /><span>{row.what}</span>
                        {!readOnly && <button type="button" className="btn-link-danger" aria-label={`Delete payment from ${row.payer} of ${formatMoney(row.amount, row.currency)}`} title="Delete payment" onClick={() => deletePayment(row.settlement!)}>×</button>}
                      </span>
                    )}
                  </td>
                  <td className="costs-payer">{row.payer}</td>
                  <td className="costs-amount">{formatMoney(row.amount, row.currency)}</td>
                  <td className="costs-share">{row.share === null ? <><span aria-hidden="true">–</span><span className="sr-only">None</span></> : formatMoney(row.share, row.currency)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {open && (
        <aside className="costs-side" aria-label={open.description}>
          <header><h3>{open.description}</h3><button type="button" className="btn btn-secondary" aria-label="Close details" onClick={() => setOpenId(null)}>Close</button></header>
          <ExpenseDetail key={open.id} expense={open} readOnly={readOnly} />
        </aside>
      )}
      {dialog}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${chosen.length === 1 ? "1 cost" : `${chosen.length} costs`}?`}
          description="You can put them back for 30 days, from Recently deleted under the list."
          confirmLabel="Delete"
          tone="danger"
          onCancel={() => setDeleting(false)}
          onConfirm={deleteChosen}
        />
      )}
    </div>
  );
}
