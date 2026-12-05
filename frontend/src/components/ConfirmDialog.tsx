import { useEffect, useRef } from "react";

export type ConfirmDialogTone = "default" | "danger";

export default function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  tone = "default",
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  tone?: ConfirmDialogTone;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    return () => previousFocus.current?.focus();
  }, []);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    const first = cancelRef.current;
    const last = confirmRef.current;
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="al-confirm-backdrop" data-testid="confirm-dialog"
         onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}>
      <section role="alertdialog" aria-modal="true" aria-labelledby="al-confirm-title"
               aria-describedby="al-confirm-message" className="al-confirm-dialog"
               onKeyDown={onKeyDown}>
        <div className="al-confirm-dialog__seal" aria-hidden="true">AL</div>
        <div>
          <h2 id="al-confirm-title">{title}</h2>
          <p id="al-confirm-message">{message}</p>
        </div>
        <div className="al-confirm-dialog__actions">
          <button ref={cancelRef} type="button" onClick={onCancel} data-testid="confirm-cancel">
            {cancelLabel}
          </button>
          <button ref={confirmRef} type="button" onClick={onConfirm} data-testid="confirm-accept"
                  className={tone === "danger" ? "is-danger" : "is-primary"}>
            {confirmLabel}
          </button>
        </div>
      </section>
    </div>
  );
}
