import { useState } from "react";
import type { TokenProvider } from "../cloud";
import { deleteAccount, said } from "../spacesApi";
import { TypeToConfirmDialog } from "./Dialog";

/** Says what goes and what stays before it asks. */
export function DeleteAccount({ getToken, onDeleted, onCancel }: { getToken: TokenProvider; onDeleted: () => Promise<void>; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    setBusy(true);
    setError("");
    try {
      await deleteAccount(getToken);
      await onDeleted();
    } catch (reason) {
      setError(said(reason));
      setBusy(false);
    }
  }
  return (
    <TypeToConfirmDialog
      title="Delete your account?"
      description="Your sign-in, and every space you own with its costs, history, photos and chat, are deleted for everyone in it. In spaces that belong to someone else, the costs you shared and your name stay, because other people’s balances depend on them. Download your data first if you want a copy. This can’t be undone."
      word="delete"
      confirmLabel={busy ? "Deleting…" : "Delete my account"}
      busy={busy}
      error={error}
      onConfirm={() => void run()}
      onCancel={onCancel}
    />
  );
}
