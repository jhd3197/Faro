import { useId, useRef, type ReactNode } from "react";
import { useDialog } from "../hooks/useDialog";
import { shouldConfirmOnEnter } from "../lib/keys";

interface Props {
  title: ReactNode;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive,
  onClose,
  onConfirm,
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialog(panelRef, { onClose });
  const confirm = () => {
    onConfirm();
    onClose();
  };
  return (
    <div
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // A focused button handles its own Enter (Cancel stays Cancel).
          if (!shouldConfirmOnEnter(e)) return;
          e.preventDefault();
          confirm();
        }}
        className="anim-modal w-[26rem] max-w-[92vw] rounded-xl border border-border bg-bg-panel p-5 shadow-elev-3"
      >
        <div id={titleId} className="mb-2 text-sm font-semibold">{title}</div>
        <div className="mb-4 whitespace-pre-line text-sm text-text-muted">
          {message}
        </div>
        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-md border border-border px-3.5 py-1.5 text-sm hover:bg-bg-hover"
          >
            {cancelLabel}
          </button>
          <button
            onClick={confirm}
            className={
              destructive
                ? "rounded-md bg-danger px-3.5 py-1.5 text-sm font-medium text-white hover:opacity-90"
                : "btn-accent rounded-md px-3.5 py-1.5 text-sm font-medium text-white"
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
