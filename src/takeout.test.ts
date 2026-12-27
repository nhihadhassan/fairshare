import { afterEach, expect, it, vi } from "vitest";
import { sampleState } from "./sample";
import { seedState } from "./seed";
import { costsCsv, fullCopy, paymentsCsv, zip } from "./takeout";
import type { AppState } from "./types";

afterEach(() => vi.unstubAllGlobals());

const rows = (csv: string) => csv.split("\n").map((line) => line.slice(1, -1).split('","'));
const cents = (value: string) => Math.round(Number(value) * 100);

/** Reads the zip back the way an unzip program does: from the list at its end. */
async function open(file: Blob) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const files = new Map<string, Uint8Array>();
  let at = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0; left -= 1) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const size = view.getUint32(at + 24, true), nameLength = view.getUint16(at + 28, true), start = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    expect(view.getUint32(start, true)).toBe(0x04034b50);
    files.set(name, bytes.slice(start + 30 + nameLength, start + 30 + nameLength + size));
    at += 46 + nameLength;
  }
  return files;
}

it("lists every cost with shares that add up to it", () => {
  const state = seedState();
  const [head, ...costs] = rows(costsCsv(state));
  expect(costs).toHaveLength(state.expenses.length);
  for (const row of costs) {
    const amount = cents(row[head.indexOf("Amount")]);
    for (const kind of ["paid", "owes"]) expect(head.reduce((sum, title, index) => title.endsWith(` ${kind}`) ? sum + cents(row[index] || "0") : sum, 0)).toBe(amount);
  }
  expect(rows(paymentsCsv(state))[1]).toEqual(["2027-01-18", "Coastal Weekend", "Sam", "Alex", "50.00", "CAD", "Yes"]);
});

it("keeps text that looks like a formula as text", () => {
  const state = seedState();
  state.expenses = [{ ...state.expenses[0], description: "=HYPERLINK(\"http://x\")", notes: "+1" }];
  expect(costsCsv(state)).toContain(`"'=HYPERLINK(""http://x"")"`);
  expect(costsCsv(state)).toContain(`"'+1"`);
});

const withReceipts = (): AppState => {
  const state = seedState();
  state.expenses = state.expenses.slice(0, 2).map((expense, index) => ({ ...expense, receipt: { id: `../photo-${index}`, mimeType: "image/jpeg", createdBy: "me" } as never }));
  return state;
};

it("makes a zip with the ledger, messages and photos, and says what is missing", async () => {
  vi.stubGlobal("fetch", async (path: string) => path.startsWith("/api/social")
    ? Response.json({ items: [{ body: "Olá" }], unread: 0, readOnly: false })
    : path.endsWith("photo-0") ? new Response(new Uint8Array([1, 2, 3])) : new Response("", { status: 500 }));
  const { file, missing } = await fullCopy(withReceipts(), async () => "token", () => undefined);
  const files = await open(file);
  expect([...files.keys()]).toEqual(["costs.csv", "payments.csv", "ledger.json", "messages.json", "receipts/2027-01-15-photo-0.jpg"]);
  expect([...files.get("receipts/2027-01-15-photo-0.jpg")!]).toEqual([1, 2, 3]);
  expect(JSON.parse(new TextDecoder().decode(files.get("messages.json")))).toEqual([{ body: "Olá" }]);
  expect(missing).toEqual(["1 receipt photo"]);
});

it("does not call a copy whole when the messages could not be read", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ items: [], message: "Discussion is temporarily read-only." }));
  expect((await fullCopy(seedState(), async () => "token", () => undefined)).missing).toEqual(["the messages"]);
});

it("uses the standard zip checksum", async () => {
  const bytes = new Uint8Array(await zip([{ name: "a", bytes: new TextEncoder().encode("123456789") }]).arrayBuffer());
  expect(new DataView(bytes.buffer).getUint32(14, true)).toBe(0xcbf43926);
});

it("puts the sample trip around today, whenever that is", () => {
  for (const today of ["2027-01-16", "2027-07-01", "2030-12-31"]) {
    const { groups, expenses } = sampleState(today);
    expect(groups[0].startDate! <= today && today <= groups[0].endDate!).toBe(true);
    expect(expenses.every((expense) => /^\d{4}-\d\d-\d\d$/.test(expense.date))).toBe(true);
    expect(sampleState(today).expenses.map((item) => item.amount)).toEqual(seedState().expenses.map((item) => item.amount));
  }
});
