import { useEffect, useRef } from "react";
import { dueTurns } from "./repeats";
import { useStore } from "./store";
import { today } from "./utils/dates";

/** Adds what repeating costs are due, once this device has the latest ledger. Several phones asking at once is harmless. */
export function useRepeats() {
  const { state, dispatch, cloud, currentPersonId } = useStore();
  const asked = useRef(new Set<string>());
  const ready = cloud.status === "synced" || cloud.status === "local";
  useEffect(() => {
    if (!ready) return;
    const upTo = today();
    for (const expense of state.expenses) {
      if (!expense.repeat || !dueTurns(expense, upTo).length) continue;
      const group = state.groups.find((item) => item.id === expense.groupId);
      const mine = expense.splits.some((split) => split.personId === currentPersonId && (split.owes > 0 || split.paid > 0));
      if (group ? group.status === "closed" : !mine) continue;
      // Asked once per day and version, so a refusal is not repeated for ever.
      const key = `${expense.id}:${expense.lastChangeId}:${expense.repeat.through}:${upTo}`;
      if (asked.current.has(key)) continue;
      asked.current.add(key);
      try {
        dispatch({ type: "makeRepeats", expenseId: expense.id, upTo });
      } catch (error) {
        console.error("A repeating cost could not be added.", error);
      }
    }
  }, [currentPersonId, dispatch, ready, state]);
}
