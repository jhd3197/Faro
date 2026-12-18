import { CheckCircle2, AlertCircle, Info, AlertTriangle, X, ExternalLink } from "lucide-react";
import { useEffect, useRef } from "react";
import {
  followToastAction,
  toastDetails,
  useToasts,
  type Toast as ToastT,
  type ToastVariant,
} from "@/stores/toastStore";
import { cn } from "@/lib/cn";
import { CopyTextButton, notificationText } from "./CopyText";
import { useDiscovery } from "@/stores/discoveryStore";

const ICON = {
  info: Info,
  success: CheckCircle2,
  error: AlertCircle,
  warning: AlertTriangle,
} as const;

const ACCENT: Record<ToastVariant, string> = {
  info: "text-info",
  success: "text-success",
  error: "text-danger",
  warning: "text-warning",
};

// At most this many cards at once. Older ones fold into a "+N more" chip so a
// burst (a big drag-and-drop upload) can't grow the stack over the title bar.
const MAX_VISIBLE = 5;

// Stacked transient toasts, bottom-right, clear of the 28px status bar and
// never above the 36px title bar, however many there are.
export function Toaster() {
  const toasts = useToasts((s) => s.toasts);
  const dismiss = useToasts((s) => s.dismiss);
  const older = toasts.slice(0, Math.max(0, toasts.length - MAX_VISIBLE));
  const shown = toasts.slice(older.length);
  // A new toast scrolls into view when the stack is taller than its room.
  const regionRef = useRef<HTMLDivElement>(null);
  const newest = toasts[toasts.length - 1]?.id;
  useEffect(() => {
    const el = regionRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [newest]);
  // The region stays mounted even when empty so screen readers announce toasts
  // as they're added (a live region has to exist before its content changes).
  return (
    <div
      ref={regionRef}
      role="status"
      aria-live="polite"
      aria-atomic="false"
      style={{ bottom: "calc(2.5rem + var(--tip-strip-height, 0px))", top: "2.75rem" }}
      className="pointer-events-none fixed right-3 z-toast flex w-80 max-w-[calc(100vw-1.5rem)] flex-col overflow-y-auto overscroll-contain [scrollbar-width:none]"
    >
      {/* mt-auto keeps the stack at the bottom; when the cards are taller than
          the room they scroll inside it and the "+N more" chip stays on top. */}
      <div className="mt-auto flex flex-col gap-2">
        {older.length > 0 && (
          <button
            type="button"
            onClick={() => older.forEach((t) => dismiss(t.id))}
            title="Dismiss the older notifications"
            className="pointer-events-auto sticky top-0 z-10 shrink-0 self-end rounded-full border border-border bg-bg-panel px-2.5 py-0.5 text-[11px] text-text-muted shadow-elev-3 hover:text-text"
          >
            +{older.length} more
          </button>
        )}
        {shown.map((t) => (
          <ToastCard key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </div>
    </div>
  );
}

function ToastCard({
  toast,
  onDismiss,
}: {
  toast: ToastT;
  onDismiss: () => void;
}) {
  const Icon = ICON[toast.variant];
  const version = useDiscovery((s) => s.version);
  const isError = toast.variant === "error";
  return (
    <div
      role={toast.variant === "error" ? "alert" : "status"}
      className="anim-slide-up pointer-events-auto flex shrink-0 items-start gap-2.5 rounded-lg border border-border bg-bg-panel px-3 py-2.5 shadow-elev-3"
    >
      <Icon size={15} className={cn("mt-0.5 shrink-0", ACCENT[toast.variant])} />
      <div className="min-w-0 flex-1">
        <div className="select-text text-xs font-medium [overflow-wrap:anywhere]">
          {toast.title}
          {toast.repeat && toast.repeat > 1 && (
            <span data-toast-repeat="" className="ml-1.5 rounded bg-bg-subtle px-1 text-[10px] font-normal tabular-nums text-text-dim">
              ×{toast.repeat}
            </span>
          )}
        </div>
        {toast.message && (
          <div className="mt-0.5 max-h-40 select-text overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[11px] text-text-muted">
            {toast.message}
          </div>
        )}
        {(toast.action || isError) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
        {toast.action && (
          <button
            onClick={() => {
              followToastAction(toast.action!);
              // Connect is a one-shot: leave nothing to press twice.
              if (toast.action!.connect || toast.action!.fileUndo !== undefined) onDismiss();
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-bg-hover"
          >
            {toast.action.url && <ExternalLink size={11} />}
            {toast.action.label}
          </button>
        )}
        {isError && (
          <CopyTextButton
            text={toastDetails(toast, version)}
            label="Copy details"
            className="px-1.5 py-0.5 text-[11px] text-text-muted"
          />
        )}
          </div>
        )}
      </div>
      {!isError && <CopyTextButton text={notificationText(toast)} />}
      <button
        onClick={onDismiss}
        className="rounded p-0.5 text-text-dim hover:bg-bg-hover hover:text-text"
        title="Dismiss"
      >
        <X size={12} />
      </button>
    </div>
  );
}
