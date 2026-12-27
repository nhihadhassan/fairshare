import { useEffect, useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import { forgetSpace } from "../offline";
import { deleteSpace, leaveSpace, mySpaces, renameSpace, said, saveLimits } from "../spacesApi";
import { deviceKey, FIRST_SPACE } from "../space";
import { useStore } from "../store";
import type { AppLimits, SpacesAnswer } from "../types";
import { DeleteAccount } from "./DeleteAccount";
import { ConfirmDialog, TextPromptDialog, TypeToConfirmDialog } from "./Dialog";
import { Modal } from "./Modal";
import { StartSpace } from "./StartSpace";

type Asking = "rename" | "leave" | "delete" | "account" | "start" | null;

/** Every space this account can open, and the way out of each. */
export function SpacesModal({ onClose }: { onClose: () => void }) {
  const { getToken, session, cloud, openSpace, forgetAccount } = useStore();
  const navigate = useNavigate();
  const [answer, setAnswer] = useState<SpacesAnswer | null>(null);
  const [asking, setAsking] = useState<Asking>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const here = session.spaceId ?? FIRST_SPACE;
  const current = answer?.spaces.find((space) => space.id === here);
  const isOwner = session.role === "owner";
  const unsent = cloud.pendingCount > 0;

  useEffect(() => {
    if (!getToken) return;
    let live = true;
    mySpaces(getToken).then((found) => { if (live) setAnswer(found); }).catch((reason) => { if (live) setError(said(reason)); });
    return () => { live = false; };
  }, [getToken]);
  if (!getToken || !openSpace) return null;
  /** Always on the first page: a trip's address means nothing in another space. */
  const goTo = (space: string | null) => { onClose(); navigate("/"); openSpace(space); };

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); setAsking(null); } catch (reason) { setError(said(reason)); } finally { setBusy(false); }
  }
  const out = (action: typeof leaveSpace) => run(async () => {
    await action(getToken, here);
    // Nothing kept here for it can be sent any more.
    await forgetSpace(deviceKey(session.accountId, session.spaceId)).catch(() => undefined);
    goTo(null);
  });

  if (asking === "rename") return <TextPromptDialog title="Rename this space" label="Name" confirmLabel="Rename" initialValue={current?.name} onCancel={() => setAsking(null)} onConfirm={(name) => void run(async () => {
    await renameSpace(getToken, here, name);
    setAnswer(await mySpaces(getToken));
  })} />;
  if (asking === "leave") return <ConfirmDialog title={`Leave ${current?.name ?? "this space"}?`} description={`You won’t be able to open it again unless you’re invited again. The costs you shared and your name stay for the others.${unsent ? " Changes that haven’t been sent yet are deleted from this device." : ""}`} confirmLabel="Leave" tone="danger" onCancel={() => setAsking(null)} onConfirm={() => void out(leaveSpace)} />;
  if (asking === "delete") return <TypeToConfirmDialog title={`Delete ${current?.name ?? "this space"}?`} description="Every group, cost, payment, photo, message, backup and the whole history are deleted for everyone in it. Phones that have it saved lose their copy the next time they are online. This can’t be undone." word={current?.name ?? "delete"} confirmLabel={busy ? "Deleting…" : "Delete the space"} busy={busy} error={error} onCancel={() => { setAsking(null); setError(""); }} onConfirm={() => void out(deleteSpace)} />;
  if (asking === "account" && forgetAccount) return <DeleteAccount getToken={getToken} onDeleted={forgetAccount} onCancel={() => setAsking(null)} />;

  return (
    <Modal title="Spaces and account" variant="sheet" onClose={onClose} footer={<button type="button" className="btn btn-secondary" onClick={onClose}>Done</button>}>
      {error && <p className="form-error" role="alert">{error}</p>}
      {!answer && !error && <p role="status">Getting your spaces…</p>}
      {answer && <>
        <p>A space is a private set of trips and groups. People in one never see another.</p>
        <ul className="space-list">
          {answer.spaces.map((space) => (
            <li key={space.id}>
              <button type="button" aria-current={space.id === here ? "true" : undefined} onClick={() => space.id === here ? onClose() : goTo(space.id)}>
                <strong>{space.name}</strong>
                <small>{space.id === here ? "Open now" : "Tap to open"}{space.role === "owner" ? ", you own it" : ""}</small>
              </button>
            </li>
          ))}
        </ul>
        {unsent && <p className="field-help">Changes waiting here are kept, and sent when you open this space again.</p>}
        {asking === "start" ? <StartSpace getToken={getToken} yourName={session.displayName} onStarted={goTo} /> : (
          <div className="space-actions">
            {answer.canStart && <button className="btn btn-secondary" type="button" onClick={() => setAsking("start")}>Start another space</button>}
            {isOwner && <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => setAsking("rename")}>Rename this space</button>}
            {!isOwner && <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => setAsking("leave")}>Leave this space</button>}
            {isOwner && here !== FIRST_SPACE && <button className="btn-link-danger" type="button" disabled={busy} onClick={() => setAsking("delete")}>Delete this space</button>}
            {!answer.limits && forgetAccount && <button className="btn-link-danger" type="button" onClick={() => setAsking("account")}>Delete my account</button>}
          </div>
        )}
        {answer.limits && <Limits limits={answer.limits} onSave={(open, emails) => saveLimits(getToken, open, emails).then(setAnswer)} />}
      </>}
    </Modal>
  );
}

/** Only for whoever runs FairShare: who may start a space. */
function Limits({ limits, onSave }: { limits: AppLimits; onSave: (open: boolean, earlyEmails: string[]) => Promise<void> }) {
  const fieldId = useId();
  const [open, setOpen] = useState(limits.open);
  const [emails, setEmails] = useState(limits.earlyEmails.join("\n"));
  const [message, setMessage] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      await onSave(open, emails.split(/[\s,;]+/).filter(Boolean));
      setMessage({ text: "Saved." });
    } catch (reason) {
      setMessage({ text: said(reason), failed: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-limits" aria-labelledby={`${fieldId}-title`}>
      <h3 id={`${fieldId}-title`}>Who can start a space</h3>
      <p>{limits.accounts} of {limits.maxAccounts} accounts and {limits.spaces} of {limits.maxSpaces} spaces are in use. You can’t see what is in other people’s spaces.</p>
      <label className="toggle-line"><input type="checkbox" checked={open} onChange={(event) => setOpen(event.target.checked)} /> Anyone can start a space while there is room</label>
      <label className="field" htmlFor={`${fieldId}-early`}>
        <span>People who can start one before that, by email</span>
        <textarea id={`${fieldId}-early`} rows={3} value={emails} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(event) => setEmails(event.target.value)} />
      </label>
      {message && <p role={message.failed ? "alert" : "status"} className={message.failed ? "form-error" : undefined}>{message.text}</p>}
      <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
    </section>
  );
}
