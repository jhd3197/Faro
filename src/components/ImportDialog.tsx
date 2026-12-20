import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Download,
  FileText,
  FileJson,
  FolderOpen,
  Server,
  Terminal as TerminalIcon,
  ShieldOff,
  ShieldCheck,
  Cloud,
  Globe,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Lock,
} from "lucide-react";
import { ipc } from "@/lib/ipc";
import { useConnections } from "@/stores/connectionsStore";
import { useLayout } from "@/stores/layoutStore";
import { useClis } from "@/stores/cliStore";
import { useDialog } from "@/hooks/useDialog";
import { SelectAll } from "@/components/ui/SelectAll";
import { ShowMore } from "@/components/ui/ShowMore";
import { matchesQuery } from "@/components/ui/Menu";
import { ImportResults } from "./ImportResults";
import type {
  ImportNeed,
  ImportedConnection,
  ImportResolution,
  ImporterKind,
  ImporterPaths,
  ManagedToolId,
  ProfilePreview,
  Protocol,
} from "@/lib/types";
import { cn } from "@/lib/cn";
import { isComposing } from "@faro/file-ui";

interface Props {
  onClose: () => void;
}

const TABS = [
  { id: "faro", label: "Faro file", icon: FileJson },
  { id: "openssh", label: "OpenSSH config", icon: TerminalIcon },
  { id: "filezilla", label: "FileZilla", icon: Server },
  { id: "putty", label: "PuTTY", icon: ShieldCheck },
  { id: "cli", label: "From your CLIs", icon: Cloud },
] as const;

// Tabbed import dialog. Each tab auto-loads the importer's default-path
// listing on first activation; the user picks which entries to actually
// import. Selection state is per-tab so switching tabs doesn't lose work.
// The Faro tab reads `.faro` files from Export (or dropped on the window).
export function ImportDialog({ onClose }: Props) {
  const importFile = useLayout((s) => s.importFile);
  const [tab, setTab] = useState<ImporterKind>(() => useLayout.getState().importTab ?? "faro");
  const [paths, setPaths] = useState<ImporterPaths | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialog(panelRef, { onClose });

  useEffect(() => {
    ipc.importerDefaultPaths().then(setPaths);
  }, []);

  return (
    <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="anim-modal flex max-h-[85vh] w-[38rem] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-border bg-bg-panel shadow-elev-3"
      >
        <div className="flex items-center gap-2 border-b border-border bg-bg-subtle px-4 py-3">
          <Download size={14} className="text-accent" />
          <span id={titleId} className="text-sm font-semibold">Import</span>
          <div className="flex-1" />
          <button
            onClick={onClose}
            className="rounded-md px-2 py-0.5 text-[11px] text-text-muted hover:bg-bg-hover hover:text-text"
          >
            Close
          </button>
        </div>

        <div role="tablist" className="flex border-b border-border bg-bg-panel px-2 pt-2">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                "flex items-center gap-1.5 rounded-t-md border-b-2 px-3 py-1.5 text-[12px] transition-colors",
                tab === id
                  ? "border-accent text-text"
                  : "border-transparent text-text-muted hover:text-text"
              )}
            >
              <Icon size={12} />
              {label}
            </button>
          ))}
        </div>

        {TABS.map(({ id }) => (
          <ImporterTab
            key={id}
            active={tab === id}
            kind={id}
            paths={paths}
            initialPath={id === "faro" ? importFile ?? undefined : undefined}
            onDone={onClose}
          />
        ))}
      </div>
    </div>
  );
}

