import type { AppState, CurrencyCode, Expense, Settlement } from "../types.js";
import { splitByWeights } from "./money.js";
import { expenseCurrency, settlementCurrency } from "./currency.js";

/**
 * Pairwise ledger: ledger[a][b] = cents that `a` owes `b` (net, >= 0 on one
 * side of each pair only).
 */
export type PairwiseLedger = Map<string, Map<string, number>>;

function addDebt(ledger: PairwiseLedger, from: string, to: string, cents: number) {
  if (from === to || cents === 0) return;
  // net against any existing opposite debt first
  const reverse = ledger.get(to)?.get(from) ?? 0;
  if (reverse > 0) {
    const cancelled = Math.min(reverse, cents);
    setDebt(ledger, to, from, reverse - cancelled);
    cents -= cancelled;
  }
  if (cents > 0) {
    setDebt(ledger, from, to, (ledger.get(from)?.get(to) ?? 0) + cents);
  }
}

function setDebt(ledger: PairwiseLedger, from: string, to: string, cents: number) {
  let row = ledger.get(from);
  if (!row) {
    row = new Map();
    ledger.set(from, row);
  }
  if (cents === 0) row.delete(to);
  else row.set(to, cents);
}

function applyExpense(ledger: PairwiseLedger, expense: Expense) {
  // Each participant's net position on this expense is paid - owed.
  // Debtors (net < 0) owe creditors (net > 0), allocated proportionally.
  const creditors: { id: string; amount: number }[] = [];
  const debtors: { id: string; amount: number }[] = [];
  for (const split of expense.splits) {
    const net = split.paid - split.owes;
    if (net > 0) creditors.push({ id: split.personId, amount: net });
    else if (net < 0) debtors.push({ id: split.personId, amount: -net });
  }
  for (const debtor of debtors) {
    const portions = splitByWeights(
      debtor.amount,
      creditors.map((c) => c.amount),
    );
    creditors.forEach((creditor, i) => {
      addDebt(ledger, debtor.id, creditor.id, portions[i]);
    });
  }
}

function applySettlement(ledger: PairwiseLedger, settlement: Settlement) {
  // paying someone reduces your debt to them (or makes them owe you)
  addDebt(ledger, settlement.toId, settlement.fromId, settlement.amount);
}

/** Build the pairwise ledger for a single group, which has one home currency. */
export function buildLedger(
  state: AppState,
  scope: { groupId: string },
): PairwiseLedger {
  const ledger: PairwiseLedger = new Map();
  for (const expense of state.expenses) {
    if (expense.groupId === scope.groupId) applyExpense(ledger, expense);
  }
  for (const settlement of state.settlements) {
    if (settlement.groupId === scope.groupId) applySettlement(ledger, settlement);
  }
  return ledger;
}

/** A repayment still due, in the group it is due in. */
export interface GroupDebt extends SimplifiedDebt {
  groupId: string | null;
  currency: CurrencyCode;
}

/** What is owed, group by group, exactly as each group's own page shows it. */
export function debtsByGroup(state: AppState): GroupDebt[] {
  const books = new Map<string, { groupId: string | null; currency: CurrencyCode; ledger: PairwiseLedger }>();
  function ledgerFor(groupId: string | null, currency: CurrencyCode): PairwiseLedger {
    const key = `${currency}:${groupId ?? ""}`;
    let book = books.get(key);
    if (!book) books.set(key, book = { groupId, currency, ledger: new Map() });
    return book.ledger;
  }
  for (const expense of state.expenses) applyExpense(ledgerFor(expense.groupId, expenseCurrency(state, expense)), expense);
  for (const settlement of state.settlements) applySettlement(ledgerFor(settlement.groupId, settlementCurrency(state, settlement)), settlement);
  return [...books.values()].flatMap(({ groupId, currency, ledger }) => {
    const simplify = state.groups.find((group) => group.id === groupId)?.simplifyDebts;
    return (simplify ? simplifyDebts(ledger) : rawDebts(ledger)).map((debt) => ({ ...debt, groupId, currency }));
  });
}

/**
 * Like currencies netted across groups, built from each group's repayments so
 * that a friend's total always matches what the groups show.
 */
export function buildLedgersByCurrency(state: AppState): Map<CurrencyCode, PairwiseLedger> {
  const ledgers = new Map<CurrencyCode, PairwiseLedger>();
  for (const { currency, fromId, toId, amount } of debtsByGroup(state)) {
    let ledger = ledgers.get(currency);
    if (!ledger) ledgers.set(currency, ledger = new Map());
    addDebt(ledger, fromId, toId, amount);
  }
  return ledgers;
}

export interface PaymentPart extends SimplifiedDebt {
  groupId: string | null;
}

const isClosed = (state: AppState, groupId: string | null) =>
  state.groups.some((group) => group.id === groupId && group.status === "closed");

