import { useEffect, useState } from "react";
import { invitationLink } from "../invitationLink";
import { cancelInvitation, invitePerson, openInvitations, said } from "../spacesApi";
import { hasReachedCloud, useStore } from "../store";
import type { Person } from "../types";
import { AddPersonLine } from "./AddPersonLine";
import { Avatar } from "./Avatar";
import { QrCode } from "./QrCode";
import { ShareLink } from "./ShareLink";

const until = (date: string) => new Date(date).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

/** One link for each person who has no account yet. */
export function InviteByLink({ people }: { people: Person[] }) {
  const { getToken, cloud } = useStore();
  const [open, setOpen] = useState<Record<string, string>>({});
  const [made, setMade] = useState<{ person: Person; url: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!getToken) return;
    let live = true;
    // Only extra information: inviting works without it.
    openInvitations(getToken).then(({ invitations }) => { if (live) setOpen(Object.fromEntries(invitations.map((item) => [item.personId, item.expiresAt]))); }).catch(() => undefined);
    return () => { live = false; };
  }, [getToken]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); } catch (reason) { setError(said(reason)); } finally { setBusy(false); }
  }

  const invite = (person: Person) => run(async () => {
    const { token, expiresAt } = await invitePerson(getToken!, person.id);
    setOpen((all) => ({ ...all, [person.id]: expiresAt }));
    setMade({ person, url: invitationLink(token), expiresAt });
  });
  const cancel = (person: Person) => run(async () => {
    await cancelInvitation(getToken!, person.id);
    setOpen(({ [person.id]: _gone, ...rest }) => rest);
    setMade(null);
    setNotice(`${person.name}’s invitation is cancelled. Its link no longer works.`);
  });

  // Someone just added exists only here until the change has been saved.
  const saving = !hasReachedCloud(cloud.status) || cloud.queuedCount > 0;
  if (made) {
    return (
      <div className="pay-sheet">
        <p role="status">This link is for <strong>{made.person.name}</strong>. It works once, until {until(made.expiresAt)}.</p>
        <QrCode value={made.url} label={`Code that opens ${made.person.name}’s invitation`} />
        <p>If you’re together, let them point their camera at it. Whoever accepts it becomes {made.person.name} here, so give it only to them.</p>
        <ShareLink label="invitation link" text={`${made.person.name}, here is your FairShare invitation:`} url={made.url} />
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => void cancel(made.person)}>Cancel this invitation</button>
        <button className="btn btn-secondary" type="button" onClick={() => setMade(null)}>Invite someone else</button>
      </div>
    );
  }
  return (
    <>
      <p>Each person gets a link of their own. They sign in, and then see every group they are in.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {people.length > 0 && (
        <ul className="invite-people">
          {people.map((person) => (
            <li key={person.id}>
              <Avatar person={person} size={32} />
              <span>{person.name}{open[person.id] && <small>Invited until {until(open[person.id])}</small>}</span>
              {open[person.id] && <button className="btn btn-secondary" type="button" disabled={busy} aria-label={`Cancel ${person.name}’s invitation`} onClick={() => void cancel(person)}>Cancel</button>}
              <button className="btn btn-secondary" type="button" disabled={busy || saving} aria-label={open[person.id] ? `Make a new link for ${person.name}` : `Invite ${person.name}`} onClick={() => void invite(person)}>{open[person.id] ? "New link" : "Invite"}</button>
            </li>
          ))}
        </ul>
      )}
      {saving && <p className="field-help" role="status">Inviting works once your changes are saved online.</p>}
      <AddPersonLine onAdded={() => setNotice("Added. Now you can invite them.")} />
    </>
  );
}
