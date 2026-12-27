import { useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AVATAR_COLORS } from "../seed";
import { balancesOf, batchesFor, readSplitwise, type SplitwiseFile } from "../splitwise";
import { uid, useStore } from "../store";
import type { Group } from "../types";
import { guessCategory, type SelectableExpenseCategory } from "../utils/categories";
import { formatMoney } from "../utils/money";
import { Modal } from "./Modal";

const NEW = "new";
/** Splitwise's own names, where a guess from the description would miss. */
const CATEGORY: Array<[RegExp, SelectableExpenseCategory]> = [
  [/grocer/, "groceries"], [/dining|food/, "food"], [/liquor/, "drinks"], [/hotel|rent|mortgage/, "lodging"], [/plane|flight/, "flights"],
  [/gas\/fuel/, "gas"], [/^car$/, "car-rental"], [/taxi|bus|train|parking|bicycle|transport/, "transit"],
  [/movie|music|game|sport|entertain/, "activities"], [/cloth|gift|electronic|furniture|household|pets/, "shopping"],
];
const categoryFor = (category: string, description: string) => CATEGORY.find(([words]) => words.test(category.toLowerCase()))?.[1] ?? guessCategory(description);

/** Brings one Splitwise group into a new group here. Nothing leaves the phone until it is confirmed. */
export function ImportModal({ onClose }: { onClose: () => void }) {
  const { state, dispatch, currentPersonId, peopleById, session } = useStore();
  const navigate = useNavigate();
  const fieldId = useId();
  const [file, setFile] = useState<SplitwiseFile | null>(null);
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("");
  const [who, setWho] = useState<Record<string, string>>({});
  const [error, setError] = useState("");

  async function choose(chosen: File | undefined) {
    if (!chosen) return;
    setError("");
    try {
      if (chosen.size > 2_000_000) throw new Error("This file is too large to be a Splitwise export.");
      const read = readSplitwise(await chosen.text());
      if (!read.rows.length) throw new Error("There is nothing to bring in from this file.");
      const most = (code: string) => read.rows.filter((row) => row.currency === code).length;
      const same = (person: { name: string }, column: string) => person.name.trim().toLowerCase() === column.toLowerCase();
      const guesses = read.people.map((column) => [column, state.people.find((person) => same(person, column))?.id ?? NEW] as const);
      setFile(read);
      setCurrency([...read.currencies].sort((a, b) => most(b) - most(a))[0]);
      setName(chosen.name.replace(/\.csv$/i, "").replace(/[-_]+/g, " ").replace(/\s*(20\d\d \d\d \d\d )?export$/i, "").trim().slice(0, 80) || "From Splitwise");
      setWho(Object.fromEntries(guesses));
    } catch (reason) {
      setFile(null);
      setError(reason instanceof Error ? reason.message : "This file could not be read.");
    }
  }

  const rows = file?.rows.filter((row) => row.currency === currency) ?? [];
  const balances = balancesOf(rows, currency);

  function bringIn() {
    if (!file) return;
    const matched = Object.values(who).filter((id) => id !== NEW);
    if (!name.trim()) return setError("Give the group a name.");
    if (!matched.includes(currentPersonId)) return setError("Choose which of these people is you.");
    if (new Set(matched).size !== matched.length) return setError("Two names are matched to the same person.");
    try {
      const now = Date.now();
      const ids: Record<string, string> = {};
      const added = file.people.filter((column) => who[column] === NEW);
      const taken = added.find((column) => state.people.some((person) => person.name.toLowerCase() === column.toLowerCase()));
      if (taken) throw new Error(`Someone here is already called ${taken}. Match that name to them instead.`);
      file.people.forEach((column) => { ids[column] = who[column] === NEW ? uid() : who[column]; });
      const groupId = uid();
      const batches = batchesFor(file.rows, { groupId, currency, personFor: (column) => ids[column], categoryFor, you: currentPersonId, now });
      added.forEach((column, index) => dispatch({ type: "addPerson", person: { id: ids[column], name: column.slice(0, 80), color: AVATAR_COLORS[(state.people.length + index) % AVATAR_COLORS.length] } }));
      const group: Group = { id: groupId, name: name.trim(), type: "other", memberIds: file.people.map((column) => ids[column]), simplifyDebts: true, createdAt: now, homeCurrency: currency };
      dispatch({ type: "addGroup", group });
      batches.forEach((batch) => dispatch({ type: "addCosts", groupId, ...batch }));
      onClose();
      navigate(`/groups/${groupId}?view=balances`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "This could not be brought in.");
    }
  }

  return (
    <Modal
      title="Bring in from Splitwise"
      onClose={onClose}
      footer={<>
        <button className="btn btn-secondary" type="button" onClick={onClose}>Cancel</button>
        {file && <button className="btn btn-primary" type="button" onClick={bringIn}>Bring in {rows.length} {rows.length === 1 ? "entry" : "entries"}</button>}
      </>}
    >
      {error && <div className="form-error" role="alert">{error}</div>}
      <p>In Splitwise, open a group’s settings and choose <strong>Export as spreadsheet</strong>. Then choose that file here. It becomes a new group, and nothing changes in Splitwise.</p>
      <div className="field">
        <label className="btn btn-secondary receipt-picker">
          {file ? "Choose another file" : "Choose the file"}
          <input type="file" accept=".csv,text/csv" onChange={(event) => { void choose(event.target.files?.[0]); event.target.value = ""; }} />
        </label>
      </div>
      {file && <>
        <div className="field">
          <label htmlFor={`${fieldId}-name`}>Group name</label>
          <input id={`${fieldId}-name`} type="text" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
        </div>
        {file.currencies.length > 1 && (
          <div className="field">
            <label htmlFor={`${fieldId}-currency`}>Currency</label>
            <select id={`${fieldId}-currency`} value={currency} onChange={(event) => setCurrency(event.target.value)}>
              {file.currencies.map((code) => <option key={code} value={code}>{code}, {file.rows.filter((row) => row.currency === code).length} entries</option>)}
            </select>
            <small className="field-help">A group keeps one currency. Bring the file in once more for each of the others.</small>
          </div>
        )}
        <fieldset className="import-people">
          <legend>Who is who</legend>
          {file.people.map((column) => {
            const balance = balances.get(column) ?? 0;
            return (
              <label key={column}>
                <span><strong>{column}</strong><small>{balance === 0 ? "Settled up" : `${balance > 0 ? "Gets back" : "Owes"} ${formatMoney(Math.abs(balance), currency)}`}</small></span>
                <select aria-label={`${column} is`} value={who[column]} onChange={(event) => { setWho({ ...who, [column]: event.target.value }); setError(""); }}>
                  <option value={NEW}>Someone new</option>
                  {state.people.map((person) => <option key={person.id} value={person.id}>{person.id === currentPersonId ? `You (${peopleById.get(currentPersonId)?.name})` : person.name}</option>)}
                </select>
              </label>
            );
          })}
        </fieldset>
        <p className="field-help">Check these balances against Splitwise before you go on. Splitwise’s file doesn’t say who paid when several people did, so those costs show a likely split. The balances are exact.</p>
        {file.skipped.length > 0 && (
          <details>
            <summary>{file.skipped.length} {file.skipped.length === 1 ? "line" : "lines"} left out</summary>
            <ul>{file.skipped.map((row) => <li key={row.line}>Line {row.line}, {row.what}: {row.why}</li>)}</ul>
          </details>
        )}
        {session.accountId !== "local-owner" && file.people.some((column) => who[column] === NEW) && <p className="field-help">New people don’t need an account. You can invite them later.</p>}
      </>}
    </Modal>
  );
}
