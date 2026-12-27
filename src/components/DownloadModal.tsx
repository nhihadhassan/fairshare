import { useState } from "react";
import { saveFile } from "../saveFile";
import { useStore } from "../store";
import { costsCsv, csvFile, fullCopy } from "../takeout";
import { today } from "../utils/dates";
import { Modal } from "./Modal";

/** Everything the person can see, to keep. Made on their own device. */
export function DownloadModal({ onClose }: { onClose: () => void }) {
  const { state, getToken, cloud } = useStore();
  const [progress, setProgress] = useState("");
  const [message, setMessage] = useState<{ text: string; failed?: boolean } | null>(null);
  const day = today();

  async function everything() {
    setMessage(null);
    setProgress("Preparing…");
    try {
      const { file, missing } = await fullCopy(state, getToken, setProgress);
      saveFile(file, `fairshare-${day}.zip`);
      setMessage(missing.length
        ? { text: `Downloaded, but ${missing.join(" and ")} could not be included. Check your internet and download it again.`, failed: true }
        : { text: "Downloaded." });
    } catch {
      setMessage({ text: "The copy could not be made. Please try again.", failed: true });
    } finally {
      setProgress("");
    }
  }

  return (
    <Modal title="Download your data" variant="sheet" onClose={onClose} footer={<button type="button" className="btn btn-secondary" onClick={onClose}>Done</button>}>
      <div className="pay-sheet">
        <p>This is everything you can see in this space, including what other people added. Keep it private.</p>
        {cloud.pendingCount > 0 && <p className="field-help">Changes not saved online yet are included.</p>}
        <button type="button" className="btn btn-secondary" disabled={Boolean(progress)} onClick={() => { saveFile(new Blob([csvFile(costsCsv(state))], { type: "text/csv;charset=utf-8" }), `fairshare-costs-${day}.csv`); setMessage({ text: "Downloaded." }); }}>Costs as a spreadsheet</button>
        <button type="button" className="btn btn-secondary" disabled={Boolean(progress)} onClick={() => void everything()}>Everything in one file</button>
        <p className="field-help">The spreadsheet is a CSV file for Excel, Numbers or Google Sheets. Everything is a ZIP file that also has payments, messages and receipt photos.</p>
        {progress && <p role="status">{progress}</p>}
        {message && <p role={message.failed ? "alert" : "status"} className={message.failed ? "form-error" : undefined}>{message.text}</p>}
      </div>
    </Modal>
  );
}
