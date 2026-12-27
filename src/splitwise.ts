import type { Expense, ExpenseSplit, Settlement } from "./types.js";
import { isValidCalendarDate } from "./utils/dates.js";

/** What the server takes in one change. A longer file is sent in parts. */
export const MAX_COSTS_AT_ONCE = 200;
/** Enough for years of sharing, and well inside what a space can hold. */
export const MAX_ROWS = 2_000;

export interface ImportedCost { kind: "cost"; line: number; date: string; description: string; category: string; amount: number; currency: string; splits: ExpenseSplit[] }
export interface ImportedPayment { kind: "payment"; line: number; date: string; amount: number; currency: string; from: string; to: string }
export type ImportedRow = ImportedCost | ImportedPayment;
export interface SkippedRow { line: number; what: string; why: string }
/** People are known by their column's name until they are matched to someone. */
export interface SplitwiseFile { people: string[]; currencies: string[]; rows: ImportedRow[]; skipped: SkippedRow[] }

/** Handles quoted cells, with commas, quotes and line breaks inside them. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (input[index + 1] === '"') { cell += '"'; index += 1; }
      else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[index + 1] === "\n") index += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function cents(value: string): number | null {
  const match = value.trim().match(/^(-?)(\d{1,9})(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const amount = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  return match[1] && amount ? -amount : amount;
}

/**
 * The file only says how far ahead or behind each person was left by a cost, not who paid what.
 * With one person ahead that settles it. With more, they are taken to have shared what is left
 * evenly, which leaves everyone's balance exactly as it was.
 */
function splitsFrom(amount: number, nets: Array<[string, number]>): ExpenseSplit[] | null {
  const ahead = nets.filter(([, net]) => net > 0);
  const own = amount - ahead.reduce((sum, [, net]) => sum + net, 0);
  if (!ahead.length || own < 0) return null;
  const each = Math.floor(own / ahead.length);
  return nets.filter(([, net]) => net !== 0).map(([personId, net]) => {
    if (net < 0) return { personId, paid: 0, owes: -net };
    const place = ahead.findIndex(([name]) => name === personId);
    const owes = each + (place < own - each * ahead.length ? 1 : 0);
    return { personId, paid: net + owes, owes };
  });
}

/** Reads the file Splitwise makes with "Export as spreadsheet". Throws when it is something else. */
export function readSplitwise(text: string): SplitwiseFile {
  const lines = parseCsv(text);
  const start = lines.findIndex((row) => row.slice(0, 5).map((cell) => cell.trim().toLowerCase()).join() === "date,description,category,cost,currency");
  const people = start < 0 ? [] : lines[start].slice(5).map((name) => name.trim()).filter(Boolean);
  if (start < 0 || people.length < 2) throw new Error("This isn't a Splitwise export. In Splitwise, open the group on the website and choose Export as spreadsheet. The app has it in the group's settings.");
  if (new Set(people).size !== people.length) throw new Error("Two people in this file have the same name. Rename one of them in Splitwise, then export it again.");
  if (lines.length - start > MAX_ROWS) throw new Error(`This file has more than ${MAX_ROWS} lines, which is more than can be brought in.`);
  const rows: ImportedRow[] = [];
  const skipped: SkippedRow[] = [];
  lines.slice(start + 1).forEach((cells, index) => {
    const line = start + index + 2;
    const [date = "", description = "", category = "", cost = "", currency = ""] = cells.map((cell) => cell.trim());
    if (!date && !description) return;
    // The last line adds everything up.
    if (/^total balance$/i.test(description)) return;
    const skip = (why: string) => { skipped.push({ line, what: description || date, why }); };
    const amount = cents(cost);
    const nets = people.map((name, column): [string, number | null] => [name, cents(cells[column + 5] ?? "")]);
    if (!isValidCalendarDate(date)) return skip("Its date can't be read.");
    if (!/^[A-Za-z]{3}$/.test(currency)) return skip("Its currency can't be read.");
    if (amount === null || nets.some(([, net]) => net === null)) return skip("Its amounts can't be read.");
    const known = nets as Array<[string, number]>;
    if (amount <= 0) return skip("It has no amount.");
    if (known.every(([, net]) => net === 0)) return skip("Nobody owed anything for it.");
    if (known.reduce((sum, [, net]) => sum + net, 0) !== 0) return skip("Its shares don't add up in the file.");
    const base = { line, date, amount, currency: currency.toUpperCase() };
    if (/^payment$/i.test(category)) {
      const from = known.filter(([, net]) => net > 0);
      const to = known.filter(([, net]) => net < 0);
      if (from.length !== 1 || to.length !== 1 || from[0][1] !== amount) return skip("It is a payment between more than two people.");
      rows.push({ ...base, kind: "payment", from: from[0][0], to: to[0][0] });
      return;
    }
    const splits = splitsFrom(amount, known);
    if (!splits) return skip("Its shares are more than its cost.");
    rows.push({ ...base, kind: "cost", description: description || "Cost", category, splits });
  });
  return { people, currencies: [...new Set(rows.map((row) => row.currency))], rows, skipped };
}

/** What each person is ahead or behind, to show before anything is saved. */
export function balancesOf(rows: ImportedRow[], currency: string): Map<string, number> {
  const totals = new Map<string, number>();
  const add = (name: string, amount: number) => totals.set(name, (totals.get(name) ?? 0) + amount);
  rows.filter((row) => row.currency === currency).forEach((row) => {
    if (row.kind === "payment") { add(row.from, row.amount); add(row.to, -row.amount); } else row.splits.forEach((split) => add(split.personId, split.paid - split.owes));
  });
  return totals;
}

export interface CostsBatch { expenses: Expense[]; settlements: Settlement[] }

/** Ids come from the group and the line, so sending the same part twice adds nothing. */
export function batchesFor(rows: ImportedRow[], options: { groupId: string; currency: string; personFor: (name: string) => string; categoryFor: (category: string, description: string) => string; you: string; now: number }): CostsBatch[] {
  const { groupId, currency, personFor, categoryFor, you, now } = options;
  const wanted = rows.filter((row) => row.currency === currency);
  const batches: CostsBatch[] = [];
  for (let index = 0; index < wanted.length; index += MAX_COSTS_AT_ONCE) {
    const batch: CostsBatch = { expenses: [], settlements: [] };
    wanted.slice(index, index + MAX_COSTS_AT_ONCE).forEach((row) => {
      const base = { id: `${groupId}-line-${row.line}`, groupId, amount: row.amount, date: row.date, createdAt: now + row.line, createdBy: you };
      if (row.kind === "payment") batch.settlements.push({ ...base, fromId: personFor(row.from), toId: personFor(row.to), currency });
      else batch.expenses.push({
        ...base,
        description: row.description.slice(0, 200),
        category: categoryFor(row.category, row.description),
        splitMethod: "exact",
        splits: row.splits.map((split) => ({ ...split, personId: personFor(split.personId) })),
        homeCurrency: currency,
        originalCurrency: currency,
        originalAmountMinor: row.amount,
      } as Expense);
    });
    batches.push(batch);
  }
  return batches;
}
