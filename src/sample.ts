import { seedState } from "./seed";
import type { AppState, SessionProfile } from "./types";

const DAY = 86_400_000;
const moved = (date: string | undefined, by: number) => date && new Date(Date.parse(`${date}T12:00:00Z`) + by).toISOString().slice(0, 10);

/** The demo ledger with its dates moved, so its trip is always under way. */
export function sampleState(today: string): AppState {
  const state = seedState();
  const coast = state.groups[0].startDate!;
  const by = Math.round((Date.parse(today) - Date.parse(coast)) / DAY - 1) * DAY;
  const dated = <T extends { date: string; createdAt: number }>(item: T): T => ({ ...item, date: moved(item.date, by)!, createdAt: item.createdAt + by });
  return {
    ...state,
    groups: state.groups.map((group) => ({ ...group, createdAt: group.createdAt + by, startDate: moved(group.startDate, by), endDate: moved(group.endDate, by), ...(group.closedAt && { closedAt: group.closedAt + by }) })),
    expenses: state.expenses.map(dated),
    settlements: state.settlements.map(dated),
  };
}

/** Nothing here asks a server for anything, so whatever needs one is left out. */
export const SAMPLE_SESSION: SessionProfile = {
  accountId: "local-owner",
  personId: "me",
  role: "owner",
  displayName: "You",
  capabilities: { manageInvites: false, manageAllGroups: true, reconcile: false, moderateSocial: true },
};
