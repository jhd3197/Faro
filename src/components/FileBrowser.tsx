import { useEffect, useRef, useState } from "react";
import { FileUp, FolderUp, PanelRight } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { downloadDir } from "@tauri-apps/api/path";
import { FilePane } from "@faro/file-ui";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { NoConnections } from "./NoConnections";
import { ProductionLabel, ShowServerList } from "./ServerList";
import { useConnections } from "@/stores/connectionsStore";
import { useCopyJobs } from "@/stores/copyStore";
import { useMounts } from "@/stores/mountStore";
import { useIndex } from "@/stores/indexStore";
import { useTransfers, toTransferItem } from "@/stores/transfersStore";
import { useLayout } from "@/stores/layoutStore";
import { useSettings } from "@/stores/settingsStore";
import { toast } from "@/stores/toastStore";
import { SETTINGS_ENTRY_POINTS } from "@/lib/settingsNav";
import { LOCAL_SESSION, type DirEntry } from "@/lib/types";
import { useSiteBrowser } from "@/hooks/useSiteBrowser";
import { useTerminalFollow } from "@/hooks/useTerminalFollow";
import { useRememberedLocalPath } from "@/hooks/useRememberedLocalPath";
import { useReadOnly } from "@/hooks/useReadOnly";
import { useTransferReload } from "@/hooks/useTransferReload";
import { explainNoServer } from "@/lib/needServer";
import { httpFileLink } from "@/lib/httpLink";
import { FilePreview } from "./FilePreview";
import { ResizablePanel } from "./ResizablePanel";
import { cn } from "@/lib/cn";

