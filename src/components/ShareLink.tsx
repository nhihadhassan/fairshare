import { useState } from "react";

/** The phone's own share menu where there is one, otherwise the clipboard. */
export function ShareLink({ text, url, label }: { text: string; url: string; label: string }) {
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
