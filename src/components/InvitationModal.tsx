import { useEffect, useId, useState } from "react";
import { NEW_SITE_URL } from "../site";
import { useStore } from "../store";
import type { Person } from "../types";
import { Avatar } from "./Avatar";
import { ConfirmDialog } from "./Dialog";
import { Modal } from "./Modal";
import { authorizedHeaders } from "../cloud";

type PendingInvitation = { id: string; emailAddress: string; personId: string };
type Sent = { personId: string; name: string; emailAddress: string; id?: string; url?: string };

/** The phone's own share menu where there is one, otherwise the clipboard. */
function ShareLink({ text, url, label }: { text: string; url: string; label: string }) {
  const [said, setSaid] = useState("");
  const canShare = typeof navigator.share === "function";
  async function share() {
    try {
      if (canShare) await navigator.share({ text, url });
      else {
        await navigator.clipboard.writeText(`${text} ${url}`);
        setSaid("Copied.");
      }
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === "AbortError")) setSaid("That didn’t work. Hold the link below to copy it.");
    }
  }
  return (
    <>
      <button className="btn btn-secondary" type="button" onClick={() => void share()}>{canShare ? `Share ${label}` : `Copy ${label}`}</button>
      {said && <p role="status">{said}</p>}
      {said.startsWith("That") && <p className="invite-link">{url}</p>}
    </>
  );
}