// Single-pane file browser: the active server is the main view. Uploads go
// through a native OS picker (Upload button); downloads land in the Downloads
// folder. A "Local" rail bubble swaps the pane to the local filesystem. The
// classic two-pane (local + remote) layout still lives in DualPaneBrowser and is
// chosen via the `browserLayout` setting.
export function FileBrowser() {
  const activeSessionId = useConnections((s) => s.activeSessionId);
  const activeProfileId = useConnections((s) => s.activeProfileId);
  const profiles = useConnections((s) => s.profiles);
  const profile = profiles.find((p) => p.id === activeProfileId) || null;

  const browseLocal = useLayout((s) => s.browseLocal);
  const setBrowseLocal = useLayout((s) => s.setBrowseLocal);
  const revealTarget = useLayout((s) => s.revealTarget);
  const clearReveal = useLayout((s) => s.clearReveal);
  const defaultDownloadFolder = useSettings((s) => s.defaultDownloadFolder);
  const filePreview = useSettings((s) => s.filePreview);
  const setFilePreview = useSettings((s) => s.setFilePreview);
  // The one selected file, if exactly one regular file is selected.
  const [selectedFile, setSelectedFile] = useState<DirEntry | null>(null);

  const enqueueDownloads = useTransfers((s) => s.enqueueDownloads);
  const enqueueUploads = useTransfers((s) => s.enqueueUploads);
  const [localPath, setLocalPath] = useRememberedLocalPath(profile, activeSessionId);
  const siteBrowser = useSiteBrowser(profile);

  const serverSid = activeSessionId;
  const serverRemotePath = siteBrowser.path;
  const terminal = useTerminalFollow(
    !browseLocal && profile?.protocol === "sftp" ? serverSid : null,
    serverRemotePath,
    siteBrowser.setPath
  );

  // Honour a "reveal in browser" request from the Disk Usage explorer: point the
  // pane at the target directory on the matching session, then clear the signal.
  useEffect(() => {
    if (!revealTarget) return;
    if (revealTarget.sessionId === LOCAL_SESSION) {
      setBrowseLocal(true);
      setLocalPath(revealTarget.path);
      clearReveal();
    } else if (revealTarget.sessionId === serverSid) {
      setBrowseLocal(false);
      siteBrowser.setPath(revealTarget.path);
      clearReveal();
    }
    // A reveal for a non-active session is left pending until it becomes active.
  }, [revealTarget, serverSid, setBrowseLocal, clearReveal, siteBrowser.setPath]);

  // Download destination: the setting if present, else the OS Downloads dir.
  const downloadsRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const resolveDest = async (): Promise<string | null> => {
    if (defaultDownloadFolder) return defaultDownloadFolder;
    if (downloadsRef.current == null) {
      try {
        downloadsRef.current = await downloadDir();
      } catch {
        downloadsRef.current = "";
      }
    }
    return downloadsRef.current || null;
  };

  // What the single pane shows: the local filesystem, or the active server.
  const target = browseLocal ? LOCAL_SESSION : serverSid;
  const path = browseLocal ? localPath : serverRemotePath;
  const setPath = (p: string) => {
    if (browseLocal) setLocalPath(p);
    else if (serverSid) terminal.onNavigate(p);
  };
  // A finished transfer into this folder shows up without a manual refresh.
  const reloadToken = useTransferReload(path, browseLocal ? null : serverSid ? profile?.id : undefined);
  const readOnly = useReadOnly(serverSid);
  const title = browseLocal ? "Local" : siteBrowser.site?.name ?? profile?.name ?? "Server";

  // ---- Upload (server view) — native picker into the current remote dir ----
  const [uploadMenu, setUploadMenu] = useState<{ x: number; y: number } | null>(
    null
  );
  const pickAndUpload = async (kind: "files" | "folder", staged = false) => {
    if (!serverSid) return;
    const picked = await open({
      multiple: kind === "files",
      directory: kind === "folder",
      title: kind === "folder" ? "Upload a folder" : "Upload files",
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    const items = paths.map((p) => ({
      path: p,
      kind: (kind === "folder" ? "directory" : "file") as "directory" | "file",
    }));
    enqueueUploads(serverSid, items, serverRemotePath, staged).catch(() => {});
  };
  const onUpload = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setUploadMenu({ x: r.left, y: r.bottom + 4 });
  };
  const uploadMenuItems: MenuItem[] = [
    {
      label: "Upload files…",
      icon: <FileUp size={14} />,
      onClick: () => pickAndUpload("files"),
    },
    {
      label: "Upload folder…",
      icon: <FolderUp size={14} />,
      onClick: () => pickAndUpload("folder"),
    },
    {
      label: "Stage folder as a new release…",
      icon: <FolderUp size={14} />,
      onClick: () => pickAndUpload("folder", true),
    },
  ];

  // ---- Selection transfer ----
  const onTransfer = async (entries: DirEntry[]) => {
    if (browseLocal) {
      // Local view → upload the selection to the active server's current dir.
      if (!serverSid) {
        explainNoServer(entries.length);
        return;
      }
      enqueueUploads(serverSid, entries.map(toTransferItem), serverRemotePath).catch(
        () => {}
      );
      return;
    }
    // Server view → download the selection to the Downloads folder.
    if (!serverSid) return;
    const dest = await resolveDest();
    if (!dest) {
      toast.error(
        "No download folder",
        "Set a default download folder in Settings.",
        {
          label: "Open download folder settings",
          settings: SETTINGS_ENTRY_POINTS.downloadFolder,
        }
      );
      return;
    }
    enqueueDownloads(serverSid, entries.map(toTransferItem), dest).catch(() => {});
  };

  const previewToggle = (
    <button
      onClick={() => setFilePreview(!filePreview)}
      aria-pressed={filePreview}
      title={filePreview ? "Hide file preview" : "Show file preview"}
      className={cn(
        "rounded p-1 hover:bg-bg-hover",
        filePreview ? "text-accent" : "text-text-muted hover:text-text"
      )}
    >
      <PanelRight size={14} />
    </button>
  );
  const showPreview = filePreview && !!target && !!selectedFile;

  return (
    <div ref={rootRef} className="relative flex h-full flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
      {/* No connections yet: the server view is the two ways to get one; the
          local listing stays usable with a strip above it. */}
      {profiles.length === 0 && browseLocal && <NoConnections variant="strip" />}
      <div className="min-h-0 min-w-0 flex-1">
      {profiles.length === 0 && !browseLocal ? <NoConnections listButton /> : <FilePane
        key={browseLocal ? "local" : `${serverSid}:${siteBrowser.site?.id ?? "server"}`}
        paneId={browseLocal ? "local" : "remote"}
        title={title}
        onTitleClick={() => {
          const name = browseLocal ? undefined : siteBrowser.site?.name ?? profile?.name;
          if (!name) return;
          void navigator.clipboard.writeText(name);
          toast.info("Name copied", name, undefined, { log: false });
        }}
        titleStart={<ShowServerList />}
        titleEnd={!browseLocal && serverSid && <ProductionLabel profile={profile ?? undefined} />}
        sessionId={target}
        path={path}
        onPathChange={setPath}
        onChangeTerminalDirectory={terminal.changeDirectory}
        onTransfer={onTransfer}
        onUpload={browseLocal ? undefined : onUpload}
        transferLabel={browseLocal ? "Upload" : "Download"}
        transferBlocked={browseLocal && readOnly ? `${profile?.name ?? "This server"} is read-only. You can download from it, not upload to it.` : null}
        onCopyLink={!browseLocal && serverSid && profile?.protocol === "http" ? ([file]) => {
          const link = httpFileLink(profile, file.path);
          if (!link) return;
          void navigator.clipboard.writeText(link);
          toast.info("Link copied", link, undefined, { log: false });
        } : undefined}
        reloadToken={reloadToken}
        onSaveSite={browseLocal || !serverSid ? undefined : siteBrowser.saveSite}
        onCopyTo={target ? (entries) => useCopyJobs.getState().openCopyTo(target, entries) : undefined}
        onIndexFolder={!browseLocal && serverSid ? (p) => void useIndex.getState().indexFolder(serverSid, p) : undefined}
        onEditTags={!browseLocal && serverSid ? (entries) => { const pid = useConnections.getState().sessions.find((x) => x.sessionId === serverSid)?.profileId; if (pid) useIndex.getState().openTags({ connectionId: pid, paths: entries.map((e) => e.path) }); } : undefined}
        onMountFolder={!browseLocal && serverSid && useMounts.getState().supported ? (p) => { const pid = useConnections.getState().sessions.find((x) => x.sessionId === serverSid)?.profileId; if (pid) useMounts.getState().open({ profileId: pid, remoteRoot: p }); } : undefined}
        toolbarActions={
          <>
            {previewToggle}
            {!browseLocal && serverSid && siteBrowser.toolbar(terminal.onNavigate)}
            {terminal.toolbar}
          </>
        }
        onSelectionChange={(sel) =>
          setSelectedFile((prev) => {
            const next = sel.length === 1 && sel[0].kind === "file" ? sel[0] : null;
            return prev?.path === next?.path && prev?.modified === next?.modified
              ? prev
              : next;
          })
        }
      />}
      </div>
      </div>
      {showPreview && (
        <ResizablePanel
          id="preview"
          label="Preview"
          axis="x"
          defaultSize={416}
          min={240}
          maxFraction={0.6}
          containerRef={rootRef}
        >
          <FilePreview
            key={`${target}:${selectedFile!.path}`}
            sessionId={target!}
            entry={selectedFile!}
            onDownload={browseLocal ? undefined : () => void onTransfer([selectedFile!])}
            onClose={() => setFilePreview(false)}
          />
        </ResizablePanel>
      )}
      {siteBrowser.dialog}
      {uploadMenu && (
        <ContextMenu
          x={uploadMenu.x}
          y={uploadMenu.y}
          items={uploadMenuItems}
          onClose={() => setUploadMenu(null)}
        />
      )}
    </div>
  );
}
