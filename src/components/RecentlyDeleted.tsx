import { useState } from "react";
import { REMOVED_FOR_DAYS, removedId } from "../domain";
import { useStore } from "../store";
import type { RemovedItem } from "../types";
import { expenseCurrency, settlementCurrency } from "../utils/currency";
import { relativeTime } from "../utils/dates";
import { formatMoney } from "../utils/money";

/** Costs and payments someone deleted lately, each with a way back. */
export function RecentlyDeleted({ groupId, readOnly = false }: { /** Everything when left out; null is what was outside any group. */ groupId?: string | null; readOnly?: boolean }) {
  const { state, dispatch, peopleById, currentPersonId } = useStore();
  const [message, setMessage] = useState("");
  const from = Date.now() - REMOVED_FOR_DAYS * 24 * 60 * 60 * 1000;
  const items = (state.removed ?? []).filter((item) => item.at > from && (groupId === undefined || (item.expense ?? item.settlement)!.groupId === groupId)).reverse();
  if (!items.length && !message) return null;
  const name = (id: string) => (id === currentPersonId ? "You" : peopleById.get(id)?.name ?? "Someone");
  const what = ({ expense, settlement }: RemovedItem) => expense?.description ?? `${name(settlement!.fromId)} paid ${settlement!.toId === currentPersonId ? "you" : name(settlement!.toId)}`;

  function restore(item: RemovedItem) {
    try {
      dispatch({ type: "restoreRemoved", id: removedId(item) });
      setMessage(`${what(item)} is back.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "This could not be put back.");
    }
  }

  return (
    <details className="recently-deleted">
      <summary>Recently deleted ({items.length})</summary>
      <p>Anyone in the group can put these back for {REMOVED_FOR_DAYS} days.</p>
      <p role="status">{message}</p>
      <ul>
        {items.map((item) => {
          const { expense, settlement } = item;
          const groupIdOf = (expense ?? settlement)!.groupId;
          const closed = readOnly || state.groups.find((group) => group.id === groupIdOf)?.status === "closed";
          return (
            <li key={removedId(item)}>
              <span>
                <strong>{what(item)}</strong>
                <small>{expense ? formatMoney(expense.amount, expenseCurrency(state, expense)) : formatMoney(settlement!.amount, settlementCurrency(state, settlement!))} · {name(item.by)} deleted it {relativeTime(item.at)}</small>
              </span>
              {!closed && <button type="button" className="btn btn-secondary" aria-label={`Put back ${what(item)}`} onClick={() => restore(item)}>Put back</button>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