export function InvitationModal({ onClose }: { onClose: () => void }) {
  const { state, currentPersonId, getToken, cloud } = useStore();
  const fieldId = useId();
  const people = state.people.filter((person) => !person.claimed && person.id !== currentPersonId);
  const joined = state.people.filter((person) => person.claimed && person.id !== currentPersonId);
  const [personId, setPersonId] = useState(people[0]?.id ?? "");
  const [email, setEmail] = useState(people[0]?.email ?? "");
  const [saving, setSaving] = useState(false);
  const [sent, setSent] = useState<Sent | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<PendingInvitation[]>([]);
  const [cancelling, setCancelling] = useState(false);
  const [removing, setRemoving] = useState<Person | null>(null);
  const [notice, setNotice] = useState("");
  const chosen = people.find((person) => person.id === personId);
  const waiting = pending.find((invitation) => invitation.personId === personId);
  const next = people.find((person) => person.id !== sent?.personId && !pending.some((invitation) => invitation.personId === person.id));

  async function request<T>(method: "GET" | "POST" | "DELETE", body?: unknown): Promise<T> {
    const response = await fetch("/api/invitations", {
      method,
      headers: { "Content-Type": "application/json", ...(getToken && await authorizedHeaders(getToken)) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json().catch(() => null) as (T & { error?: string }) | null;
    if (!response.ok || !result) throw new Error(result?.error ?? "That didn’t work. Please try again.");
    return result;
  }

  useEffect(() => {
    let closed = false;
    // Only extra information: inviting still works if the list can't be loaded.
    request<{ invitations: PendingInvitation[] }>("GET")
      .then((result) => { if (!closed) setPending(result.invitations); })
      .catch(() => {});
    return () => { closed = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function choose(id: string) {
    setPersonId(id);
    setEmail(people.find((person) => person.id === id)?.email ?? "");
    setSent(null);
    setError("");
    setNotice("");
  }

  async function cancel(invitation: { id: string; emailAddress: string }) {
    setCancelling(true);
    setError("");
    try {
      await request("DELETE", { id: invitation.id });
      setPending((list) => list.filter((item) => item.id !== invitation.id));
      setSent(null);
      setNotice(`Invitation to ${invitation.emailAddress} cancelled. Its link no longer works.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Invitation could not be cancelled.");
    } finally {
      setCancelling(false);
    }
  }

  async function remove(person: Person) {
    setRemoving(null);
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await request("DELETE", { personId: person.id });
      setNotice(`${person.name} can’t open FairShare any more. Their costs are still here.`);
      void cloud.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Access could not be removed.");
    } finally {
      setSaving(false);
    }
  }

  async function send() {
    if (!getToken || !chosen || !/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError("Choose a person and enter a valid email address.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await request<{ id?: string; emailAddress: string; url?: string; status: string }>("POST", { personId: chosen.id, email: email.trim() });
      const { id, emailAddress, url } = result;
      setPending((list) => [...list.filter((item) => item.personId !== chosen.id), ...(id ? [{ id, emailAddress, personId: chosen.id }] : [])]);
      setSent({ personId: chosen.id, name: chosen.name, emailAddress, id, url });
      // They already had a sign-in, so they are connected now.
      if (!id) void cloud.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Invitation could not be sent.");
    } finally {
      setSaving(false);
    }
  }

  if (removing) {
    return (
      <ConfirmDialog
        title={`Remove ${removing.name}’s access?`}
        description={`${removing.name} is signed out and can’t open FairShare again unless you invite them again. Their costs, payments and balances stay. Changes still waiting on their phone won’t be saved.`}
        confirmLabel="Remove access"
        tone="danger"
        onConfirm={() => void remove(removing)}
        onCancel={() => setRemoving(null)}
      />
    );
  }
  return (
    <Modal
      title="People and invitations"
      onClose={onClose}
      footer={sent ? (
        <>
          {next && <button className="btn btn-secondary" type="button" onClick={() => choose(next.id)}>Invite someone else</button>}
          <button className="btn btn-primary" type="button" onClick={onClose}>Done</button>
        </>
      ) : (
        <>
          <button className="btn btn-secondary" type="button" onClick={onClose}>Close</button>
          {people.length > 0 && <button className="btn btn-primary" type="button" onClick={() => void send()} disabled={saving}>{saving ? "Working…" : "Send invitation"}</button>}
        </>
      )}
    >
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {sent ? sent.id ? (
        <>
          <p role="status">Invitation sent to <strong>{sent.emailAddress}</strong>. It works once, for seven days.</p>
          {sent.url && (
            <>
              <p>Emails can land in junk, so you can also send the link yourself. Whoever opens it first becomes {sent.name}, so send it only to them.</p>
              <ShareLink label="invitation link" text={`${sent.name}, here is your FairShare invitation:`} url={sent.url} />
            </>
          )}
          <p>
            Wrong address?{" "}
            <button className="btn btn-secondary" type="button" onClick={() => void cancel({ id: sent.id!, emailAddress: sent.emailAddress })} disabled={cancelling}>
              {cancelling ? "Cancelling…" : "Cancel invitation"}
            </button>
          </p>
        </>
      ) : (
        <>
          <p role="status"><strong>{sent.emailAddress}</strong> already had a sign-in, so {sent.name} is connected now. No email was sent: tell them to open FairShare and sign in.</p>
          <ShareLink label="FairShare’s address" text="You can open FairShare now. Sign in with your email:" url={NEW_SITE_URL} />
        </>
      ) : people.length === 0 ? (
        <p className="empty-inline">Everyone here already has an account.</p>
      ) : (
        <>
          <label className="field" htmlFor={`${fieldId}-person`}>
            <span>Invite as</span>
            <select id={`${fieldId}-person`} value={personId} onChange={(event) => choose(event.target.value)}>
              {!chosen && <option value="">Choose a person</option>}
              {people.map((person) => <option value={person.id} key={person.id}>{person.name}</option>)}
            </select>
          </label>
          {chosen && (
            <div className="invite-person-preview">
              <Avatar person={chosen} size={32} />
              <span>This account will belong to this person only. They’ll see every trip that includes them.</span>
            </div>
          )}
          {waiting && (
            <p>
              Already invited at <strong>{waiting.emailAddress}</strong>. Sending again replaces that invitation.{" "}
              <button className="btn btn-secondary" type="button" onClick={() => void cancel(waiting)} disabled={cancelling || saving}>
                {cancelling ? "Cancelling…" : "Cancel invitation"}
              </button>
            </p>
          )}
          <label className="field" htmlFor={`${fieldId}-email`}>
            <span>Email address</span>
            <input id={`${fieldId}-email`} type="email" autoComplete="off" autoCapitalize="none" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="friend@example.com" />
          </label>
        </>
      )}
      {!sent && joined.length > 0 && (
        <section className="invite-joined" aria-labelledby={`${fieldId}-joined`}>
          <h3 id={`${fieldId}-joined`}>Has an account</h3>
          <ul>
            {joined.map((person) => (
              <li key={person.id}>
                <Avatar person={person} size={32} />
                <span>{person.name}</span>
                <button className="btn btn-secondary" type="button" disabled={saving} aria-label={`Remove ${person.name}’s access`} onClick={() => setRemoving(person)}>Remove access</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Modal>
  );
}
