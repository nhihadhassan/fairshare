import { useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/** What each dialog was opened from, for one that is replaced by another, like a form that was still loading. */
const openedFrom = new WeakMap<Element, HTMLElement>();

function returnFocus(from: HTMLElement | null) {
  let target: HTMLElement | null | undefined = from;
  while (target && !target.isConnected) {
    const dialog: Element | null = target.closest("[role=dialog]");
    target = dialog && openedFrom.get(dialog);
  }
  target?.focus();
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  description,
  initialFocusRef,
  closeOnBackdrop = true,
  closeDisabled = false,
  variant = "default",
  tone = "default",
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  description?: ReactNode;
  initialFocusRef?: RefObject<HTMLElement | null>;
  closeOnBackdrop?: boolean;
  closeDisabled?: boolean;
  variant?: "default" | "sheet" | "wide";
  tone?: "default" | "danger";
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const returnFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // A dialog this one replaces hands focus back while it closes, so remember the field that asked for it.
  const autoFocusRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (returnFocusRef.current) openedFrom.set(dialog, returnFocusRef.current);
    const remember = () => { autoFocusRef.current ??= document.activeElement as HTMLElement; };
    if (dialog.contains(document.activeElement)) remember();
    dialog.addEventListener("focusin", remember, { once: true });
    return () => dialog.removeEventListener("focusin", remember);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    const appRoot = document.getElementById("root");
    const previousOverflow = document.body.style.overflow;
    const rootWasInert = appRoot?.inert ?? false;
    const previousAriaHidden = appRoot?.getAttribute("aria-hidden");

    document.body.style.overflow = "hidden";
    if (appRoot) {
      appRoot.inert = true;
      appRoot.setAttribute("aria-hidden", "true");
    }

    if (!dialog?.contains(document.activeElement)) {
      const initialFocus =
        initialFocusRef?.current ??
        autoFocusRef.current ??
        dialog?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
        dialog;
      initialFocus?.focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }

      if (e.key !== "Tab" || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        .filter((element) =>
          element.tabIndex >= 0 && !element.matches(":disabled") && !element.hidden
          && element.getAttribute("aria-hidden") !== "true" && element.getClientRects().length > 0,
        );
      if (focusable.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
      if (appRoot) {
        appRoot.inert = rootWasInert;
        if (previousAriaHidden == null) appRoot.removeAttribute("aria-hidden");
        else appRoot.setAttribute("aria-hidden", previousAriaHidden);
      }
      returnFocus(returnFocusRef.current);
    };
  }, [initialFocusRef]);

  // An iPhone lays its keyboard over the page, so a sheet has to lift itself above it.
  const backdropRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const screen = window.visualViewport;
    if (!screen) return;
    const lift = () => {
      const covered = screen.scale > 1.01 ? 0 : Math.max(0, window.innerHeight - screen.height - screen.offsetTop);
      backdropRef.current?.style.setProperty("--keyboard", `${Math.round(covered)}px`);
    };
    lift();
    screen.addEventListener("resize", lift);
    screen.addEventListener("scroll", lift);
    return () => { screen.removeEventListener("resize", lift); screen.removeEventListener("scroll", lift); };
  }, []);

  return createPortal(
    <div
      ref={backdropRef}
      className={`modal-backdrop modal-backdrop-${variant}`}
      onMouseDown={(e) => {
        if (!closeDisabled && closeOnBackdrop && e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        ref={dialogRef}
        className={`modal modal-${variant} modal-${tone}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
      >
        <div className="modal-header">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="close" onClick={() => onCloseRef.current()} disabled={closeDisabled} aria-label={`Close ${title}`}>
            ×
          </button>
        </div>
        <div className="modal-body">
          {description && <div className="modal-description" id={descriptionId}>{description}</div>}
          {children}
        </div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
