import { authorizedHeaders, type TokenProvider } from "./cloud";
import { loadWholeSocial } from "./social";
import type { AppState } from "./types";
import { groupCurrency } from "./utils/currency";
import { toCsv } from "./utils/csv";
import { centsToInput } from "./utils/money";

type Names = { person: (id: string) => string; group: (id: string | null) => string };

function namesIn(state: AppState): Names {
  const people = new Map(state.people.map(({ id, name }) => [id, name]));
  const groups = new Map(state.groups.map(({ id, name }) => [id, name]));
  return { person: (id) => people.get(id) ?? "Someone", group: (id) => (id && groups.get(id)) || "" };
}

const homeOf = (state: AppState, groupId: string | null) => groupCurrency(state.defaultCurrency, state.groups.find((group) => group.id === groupId));
const byDate = <T extends { date: string; createdAt: number }>(items: T[]) => [...items].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

/** One row for each cost, then what each person paid and owes for it. */
export function costsCsv(state: AppState): string {
  const { person, group } = namesIn(state);
  // Only people in a cost: someone with none would be an empty column.
  const involved = new Set(state.expenses.flatMap((expense) => expense.splits.map((split) => split.personId)));
  const people = state.people.filter(({ id }) => involved.has(id));
  return toCsv([
    ["Date", "Group", "Description", "Category", "Amount", "Currency", "Original amount", "Original currency", "Notes", "Added by", ...people.flatMap(({ id }) => [`${person(id)} paid`, `${person(id)} owes`])],
    ...byDate(state.expenses).map((expense) => {
      const currency = expense.homeCurrency ?? homeOf(state, expense.groupId);
      return [
        expense.date, group(expense.groupId), expense.description, expense.category, centsToInput(expense.amount), currency,
        centsToInput(expense.originalAmountMinor ?? expense.amount), expense.originalCurrency ?? currency, expense.notes ?? "", person(expense.createdBy),
        ...people.flatMap(({ id }) => {
          const split = expense.splits.find((item) => item.personId === id);
          return split ? [centsToInput(split.paid), centsToInput(split.owes)] : ["", ""];
        }),
      ];
    }),
  ]);
}

export function paymentsCsv(state: AppState): string {
  const { person, group } = namesIn(state);
  return toCsv([
    ["Date", "Group", "From", "To", "Amount", "Currency", "Received"],
    ...byDate(state.settlements).map((payment) => [
      payment.date, group(payment.groupId), person(payment.fromId), person(payment.toId), centsToInput(payment.amount),
      payment.currency ?? homeOf(state, payment.groupId), payment.received === false ? "Not confirmed" : "Yes",
    ]),
  ]);
}

const CRC = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});
function checksum(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

export type TakeoutFile = { name: string; bytes: Uint8Array };

/** A plain zip without compression: photos are already compressed, and it needs no library. */
export function zip(files: TakeoutFile[]): Blob {
  const parts: Uint8Array[] = [];
  const index: Uint8Array[] = [];
  let offset = 0;
  for (const { name, bytes } of files) {
    const title = new TextEncoder().encode(name);
    // Version, UTF-8 names, no compression, midnight on 1 January 1980, then the sizes.
    const shared = new DataView(new ArrayBuffer(26));
    shared.setUint16(0, 20, true);
    shared.setUint16(2, 0x0800, true);
    shared.setUint16(8, 0x21, true);
    shared.setUint32(10, checksum(bytes), true);
    shared.setUint32(14, bytes.length, true);
    shared.setUint32(18, bytes.length, true);
    shared.setUint16(22, title.length, true);
    const common = new Uint8Array(shared.buffer);
    const local = new Uint8Array(30 + title.length);
    local.set([0x50, 0x4b, 3, 4]);
    local.set(common, 4);
    local.set(title, 30);
    const entry = new Uint8Array(46 + title.length);
    entry.set([0x50, 0x4b, 1, 2, 20, 0]);
    entry.set(common, 6);
    new DataView(entry.buffer).setUint32(42, offset, true);
    entry.set(title, 46);
    parts.push(local, bytes);
    index.push(entry);
    offset += local.length + bytes.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, index.reduce((total, entry) => total + entry.length, 0), true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...index, new Uint8Array(end.buffer)] as BlobPart[], { type: "application/zip" });
}

const text = (name: string, value: string): TakeoutFile => ({ name, bytes: new TextEncoder().encode(value) });
/** Spreadsheets need the mark at the start to read accents correctly. */
export const csvFile = (csv: string) => `\uFEFF${csv}`;

/** Everything this person can see: costs, payments, the ledger itself, messages and receipt photos. */
export async function fullCopy(state: AppState, getToken: TokenProvider | null, tell: (progress: string) => void): Promise<{ file: Blob; missing: string[] }> {
  const files = [text("costs.csv", csvFile(costsCsv(state))), text("payments.csv", csvFile(paymentsCsv(state))), text("ledger.json", JSON.stringify(state, null, 2))];
  const missing: string[] = [];
  if (getToken) {
    tell("Getting messages…");
    try {
      const feed = await loadWholeSocial(getToken);
      if (feed.message) throw new Error(feed.message);
      files.push(text("messages.json", JSON.stringify(feed.items, null, 2)));
    } catch {
      missing.push("the messages");
    }
    const receipts = state.expenses.flatMap((expense) => expense.receipt ? [{ date: expense.date, receipt: expense.receipt }] : []);
    let failed = 0;
    for (const [index, { date, receipt }] of receipts.entries()) {
      tell(`Getting photo ${index + 1} of ${receipts.length}…`);
      try {
        const response = await fetch(`/api/receipts/${encodeURIComponent(receipt.id)}`, { headers: await authorizedHeaders(getToken), cache: "no-store" });
        if (!response.ok) throw new Error();
        const type = /png|webp/.exec(receipt.mimeType)?.[0] ?? "jpg";
        files.push({ name: `receipts/${date}-${receipt.id.replace(/[^\w-]/g, "")}.${type}`, bytes: new Uint8Array(await response.arrayBuffer()) });
      } catch {
        failed += 1;
      }
    }
    if (failed) missing.push(failed === 1 ? "1 receipt photo" : `${failed} receipt photos`);
  }
  return { file: zip(files), missing };
}
