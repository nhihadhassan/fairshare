import type { Expense, RepeatEvery } from "./types.js";

export const REPEAT_LABEL: Record<RepeatEvery, string> = { week: "Every week", "2weeks": "Every 2 weeks", month: "Every month", year: "Every year" };
/** More than this at once means something is wrong, not that rent is due. */
const MOST_AT_ONCE = 60;

/** The date `count` turns after the first. The 31st becomes the last day of a shorter month, and goes back after it. */
export function turn(first: string, every: RepeatEvery, count: number): string {
  const [year, month, day] = first.split("-").map(Number);
  if (every === "week" || every === "2weeks") return new Date(Date.UTC(year, month - 1, day + count * (every === "week" ? 7 : 14))).toISOString().slice(0, 10);
  const months = month - 1 + count * (every === "month" ? 1 : 12);
  const last = new Date(Date.UTC(year, months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, months, Math.min(day, last))).toISOString().slice(0, 10);
}

type Repeating = Pick<Expense, "date" | "repeat">;

/** The next date this cost will be added, or null when it has stopped. */
export function nextTurn({ date, repeat }: Repeating): string | null {
  if (!repeat) return null;
  let count = 1;
  while (turn(date, repeat.every, count) <= repeat.through) count += 1;
  const next = turn(date, repeat.every, count);
  return repeat.until && next > repeat.until ? null : next;
}

/** Dates that have come and have no cost yet. */
export function dueTurns({ date, repeat }: Repeating, today: string): string[] {
  const due: string[] = [];
  let through = repeat?.through ?? "";
  while (repeat && due.length < MOST_AT_ONCE) {
    const next = nextTurn({ date, repeat: { ...repeat, through } });
    if (!next || next > today) break;
    due.push(next);
    through = next;
  }
  return due;
}
