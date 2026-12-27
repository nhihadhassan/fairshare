import { useId, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { Modal } from "./Modal";

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  tone = "default",
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      title={title}
      description={description}
      tone={tone}
      onClose={onCancel}
      initialFocusRef={cancelRef}
      footer={(
        <>
          <button ref={cancelRef} className="btn btn-secondary" type="button" onClick={onCancel}>{cancelLabel}</button>
          <button className={`btn ${tone === "danger" ? "btn-danger" : "btn-primary"}`} type="button" onClick={onConfirm}>{confirmLabel}</button>
        </>
      )}
    >
      {null}
    </Modal>
  );
}

export function TextPromptDialog({
  title,
  description,
  label,
  confirmLabel,
  initialValue = "",
  multiline = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  description?: string;
  label: string;
  confirmLabel: string;
  initialValue?: string;
  multiline?: boolean;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fieldId = useId();

  function submit() {
    const clean = value.trim();
    if (!clean) {
      setError(`${label} is required.`);
      return;
    }
    onConfirm(clean);
  }

  const fieldProps = {
    id: fieldId,
    value,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setValue(event.target.value);
      if (error) setError("");
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        submit();
      }
    },
  };

  return (
    <Modal
      title={title}
      description={description}
      onClose={onCancel}
      initialFocusRef={multiline ? textareaRef : inputRef}
      footer={(
        <>
          <button className="btn btn-secondary" type="button" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" type="button" onClick={submit}>{confirmLabel}</button>
        </>
      )}
    >
      <label className="field" htmlFor={fieldId}>
        <span>{label}</span>
        {multiline
          ? <textarea {...fieldProps} ref={textareaRef} rows={4} />
          : <input {...fieldProps} ref={inputRef} type="text" />}
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
    </Modal>
  );
}

/** For what can't be undone: the button works only once the word has been typed. */
export function TypeToConfirmDialog({ title, description, word, confirmLabel, busy = false, error, onConfirm, onCancel }: {
  title: string;
  description: string;
  word: string;
  confirmLabel: string;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <Modal
      title={title}
      description={description}
      tone="danger"
      onClose={onCancel}
      closeDisabled={busy}
      initialFocusRef={inputRef}
      footer={(
        <>
          <button className="btn btn-secondary" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
          <button className="btn btn-danger" type="button" disabled={busy || typed.trim() !== word} onClick={onConfirm}>{confirmLabel}</button>
        </>
      )}
    >
      <label className="field">
        <span>Type <strong>{word}</strong> to confirm</span>
        <input ref={inputRef} type="text" value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" autoCapitalize="none" />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
    </Modal>
  );
}
