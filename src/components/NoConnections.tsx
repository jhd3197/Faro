import { useEffect, useMemo } from "react";
import { Download, Plus, ServerOff } from "lucide-react";
import { ShowServerList } from "./ServerList";
import { useDiscovery } from "@/stores/discoveryStore";
import { useLayout } from "@/stores/layoutStore";
import { useKeyOf } from "@/lib/keybindings";
import { useBindings } from "@/stores/bindingsStore";
import { formatCombo } from "@/lib/shortcuts";

const kbd = "rounded border border-border bg-bg-panel px-1 font-mono text-[10px] text-text-muted";

const primary = "inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent/90";
const secondary = "inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-text hover:bg-bg-hover";

/** Before any connection exists: the two ways to get one. `pane` fills the
 *  remote side of the split view; `strip` sits above the single-pane local
 *  listing, which stays usable underneath. */
export function NoConnections({ variant = "pane", listButton }: {
  variant?: "pane" | "strip";
  /** This is the leftmost pane: room for the button that shows a hidden list. */
  listButton?: boolean;
}) {
  const all = useDiscovery((s) => s.found);
  // Files and registries hold connections; the CLIs row counts CLIs, which
  // list connections only when asked (the welcome screen offers them).
  const found = useMemo(() => all?.filter((f) => f.kind !== "cli") ?? null, [all]);
  useEffect(() => { void useDiscovery.getState().scanImports(); }, []);
  const total = found?.reduce((n, f) => n + f.count, 0) ?? 0;
  // The user's real keys, so a remapped or disabled shortcut never shows a
  // stale hint.
  const keyOf = useKeyOf();
  const newKey = keyOf("new-connection", "mod+n").hint;
  const paletteKey = useBindings((s) => s.enabled) ? formatCombo("mod+k") : null;
  const actions = <>
    <button
      onClick={() => useLayout.getState().openNewConnection()}
      className={primary}
      aria-keyshortcuts={newKey}
    >
      <Plus size={13} /> New connection
      {newKey && <span data-key-hint="" className="ml-1 font-mono text-[10px] text-white/75">{newKey}</span>}
    </button>
    {/* One button per source, so each count matches the list it opens. */}
    {found?.length ? found.map((f) => (
      <button key={f.kind} data-import-source={f.kind} onClick={() => useLayout.getState().openImport(undefined, f.kind)} className={secondary}>
        <Download size={13} />
        Import {f.count} from {f.label}
      </button>
    )) : (
      <button onClick={() => useLayout.getState().openImport()} className={secondary}>
        <Download size={13} />
        Import connections
      </button>
    )}
  </>;
  if (variant === "strip") {
    return (
      <div data-no-connections="" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-bg-subtle px-3 py-2">
        <ServerOff size={14} className="shrink-0 text-text-dim" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-xs text-text-muted">
          <span className="font-medium text-text">No connections yet.</span>{" "}
          {total > 0 ? `${found!.map((f) => f.label).join(" and ")} on this computer ${total === 1 ? "has one" : `have ${total}`} you can bring over.` : "Add a server or storage account to browse it here."}
        </p>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    );
  }
  return (
    <div data-no-connections="" className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      {listButton && <div className="absolute left-2 top-1.5"><ShowServerList /></div>}
      <ServerOff size={20} className="text-text-dim" aria-hidden="true" />
      <div>
        <p className="text-sm font-medium text-text">No connections yet</p>
        <p className="mt-1 max-w-xs text-xs text-text-muted">Add a server or storage account, or bring over the connections you already use.</p>
      </div>
      <div className="flex max-w-lg flex-wrap justify-center gap-2">{actions}</div>
      {paletteKey && (
        <p data-palette-hint="" className="text-[11px] text-text-dim">
          <kbd className={kbd}>{paletteKey}</kbd> opens every command
        </p>
      )}
    </div>
  );
}
