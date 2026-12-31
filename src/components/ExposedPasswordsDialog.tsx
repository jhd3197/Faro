import { useId, useRef, useState } from "react";
import { FileWarning } from "lucide-react";
import { useDialog } from "@/hooks/useDialog";
import { toastError } from "@/lib/errors";
import { useLayout } from "@/stores/layoutStore";
import { usePasswordStorage } from "@/stores/passwordStorageStore";

const LIST_LIMIT = 6;

/**
 * Asks before passwords an older version kept in `profiles.json` leave it, on
 * a computer where Faro couldn't move them to the keychain. The file may hold
 * the only copy, so removing them is the user's call. Comes back at each launch
 * until they are gone.
 */
export function ExposedPasswordsDialog() {
  const exposed = usePasswordStorage((s) => s.exposed);
  const busy = useLayout((s) => s.dialog !== null);
  const [later, setLater] = useState(false);
  if (exposed.length === 0 || later || busy) return null;
  return <Dialog names={exposed} onClose={() => setLater(true)} />;
}

function Dialog({ names, onClose }: { names: string[]; onClose: () => void }) {
  const keychain = usePasswordStorage((s) => s.keychain);
  const removeExposed = usePasswordStorage((s) => s.removeExposed);
  const openSettings = useLayout((s) => s.openSettings);
  const [removing, setRemoving] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const backupRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useDialog(panelRef, { onClose, initialFocus: backupRef });
  const more = names.length - LIST_LIMIT;

  const remove = async () => {
    setRemoving(true);
    try {
      await removeExposed();
    } catch (e) {
      toastError(e, "Couldn't remove the passwords");
      setRemoving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-exposed-passwords
        className="anim-modal w-[28rem] max-w-[92vw] overflow-hidden rounded-xl border border-border bg-bg-panel shadow-elev-3"
      >
        <div className="flex items-center gap-2.5 border-b border-border bg-bg-subtle px-4 py-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-danger-soft text-danger">
            <FileWarning size={14} aria-hidden="true" />
          </div>
          <div id={titleId} className="text-[13px] font-semibold">
            Some passwords are saved without encryption
          </div>
        </div>
        <div className="space-y-3 px-4 py-4 text-[12.5px] leading-relaxed text-text-muted">
          <p>
            An older version of Faro kept them in a plain file.{" "}
            {keychain
              ? "Your system's keychain didn't accept them, so they are still there:"
              : "Faro found no keychain on this computer to move them to, so they are still there:"}
          </p>
          <ul className="space-y-1 text-text">
            {names.slice(0, LIST_LIMIT).map((name, i) => (
              <li key={i} className="truncate" title={name}>{name}</li>
            ))}
            {more > 0 && <li className="text-text-dim">and {more} more</li>}
          </ul>
          <p>
            If you remove them, they keep working until you close Faro. After that you type them again.
            An encrypted backup keeps a copy.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-bg-subtle px-4 py-3">
          <button
            ref={backupRef}
            type="button"
            disabled={removing}
            onClick={() => {
              onClose();
              openSettings({ section: "backup" });
            }}
            className="rounded-md border border-border bg-bg-panel px-3 py-1.5 text-xs font-medium hover:bg-bg-hover disabled:opacity-50"
          >
            Back up first
          </button>
          <button
            type="button"
            data-remove-exposed
            disabled={removing}
            onClick={() => void remove()}
            className="rounded-md bg-danger px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            Remove from the file
          </button>
        </div>
      </div>
    </div>
  );
}
