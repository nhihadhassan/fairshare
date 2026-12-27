import { useEffect, useState, type ReactNode } from "react";
import type { TokenProvider } from "../cloud";
import { acceptInvitation, lookAtInvitation, mySpaces, said, SpacesError } from "../spacesApi";
import type { InvitationPreview } from "../types";
import { DeleteAccount } from "./DeleteAccount";
import { SiteFooter } from "./SiteFooter";
import { StartSpace } from "./StartSpace";
import { UpdateNotice } from "./UpdateNotice";

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="auth-page">
      <main className="welcome">
        <UpdateNotice />
        <h1>{title}</h1>
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}

/** For someone signed in who is in no space yet. */
export function Welcome({ getToken, unsent, onOpen, onSample, onSignOut, onDeleted }: {
  getToken: TokenProvider;
  /** Changes still on this device from a space they were in. */
  unsent: number;
  onOpen: (spaceId: string) => void;
  onSample: () => void;
  onSignOut: (() => void) | null;
  onDeleted: () => Promise<void>;
}) {
  const [canStart, setCanStart] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let live = true;
    setError("");
    mySpaces(getToken).then((answer) => { if (live) setCanStart(answer.canStart); }).catch((reason) => { if (live) setError(said(reason)); });
    return () => { live = false; };
  }, [attempt, getToken]);

  return (
    <Page title="Welcome to FairShare">
      <p>You’re signed in, but you’re not in a space yet. A space is a private set of trips and groups that only the people invited to it can open.</p>
      {unsent > 0 && <p role="status">{unsent === 1 ? "1 unsent change is" : `${unsent} unsent changes are`} still on this device from a space you can no longer open. Signing out deletes {unsent === 1 ? "it" : "them"}.</p>}
      <div className="welcome-choices">
        <section aria-labelledby="welcome-start">
          <h2 id="welcome-start">Start a space</h2>
          {error ? <><p className="form-error" role="alert">{error}</p><button className="btn btn-secondary" type="button" onClick={() => setAttempt(attempt + 1)}>Try again</button></>
            : canStart === null ? <p role="status">Checking for room…</p>
              : canStart ? <StartSpace getToken={getToken} onStarted={onOpen} />
                : <p>New spaces are closed right now. You can still join one you’re invited to.</p>}
        </section>
        <section aria-labelledby="welcome-join">
          <h2 id="welcome-join">Join someone’s space</h2>
          <p>Ask them for an invitation link or code, and open it on this phone or computer.</p>
        </section>
        <section aria-labelledby="welcome-sample">
          <h2 id="welcome-sample">Look around first</h2>
          <p>Try everything on a made-up trip. Nothing you do there is saved.</p>
          <button className="btn btn-secondary" type="button" onClick={onSample}>Open the sample trip</button>
        </section>
      </div>
      <div className="welcome-account">
        {onSignOut && <button className="btn btn-secondary" type="button" onClick={onSignOut}>Sign out</button>}
        <button className="btn-link-danger" type="button" onClick={() => setDeleting(true)}>Delete my account</button>
      </div>
      {deleting && <DeleteAccount getToken={getToken} onDeleted={onDeleted} onCancel={() => setDeleting(false)} />}
    </Page>
  );
}

/** Nobody joins anything just by opening a link. */
export function AcceptInvitation({ token, getToken, onOpen, onClose }: { token: string; getToken: TokenProvider; onOpen: (spaceId: string) => void; onClose: () => void }) {
  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  const [error, setError] = useState<{ text: string; final: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Used, cancelled or expired will not change by asking again. No internet will.
  const failed = (reason: unknown) => setError({ text: said(reason), final: reason instanceof SpacesError && [400, 404, 409].includes(reason.status) });

  useEffect(() => {
    let live = true;
    setError(null);
    lookAtInvitation(getToken, token).then((answer) => { if (live) setPreview(answer); }).catch((reason) => { if (live) failed(reason); });
    return () => { live = false; };
  }, [attempt, getToken, token]);

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      onOpen((await acceptInvitation(getToken, token)).spaceId);
    } catch (reason) {
      failed(reason);
      setBusy(false);
    }
  }

  return (
    <Page title={preview ? `Join ${preview.spaceName}?` : "Your invitation"}>
      {preview ? <>
        <p><strong>{preview.ownerName}</strong> invited you to <strong>{preview.spaceName}</strong> as <strong>{preview.personName}</strong>.</p>
        <p>You’ll see every group {preview.personName} is in, and people in those groups can see what you add. If you’re not {preview.personName}, don’t accept: ask for an invitation of your own.</p>
      </> : !error && <p role="status">Opening your invitation…</p>}
      {error && <p className="form-error" role="alert">{error.text}</p>}
      <div className="welcome-account">
        {error?.final ? <button className="btn btn-primary" type="button" onClick={onClose}>Continue to FairShare</button> : <>
          {preview && <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void accept()}>{busy ? "Joining…" : `Join as ${preview.personName}`}</button>}
          {error && !preview && <button className="btn btn-primary" type="button" onClick={() => setAttempt(attempt + 1)}>Try again</button>}
          <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>Not now</button>
        </>}
      </div>
    </Page>
  );
}