/** What `fromId` owes `toId` in closed groups, where nothing can be recorded until they are reopened. */
export function closedBetween(state: AppState, { fromId, toId, currency }: { fromId: string; toId: string; currency: CurrencyCode }) {
  let amount = 0;
  const groupIds: string[] = [];
  for (const debt of debtsByGroup(state)) {
    if (debt.currency !== currency || !isClosed(state, debt.groupId)) continue;
    const way = debt.fromId === fromId && debt.toId === toId ? 1 : debt.fromId === toId && debt.toId === fromId ? -1 : 0;
    if (!way) continue;
    amount += way * debt.amount;
    groupIds.push(debt.groupId!);
  }
  return { amount, groupIds };
}

/**
 * Where a payment between two people belongs. Closed groups are left alone. Paying the whole balance clears
 * every group they owe each other in, both ways. Part of it goes to the largest
 * debts first, and anything beyond them is kept outside any group.
 */
export function paymentParts(
  state: AppState,
  { fromId, toId, amount, currency }: { fromId: string; toId: string; amount: number; currency: CurrencyCode },
): PaymentPart[] {
  const between = debtsByGroup(state).filter((debt) => debt.currency === currency && !isClosed(state, debt.groupId)
    && ((debt.fromId === fromId && debt.toId === toId) || (debt.fromId === toId && debt.toId === fromId)));
  const forward = between.filter((debt) => debt.fromId === fromId).sort((a, b) => b.amount - a.amount);
  const owed = between.reduce((sum, debt) => sum + (debt.fromId === fromId ? debt.amount : -debt.amount), 0);
  const part = ({ groupId, fromId, toId, amount }: PaymentPart): PaymentPart => ({ groupId, fromId, toId, amount });
  if (amount === owed) return between.map(part);

  let left = amount;
  const parts: PaymentPart[] = [];
  for (const debt of forward) {
    if (!left) break;
    const paid = Math.min(left, debt.amount);
    parts.push(part({ ...debt, amount: paid }));
    left -= paid;
  }
  if (!left) return parts;
  const outside = parts.find((item) => item.groupId === null);
  if (outside) outside.amount += left;
  else parts.push({ groupId: null, fromId, toId, amount: left });
  return parts;
}

/** Net balance per person: positive = is owed money, negative = owes money. */
export function netBalances(ledger: PairwiseLedger): Map<string, number> {
  const net = new Map<string, number>();
  for (const [from, row] of ledger) {
    for (const [to, cents] of row) {
      net.set(from, (net.get(from) ?? 0) - cents);
      net.set(to, (net.get(to) ?? 0) + cents);
    }
  }
  return net;
}

/** How much `a` owes `b` net (negative means b owes a). */
export function pairBalance(ledger: PairwiseLedger, a: string, b: string): number {
  return (ledger.get(a)?.get(b) ?? 0) - (ledger.get(b)?.get(a) ?? 0);
}

/**
 * Balance between `me` and every other person across the whole ledger:
 * positive = they owe me.
 */
export function balancesWith(ledger: PairwiseLedger, me: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const [from, row] of ledger) {
    for (const [to, cents] of row) {
      if (from === me) result.set(to, (result.get(to) ?? 0) - cents);
      if (to === me) result.set(from, (result.get(from) ?? 0) + cents);
    }
  }
  return result;
}

export interface SimplifiedDebt {
  fromId: string;
  toId: string;
  amount: number;
}

/**
 * Splitwise's "simplify debts": reduce the ledger to the minimal set of
 * payments that settles everyone's net balance (greedy max-creditor /
 * max-debtor matching).
 */
export function simplifyDebts(ledger: PairwiseLedger): SimplifiedDebt[] {
  const net = netBalances(ledger);
  const creditors = [...net.entries()]
    .filter(([, v]) => v > 0)
    .map(([id, v]) => ({ id, amount: v }));
  const debtors = [...net.entries()]
    .filter(([, v]) => v < 0)
    .map(([id, v]) => ({ id, amount: -v }));
  creditors.sort((a, b) => b.amount - a.amount);
  debtors.sort((a, b) => b.amount - a.amount);

  const result: SimplifiedDebt[] = [];
  let ci = 0;
  let di = 0;
  while (ci < creditors.length && di < debtors.length) {
    const creditor = creditors[ci];
    const debtor = debtors[di];
    const amount = Math.min(creditor.amount, debtor.amount);
    if (amount > 0) result.push({ fromId: debtor.id, toId: creditor.id, amount });
    creditor.amount -= amount;
    debtor.amount -= amount;
    if (creditor.amount === 0) ci += 1;
    if (debtor.amount === 0) di += 1;
  }
  return result;
}

/** The raw (unsimplified) debt list from a ledger. */
export function rawDebts(ledger: PairwiseLedger): SimplifiedDebt[] {
  const result: SimplifiedDebt[] = [];
  for (const [from, row] of ledger) {
    for (const [to, amount] of row) {
      if (amount > 0) result.push({ fromId: from, toId: to, amount });
    }
  }
  return result;
}
