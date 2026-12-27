import { useId, useState, type FormEvent } from "react";
import type { TokenProvider } from "../cloud";
import { said, startSpace } from "../spacesApi";

/** The form for a new space. Whoever fills it in becomes its owner. */
export function StartSpace({ getToken, yourName = "", onStarted }: { getToken: TokenProvider; yourName?: string; onStarted: (spaceId: string) => void }) {
  const fieldId = useId();
  const [name, setName] = useState("");
  const [me, setMe] = useState(yourName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !me.trim()) return setError("Enter a name for the space and your own name.");
    setBusy(true);
    setError("");
    try {
      onStarted((await startSpace(getToken, name, me)).spaceId);
    } catch (reason) {
      setError(said(reason));
      setBusy(false);
    }
  }

  return (
    <form className="start-space" onSubmit={(event) => void submit(event)}>
      <label className="field" htmlFor={`${fieldId}-name`}>
        <span>Name of the space</span>
        <input id={`${fieldId}-name`} type="text" value={name} maxLength={80} autoComplete="off" placeholder="e.g. Summer friends" onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="field" htmlFor={`${fieldId}-me`}>
        <span>Your name</span>
        <input id={`${fieldId}-me`} type="text" value={me} maxLength={80} autoComplete="given-name" onChange={(event) => setMe(event.target.value)} />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? "Starting…" : "Start the space"}</button>
    </form>
  );
}
