import { useId, useState, type KeyboardEvent } from "react";
import { AVATAR_COLORS } from "../seed";
import { uid, useStore } from "../store";

/** Adds someone by name without leaving the form it is in. */
export function AddPersonLine({ onAdded }: { onAdded: (personId: string) => void }) {
  const { state, dispatch } = useStore();
  const fieldId = useId();
  const [name, setName] = useState("");
  const [error, setError] = useState("");

  function add() {
    const trimmed = name.trim();
    if (!trimmed) return setError("Enter a name.");
    if (state.people.some((person) => person.name.toLowerCase() === trimmed.toLowerCase())) return setError("Someone here already has that name.");
    const id = uid();
    dispatch({ type: "addPerson", person: { id, name: trimmed, color: AVATAR_COLORS[state.people.length % AVATAR_COLORS.length] } });
    setName("");
    setError("");
    onAdded(id);
  }

  return (
    <div className="field">
      <label htmlFor={fieldId}>Someone new</label>
      <div className="add-person-line">
        <input id={fieldId} type="text" value={name} maxLength={80} autoComplete="off" placeholder="Their name" aria-describedby={error ? `${fieldId}-error` : undefined} aria-invalid={Boolean(error)}
          onChange={(event) => { setName(event.target.value); setError(""); }}
          onKeyDown={(event: KeyboardEvent) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
        <button className="btn btn-secondary" type="button" onClick={add}>Add</button>
      </div>
      {error && <p className="form-error" id={`${fieldId}-error`} role="alert">{error}</p>}
    </div>
  );
}