function ImporterTab({
  active,
  kind,
  paths,
  initialPath,
  onDone,
}: {
  active: boolean;
  kind: ImporterKind;
  paths: ImporterPaths | null;
  initialPath?: string;
  onDone: () => void;
}) {
  const loadProfiles = useConnections((s) => s.loadProfiles);
  const [path, setPath] = useState<string>(initialPath ?? "");
  const [pathTouched, setPathTouched] = useState(!!initialPath);
  const [previews, setPreviews] = useState<ProfilePreview[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [resolutions, setResolutions] = useState<Record<string, ImportResolution>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [imported, setImported] = useState<ImportedConnection[] | null>(null);
  // Ready all the same: their password is asked for on connect.
  const [askPassword, setAskPassword] = useState<ReadonlySet<string>>(new Set());
  // Something is left to do, so the result stays until it is closed.
  const unfinished = !!imported && (askPassword.size > 0 || imported.some((c) => c.needs.length > 0));
  const [autoScanned, setAutoScanned] = useState(false);
  // Faro tab: an encrypted file waiting for (or holding) its passphrase.
  const [locked, setLocked] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [withSecrets, setWithSecrets] = useState(false);
  // A Faro file picked with Browse (or dropped) is opened right away.
  const [openRequested, setOpenRequested] = useState(!!initialPath);
  // "From your CLIs": which CLI and account to list (seeded by the CLIs page).
  const seed = useLayout((s) => s.importCli);
  const cliStatuses = useClis((s) => s.statuses);
  const cliOrder = useClis((s) => s.order);
  const discoverable = cliOrder
    .map((id) => cliStatuses[id])
    .filter((c) => c && c.roles.includes("discover") && c.installed);
  const [cliTool, setCliTool] = useState<ManagedToolId | "">(seed?.tool ?? "");
  const [cliAccount, setCliAccount] = useState<string>(seed?.account ?? "");
  const cliPicked = cliTool ? cliStatuses[cliTool] : undefined;
  // Paths can change A → B → A before the first scan returns. Only the
  // latest request can publish its preview, error or loading state.
  const generation = useRef(0);
  const clearPreview = useCallback(() => {
    generation.current++;
    setLoading(false);
    setPreviews(null);
    setSelected(new Set());
    setResolutions({});
    setWithSecrets(false);
    setImported(null);
    setError(null);
  }, []);
  const changePath = (next: string, openNow = false) => {
    clearPreview();
    setQuery("");
    setPath(next);
    setPathTouched(true);
    setLocked(false);
    setPassphrase("");
    setOpenRequested(openNow);
  };
  useEffect(() => {
    if (kind !== "cli") return;
    if (!cliTool && discoverable[0]) setCliTool(discoverable[0].id);
  }, [kind, cliTool, discoverable]);
  useEffect(() => {
    if (kind !== "cli" || !cliPicked) return;
    if (!cliPicked.accounts.some((a) => a.id === cliAccount)) {
      const next = (cliPicked.accounts.find((a) => a.active) ?? cliPicked.accounts[0])?.id ?? "";
      if (cliAccount !== next) {
        clearPreview();
        setCliAccount(next);
      }
    }
  }, [kind, cliPicked, cliAccount, clearPreview]);

  // Pre-populate the path from the auto-detected default the moment paths arrive.
  useEffect(() => {
    if (paths && !pathTouched && kind !== "faro") {
      const next =
        kind === "openssh"
          ? paths.openssh ?? ""
          : kind === "filezilla"
            ? paths.filezilla ?? ""
            : paths.putty ?? "";
      setPath(next);
    }
  }, [paths, kind, pathTouched]);

  const defaultPath =
    kind === "openssh" ? paths?.openssh : kind === "filezilla" ? paths?.filezilla : null;
  const defaultExists =
    kind === "openssh" ? paths?.opensshExists : kind === "filezilla" ? paths?.filezillaExists : true;
  // The default file not existing is normal (no ~/.ssh/config yet, FileZilla
  // never installed): say so plainly instead of showing a read error.
  const missingDefault = !!paths && !defaultExists && !!path && path === defaultPath;

  const show = (result: ProfilePreview[]) => {
    setPreviews(result);
    // Select everything by default — users usually want to bring it all in
    // and then drop the few they don't. Duplicates default to Skip.
    setSelected(new Set(result.filter((p) => !p.needs?.includes("offline")).map((p) => p.previewId)));
    setResolutions(
      Object.fromEntries(result.filter((p) => p.conflict).map((p) => [p.previewId, p.resolution ?? ("skip" as const)]))
    );
  };

  const scan = useCallback(async () => {
    clearPreview();
    const request = generation.current;
    if (missingDefault) return;
    setLoading(true);
    try {
      let result: ProfilePreview[] | null;
      if (kind === "faro") {
        const r = await ipc.importFaroFile(path, passphrase || undefined);
        if (request !== generation.current) return;
        setLocked(r.encrypted);
        setWithSecrets(r.secrets);
        result = r.previews ?? null;
      } else if (kind === "openssh") {
        result = await ipc.importOpenssh(path || undefined);
      } else if (kind === "filezilla") {
        result = await ipc.importFilezilla(path || undefined);
      } else if (kind === "cli") {
        if (!cliTool) return;
        result = await ipc.cliDiscover(cliTool, cliAccount || undefined);
      } else {
        result = await ipc.importPutty();
      }
      if (request === generation.current && result) show(result);
    } catch (e) {
      if (request === generation.current) setError(String(e));
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [kind, path, missingDefault, passphrase, cliTool, cliAccount, clearPreview]);

  // Wait for the account picker to settle before auto-scanning a CLI.
  const waitingForAccount = !!cliPicked?.accounts.length && !cliPicked.accounts.some(a => a.id === cliAccount);
  useEffect(() => {
    if (active && !autoScanned && kind !== "faro" && kind !== "cli" && !pathTouched && (kind === "putty" || path)) {
      setAutoScanned(true);
      scan();
    }
    if (active && !autoScanned && kind === "cli" && seed && cliTool && !waitingForAccount) {
      setAutoScanned(true);
      scan();
    }
  }, [active, autoScanned, kind, path, pathTouched, scan, seed, cliTool, waitingForAccount]);

  useEffect(() => {
    if (active && openRequested && path) {
      setOpenRequested(false);
      scan();
    }
  }, [active, openRequested, path, scan]);

  const browse = async () => {
    const picked = await open({
      title: kind === "faro" ? "Choose a Faro connections file" : "Choose a file to import",
      multiple: false,
      filters:
        kind === "faro"
          ? [{ name: "Faro connections", extensions: ["faro"] }]
          : kind === "filezilla"
            ? [{ name: "FileZilla sites", extensions: ["xml"] }]
            : undefined,
    });
    if (typeof picked !== "string") return;
    changePath(picked, true);
  };

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // The filter narrows the list; Select all acts on what it shows.
  const shown = useMemo(
    () =>
      (previews ?? []).filter((p) =>
        matchesQuery({ label: p.name, keywords: `${p.username} ${p.host} ${p.note ?? ""}` }, query)
      ),
    [previews, query]
  );
  const shownIds = useMemo(() => shown.map((p) => p.previewId), [shown]);

  // What Import will actually save: ticked rows, minus duplicates set to Skip.
  const toImport = useMemo(
    () =>
      (previews ?? [])
        .filter((p) => selected.has(p.previewId))
        .filter((p) => !p.conflict || resolutions[p.previewId] !== "skip"),
    [previews, selected, resolutions]
  );

  const importSelected = async () => {
    if (loading || saving || imported || toImport.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await ipc.saveImportedProfiles(
        toImport.map((p) => ({ ...p, resolution: p.conflict ? resolutions[p.previewId] : undefined }))
      );
      if (kind === "cli") {
        const allow = new Set(
          toImport
            .map((p) => p.profile?.cliAuth)
            .filter((a): a is NonNullable<typeof a> => !!a)
            .map((a) => `${a.tool}\u0000${a.account || "default"}`)
        );
        for (const key of allow) {
          const [tool, account] = key.split("\u0000");
          await useClis.getState().setAllowed(tool as ManagedToolId, account, true);
        }
      }
      await loadProfiles();
      // Saved in the order they were sent.
      setAskPassword(new Set(saved.filter((c, i) => !c.needs.length && toImport[i]?.needs?.includes("password")).map((c) => c.id)));
      setImported(saved);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  // A previous success must not close a new source or a different dialog.
  useEffect(() => {
    if (!active || saving || error || !imported || unfinished) return;
    const timer = setTimeout(onDone, 900);
    return () => clearTimeout(timer);
  }, [active, saving, error, imported, unfinished, onDone]);

  const isRegistry = kind === "putty" && path.startsWith("HKCU\\");
  const conflicts = (previews ?? []).filter((p) => p.conflict).length;

  if (imported && unfinished) {
    return (
      <div role="tabpanel" className={cn("flex flex-1 flex-col overflow-hidden px-4 py-3", !active && "hidden")}>
        <ImportResults items={imported} askPassword={askPassword} onDone={onDone} />
      </div>
    );
  }

  return (
    <div
      role="tabpanel"
      className={cn(
        "flex flex-1 flex-col overflow-hidden px-4 py-3",
        !active && "hidden"
      )}
    >
      {kind === "cli" ? (
        <div className="mb-3 flex items-end gap-2">
          <label className="flex-1">
            <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted">CLI</div>
            <select
              aria-label="CLI"
              disabled={saving}
              value={cliTool}
              onChange={(e) => {
                setCliTool(e.target.value as ManagedToolId);
                setCliAccount("");
                clearPreview();
              }}
              className="w-full rounded-md border border-border bg-bg-subtle px-2 py-1.5 text-[12px] outline-none focus:border-accent"
            >
              {discoverable.length === 0 && <option value="">No CLI that can list connections is installed</option>}
              {discoverable.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.state !== "ready" && c.state !== "unknown" ? ` (${c.state === "expired" ? "login expired" : c.state === "signedOut" ? "signed out" : "check failed"})` : ""}
                </option>
              ))}
            </select>
          </label>
          {cliPicked && cliPicked.accounts.length > 0 && (
            <label className="flex-1">
              <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted">Account</div>
              <select
                aria-label="Account"
                disabled={saving}
                value={cliAccount}
                onChange={(e) => {
                  setCliAccount(e.target.value);
                  clearPreview();
                }}
                className="w-full rounded-md border border-border bg-bg-subtle px-2 py-1.5 text-[12px] outline-none focus:border-accent"
              >
                {cliPicked.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            onClick={scan}
            disabled={saving || loading || !cliTool}
            className="flex items-center gap-1.5 rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 text-[12px] hover:bg-bg-hover disabled:opacity-40"
          >
            {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            Find
          </button>
        </div>
      ) : (
      <div className="mb-3 flex items-end gap-2">
        <label className="flex-1">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted">
            {kind === "putty" && isRegistry ? "Source (registry)" : "File path"}
          </div>
          <input
            value={path}
            onChange={(e) => changePath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isComposing(e) && path && !loading) scan();
            }}
            disabled={saving || isRegistry}
            className="w-full rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-accent disabled:opacity-60"
            placeholder={hintFor(kind)}
          />
        </label>
        {kind !== "putty" && (
          <button
            onClick={browse}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 text-[12px] hover:bg-bg-hover"
          >
            <FolderOpen size={12} />
            Browse…
          </button>
        )}
        <button
          onClick={scan}
          disabled={saving || loading || (kind !== "putty" && !path)}
          className="flex items-center gap-1.5 rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 text-[12px] hover:bg-bg-hover disabled:opacity-40"
          title="Re-scan"
        >
          {loading ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <RefreshCw size={12} />
          )}
          {kind === "faro" ? "Open" : "Scan"}
        </button>
      </div>
      )}
      {kind === "cli" && (
        <p className="-mt-1 mb-2 text-[11px] text-text-dim">
          Faro asks the CLI what this account can reach; nothing connects or changes. Buckets and containers sign in with this login (short-lived, in memory only). A connection imported before is updated, keeping your edits.
        </p>
      )}

      {kind === "faro" && locked && previews === null && (
        <form
          className="mb-3 flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (passphrase && !loading) scan();
          }}
        >
          <label className="flex-1">
            <div className="mb-1 flex items-center gap-1 text-[10px] uppercase tracking-wider text-text-muted">
              <Lock size={10} />
              This file is encrypted
            </div>
            <input
              type="password"
              aria-label="Passphrase"
              value={passphrase}
              onChange={(e) => { clearPreview(); setPassphrase(e.target.value); }}
              autoFocus
              placeholder="Passphrase"
              className="w-full rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 text-[12px] outline-none focus:border-accent"
            />
          </label>
          <button
            type="submit"
            disabled={loading || !passphrase}
            className="btn-accent rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
          >
            Unlock
          </button>
        </form>
      )}

      {error && (
        <div role="alert" className="mb-2 flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-2.5 py-2 text-[11.5px] text-text">
          <AlertTriangle size={12} className="mt-0.5 shrink-0 text-danger" />
          <ShowMore lines={3} className="min-w-0">{error}</ShowMore>
        </div>
      )}

      {imported && (
        <div role="status" className="mb-2 flex items-center gap-2 rounded-md border border-accent/30 bg-accent-soft px-2.5 py-2 text-[11.5px]">
          <CheckCircle2 size={12} className="text-accent" />
          Imported {imported.length} connection{imported.length === 1 ? "" : "s"}.
        </div>
      )}

      <div className="flex-1 overflow-y-auto rounded-md border border-border bg-bg-subtle">
        {missingDefault && previews === null && !loading && !error && (
          <Empty>
            No {kind === "openssh" ? "OpenSSH config" : "FileZilla site list"} found at{" "}
            <code className="break-all font-mono text-[11px] text-text-muted">{path}</code>.{" "}
            {kind === "openssh"
              ? "That's normal if you've never created one."
              : "That's normal if FileZilla isn't installed or has no saved sites."}{" "}
            Choose a file, or try another tab.
          </Empty>
        )}
        {!missingDefault && previews === null && !loading && !error && !locked && (
          <Empty>
            {kind === "faro" ? (
              <>
                Choose a <strong>.faro</strong> file exported from Faro, or drop one onto the window.
              </>
            ) : kind === "cli" ? (
              <>
                Pick a CLI and an account, then click <strong>Find</strong>. Sign-ins are managed on the CLIs page.
              </>
            ) : (
              <>
                Click <strong>Scan</strong> to read connections from this source.
              </>
            )}
          </Empty>
        )}
        {previews && previews.length === 0 && (
          <Empty>
            No connections found.{" "}
            {kind === "faro"
              ? "The file is empty."
              : kind === "openssh"
                ? "Try editing the path — or check that ~/.ssh/config exists."
                : kind === "filezilla"
                  ? "Check that FileZilla has any saved sites."
                  : kind === "cli"
                    ? "This account has no servers, buckets or portals Faro can import."
                    : "No PuTTY sessions are registered for this user."}
          </Empty>
        )}
        {previews && previews.length > 0 && (
          <>
            <div className="sticky top-0 z-sticky flex items-center gap-2 border-b border-border bg-bg-panel px-3 py-1.5 text-[11px] text-text-muted">
              <SelectAll
                visible={shownIds}
                selected={selected}
                onChange={setSelected}
                label={query ? "Select all shown" : "Select all"}
              />
              <span data-testid="import-count" className="shrink-0">
                {selected.size} of {previews.length} selected
              </span>
              {previews.length > 5 && (
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDownCapture={(e) => {
                    if (e.key === "Escape" && query) {
                      e.stopPropagation();
                      setQuery("");
                    }
                  }}
                  placeholder="Filter"
                  aria-label="Filter connections"
                  className="ml-1 w-32 min-w-0 rounded border border-border bg-bg-subtle px-1.5 py-0.5 text-[11px] text-text outline-none focus:border-accent"
                />
              )}
              <div className="flex-1" />
              {kind === "faro" && (
                <span className="text-text-dim">{withSecrets ? "with secrets" : "no secrets in this file"}</span>
              )}
              {conflicts > 0 && (
                <span className="text-text-dim">
                  · {conflicts} already exist{conflicts === 1 ? "s" : ""}
                </span>
              )}
            </div>
            {shown.length === 0 && (
              <Empty>No connections match “{query}”.</Empty>
            )}
            {shown.map((p) => (
              <PreviewRow
                key={p.previewId}
                preview={p}
                checked={selected.has(p.previewId)}
                onToggle={() => toggle(p.previewId)}
                resolution={resolutions[p.previewId]}
                onResolve={(r) => setResolutions((prev) => ({ ...prev, [p.previewId]: r }))}
              />
            ))}
          </>
        )}
      </div>

      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          onClick={onDone}
          className="rounded-md border border-border bg-bg-subtle px-3 py-1.5 text-xs hover:bg-bg-hover"
        >
          Cancel
        </button>
        <button
          onClick={importSelected}
          disabled={loading || saving || !!imported || toImport.length === 0}
          className="btn-accent flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
        >
          {saving ? (
            <Loader2 size={11} className="animate-spin" />
          ) : (
            <Download size={11} />
          )}
          Import {toImport.length > 0 ? `(${toImport.length})` : ""}
        </button>
      </div>
    </div>
  );
}

const NEED_LABEL: Record<ImportNeed, string> = {
  key: "needs a key",
  password: "needs a password",
  "sign-in": "needs sign-in",
  "token secret": "needs token secret",
  token: "needs a token",
  offline: "offline",
};

const NEED_HINT: Record<ImportNeed, string> = {
  key: "No key file at this path on this machine; pick one in the connection editor.",
  password: "The password didn't come along; you'll be asked for it, or can save it in the editor.",
  "sign-in": "Sign in to this cloud account again after importing.",
  "token secret": "The Access service token secret didn't come along; enter it in the editor.",
  token: "Paste the access token in the connection editor after importing.",
  offline: "This device is offline right now, so it isn't selected.",
};

function PreviewRow({
  preview: p,
  checked,
  onToggle,
  resolution,
  onResolve,
}: {
  preview: ProfilePreview;
  checked: boolean;
  onToggle: () => void;
  resolution?: ImportResolution;
  onResolve: (r: ImportResolution) => void;
}) {
  return (
    <div
      data-testid="import-row"
      className={cn(
        "border-b border-border-subtle px-3 py-2 hover:bg-bg-hover",
        checked ? "bg-bg-panel" : ""
      )}
    >
      <label className="flex cursor-pointer items-center gap-2.5">
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          className="accent-accent"
        />
        <ProtocolBadge protocol={p.protocol} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium">{p.name}</div>
          <div className="truncate font-mono text-[11px] text-text-dim">
            {p.username ? `${p.username}@` : ""}
            {p.host}
            {p.port && p.port !== defaultPortFor(p.protocol)
              ? `:${p.port}`
              : ""}
          </div>
        </div>
        {p.needs?.map((n) => (
          <span
            key={n}
            title={NEED_HINT[n]}
            className="shrink-0 rounded bg-warning-soft px-1.5 py-0.5 text-[10px] text-text"
          >
            {NEED_LABEL[n]}
          </span>
        ))}
        {p.identityFile && !p.needs?.includes("key") && (
          <span
            title={p.identityFile}
            className="rounded bg-bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-text-dim"
          >
            <FileText size={10} className="mr-0.5 inline align-text-bottom" />
            key
          </span>
        )}
        {p.note && (
          <span className="max-w-[9rem] truncate text-[10px] text-text-dim">{p.note}</span>
        )}
      </label>
      {p.conflict && checked && (
        <div className="mt-1.5 flex items-center gap-2 pl-6 text-[11px] text-text-muted">
          <span className="min-w-0 truncate">
            {p.conflict.byName ? "A connection named" : "Same server as"} “{p.conflict.name}” already exists.
          </span>
          <select
            aria-label={`What to do with ${p.name}`}
            value={resolution ?? "skip"}
            onChange={(e) => onResolve(e.target.value as ImportResolution)}
            className="ml-auto rounded border border-border bg-bg-subtle px-1.5 py-0.5 text-[11px] outline-none focus:border-accent"
          >
            <option value="skip">Skip</option>
            <option value="copy">Import as copy</option>
            <option value="replace">Replace</option>
          </select>
        </div>
      )}
    </div>
  );
}

function ProtocolBadge({ protocol }: { protocol: Protocol }) {
  let Icon = TerminalIcon;
  let label = protocol.toUpperCase();
  if (protocol === "ftp") Icon = ShieldOff;
  else if (protocol === "ftps") Icon = ShieldCheck;
  else if (protocol === "s3" || protocol === "azure" || protocol === "gcs") Icon = Cloud;
  else if (protocol === "webdav" || protocol === "http") Icon = Globe;
  else if (protocol === "dropbox" || protocol === "onedrive" || protocol === "gdrive" || protocol === "box") Icon = Cloud;
  return (
    <span className="flex h-5 items-center gap-1 rounded bg-bg-subtle px-1.5 text-[10px] font-semibold uppercase tracking-wider text-text-muted">
      <Icon size={9} />
      {label}
    </span>
  );
}

function defaultPortFor(p: Protocol): number {
  if (p === "sftp") return 22;
  if (p === "ftp" || p === "ftps") return 21;
  return 443;
}

function hintFor(kind: ImporterKind): string {
  switch (kind) {
    case "faro":
      return "connections.faro";
    case "openssh":
      return "~/.ssh/config";
    case "filezilla":
      return "sitemanager.xml";
    case "putty":
      return "(PuTTY registry)";
    case "cli":
      return "";
  }
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-4 py-10 text-center text-[12px] text-text-dim">
      {children}
    </div>
  );
}
