// What you can do with a saved server, shared by both server lists (ServerRail
// and ServerList): connect, rename, duplicate, delete, the menus and the
// dialogs they open. Each list keeps what is its own: rows, folders, selection
// and dragging.
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ArrowUpDown,
  Bot,
  Cloud,
  Copy,
  ExternalLink,
  Globe,
  HardDrive,
  Link2,
  MoreHorizontal,
  Pencil,
  Plug,
  Power,
  Radio,
  RefreshCw,
  Shield,
  Stethoscope,
  TerminalSquare,
  TextCursorInput,
  Trash2,
  Unplug,
  Upload,
  UserPlus,
} from "lucide-react";
import { ConfirmModal } from "@/components/ConfirmModal";
import { useConnectionCheck } from "@/components/ConnectionCheckDialog";
import { ContextMenu, type MenuItem } from "@/components/ContextMenu";
import { ProfileEditor } from "@/components/ProfileEditor";
import { effectiveAccess } from "@/lib/agentAccess";
import { canLink, connectLink } from "@/lib/connectLink";
import { toastError } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { useKeyOf } from "@/lib/keybindings";
import { connectForFiles } from "@/lib/linkTarget";
import { openAgentOnProfile, useLocalAgents } from "@/lib/localAgents";
import { openExternal } from "@/lib/openExternal";
import { profileAddress } from "@/lib/profileInfo";
import { copyName, lastFailure, nextSort, profileProblem, sortItemLabel } from "@/lib/railOps";
import type { ConnectionProfile, ProfileAccess } from "@/lib/types";
import { useBridge } from "@/stores/bridgeStore";
import { useConnections } from "@/stores/connectionsStore";
import { useLayout } from "@/stores/layoutStore";
import { useMounts } from "@/stores/mountStore";
import { useServerView } from "@/stores/serverViewStore";
import { useSettings } from "@/stores/settingsStore";
import { toast } from "@/stores/toastStore";

export type RowState = "focused" | "connected" | "connecting" | "error" | "idle";

export function useServerActions({
  onRename,
  onBulkDeleted,
}: {
  /** Open the name field on this server's row. */
  onRename: (p: ConnectionProfile) => void;
  /** Several servers were deleted: drop the selection that held them. */
  onBulkDeleted: () => void;
}) {
  const {
    profiles,
    sessions,
    activeProfileId,
    activeSessionId,
    connecting,
    error,
    connect,
    disconnect,
    reconnect,
    deleteProfile,
    setActiveSession,
    saveProfile,
    connectFailures,
  } = useConnections();
  const setTerminalOpen = useLayout((s) => s.setTerminalOpen);
  const localAgentList = useLocalAgents();
  const openDialog = useLayout((s) => s.openDialog);
  const openExport = useLayout((s) => s.openExport);
  const openInvite = useLayout((s) => s.openInvite);
  const openMoveToCloudflare = useLayout((s) => s.openMoveToCloudflare);
  const setBrowseLocal = useLayout((s) => s.setBrowseLocal);
  const railSort = useSettings((s) => s.railSort);
  const setRailSort = useSettings((s) => s.setRailSort);

  const enabledSessions = useBridge((s) => s.status.enabledSessions);
  const bridgeRunning = useBridge((s) => s.status.running);
  const bridgeStatus = useBridge((s) => s.status);
  const approvals = useBridge((s) => s.approvals);
  const setSessionAccess = useBridge((s) => s.setSessionAccess);
  const startBridge = useBridge((s) => s.start);
  const stopBridge = useBridge((s) => s.stop);
  const keyOf = useKeyOf();

  const [editing, setEditing] = useState<ConnectionProfile | "new" | null>(null);
  const editProfileId = useLayout((s) => s.editProfileId);
  useEffect(() => {
    if (!editProfileId) return;
    const p = profiles.find((x) => x.id === editProfileId);
    if (p) setEditing(p);
    useLayout.getState().openEditProfile(null);
  }, [editProfileId, profiles]);
  // Which profile we last asked to connect — localizes the global
  // connecting/error flags onto the owning row.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  // Stable, or a redraw behind an open menu would move its focus to the top.
  const closeMenu = useCallback(() => setMenu(null), []);
  // Deleting a connection is irreversible (saved credentials are wiped from
  // the OS keychain too) — the context menu arms this instead of deleting
  // outright, and a ConfirmModal does the rest.
  const [pendingDelete, setPendingDelete] = useState<ConnectionProfile | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState<ConnectionProfile[] | null>(null);

  const connectedIds = useMemo(
    () => new Set(sessions.map((s) => s.profileId)),
    [sessions]
  );
  const sidFor = (id: string) =>
    sessions.find((s) => s.profileId === id)?.sessionId;

  // ProfileIds that currently have a bridge-enabled live session. Keyed via
  // sessionId → profileId so a reconnect (new session UUID) resolves correctly.
  const bridgedIds = useMemo(() => {
    const set = new Set<string>();
    for (const sid of enabledSessions) {
      const sess = sessions.find((s) => s.sessionId === sid);
      if (sess) set.add(sess.profileId);
    }
    return set;
  }, [enabledSessions, sessions]);

  // Agent state per server: the levels it was granted (null = no access) and
  // how many approvals are waiting on it.
  const agentOf = (id: string): ProfileAccess | null =>
    bridgeStatus.enabledProfiles.includes(id)
      ? effectiveAccess(bridgeStatus, id)
      : null;
  const grantedCount = bridgeStatus.enabledProfiles.filter((id) =>
    profiles.some((p) => p.id === id)
  ).length;
  const pendingByProfile = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of approvals) {
      const pid = sessions.find((s) => s.sessionId === a.sessionId)?.profileId;
      if (pid) m.set(pid, (m.get(pid) ?? 0) + 1);
    }
    return m;
  }, [approvals, sessions]);

  const problemOf = (p: ConnectionProfile) => profileProblem(p);
  /** What the list says about a server: a missing field, or the last failure. */
  const noticeOf = (p: ConnectionProfile) => problemOf(p) ?? lastFailure(connectFailures[p.id]);

  const rowState = (p: ConnectionProfile): RowState => {
    const isConnected = connectedIds.has(p.id);
    if (isConnected && p.id === activeProfileId && activeSessionId)
      return "focused";
    if (isConnected) return "connected";
    if (pendingId === p.id && connecting) return "connecting";
    if (pendingId === p.id && error) return "error";
    return "idle";
  };

  const doConnect = (id: string) => {
    setPendingId(id);
    connectForFiles({ profileId: id })
      .then(() => setPendingId((cur) => (cur === id ? null : cur)))
      .catch(() => {});
  };

  const openShell = async (id: string) => {
    if (!connectedIds.has(id)) setPendingId(id);
    try {
      await connect(id);
      setPendingId((cur) => (cur === id ? null : cur));
      setTerminalOpen(true);
    } catch {
      /* surfaced on the row */
    }
  };

  const connectAll = async (ps: ConnectionProfile[]) => {
    // One at a time, so host-key and password prompts queue instead of racing.
    for (const p of ps) {
      if (useConnections.getState().sessions.some((s) => s.profileId === p.id)) continue;
      setPendingId(p.id);
      try {
        await connect(p.id, { focus: false });
      } catch {
        // connect() already reported it.
      }
    }
    setPendingId(null);
  };

  // One cycling item; its label names the state it switches to.
  const sortItem = (): MenuItem => ({
    label: sortItemLabel(railSort),
    icon: <ArrowUpDown size={14} />,
    onClick: () => setRailSort(nextSort(railSort)),
  });

  // The server menu, in the order people reach for things: what this server
  // can do right now (by connection state), then edit/test, then the rarer
  // actions folded into Share / Organize / More, and Delete last. `organize` is
  // the list's own part: moving the server around in it.
  const serverMenu = (p: ConnectionProfile, organize: MenuItem): MenuItem[] => {
    const sid = sidFor(p.id);
    const connected = connectedIds.has(p.id) && !!sid;
    const sessionBridged = sid ? enabledSessions.includes(sid) : false;
    const isSftp = p.protocol === "sftp";
    const cf = isSftp && p.proxyCommand?.kind === "cloudflare";
    const items: MenuItem[] = [];

    // A profile with a field missing gets only what fixes it.
    if (!connected && problemOf(p)) {
      return [
        { label: "Edit…", icon: <Pencil size={14} />, onClick: () => setEditing(p) },
        {
          label: "Test connection…",
          icon: <Stethoscope size={14} />,
          onClick: () => useConnectionCheck.getState().open(p, () => setEditing(p)),
          separatorAfter: true,
        },
        { label: "Delete…", icon: <Trash2 size={14} />, ...keyOf("rail.delete"), destructive: true, onClick: () => setPendingDelete(p) },
      ];
    }

    // 1. Now. Clicking a connected server already switches to it.
    // Global shortcuts act on the active server, so their hint shows only here.
    const active = !!sid && sid === activeSessionId;
    if (!connected) {
      const retry = !!lastFailure(connectFailures[p.id]);
      items.push({ label: retry ? "Retry connection" : "Connect", icon: <Plug size={14} />, ...keyOf("rail.connect"), onClick: () => doConnect(p.id) });
    }
    if (isSftp) {
      items.push({
        label: connected ? "Open shell" : "Connect & open shell",
        icon: <TerminalSquare size={14} />,
        ...(active ? keyOf("toggle-terminal") : {}),
        onClick: () => openShell(p.id),
      });
    }
    // AI agents on this computer, opened against this connection. Listed even
    // when none is installed, so the feature can be found.
    if (localAgentList.length > 0) {
      const installed = localAgentList.filter((a) => a.installed);
      const missing = localAgentList.filter((a) => !a.installed);
      const agentItems: MenuItem[] = installed.map((a) => ({
        label: a.name,
        icon: <Bot size={14} />,
        onClick: () => void openAgentOnProfile(a.id, p.id),
      }));
      if (installed.length === 0) {
        agentItems.push({ label: "No AI agent found on this computer", icon: <Bot size={14} />, disabled: true, onClick: () => {} });
      }
      if (missing.length > 0) {
        agentItems[agentItems.length - 1].separatorAfter = true;
        for (const a of missing) {
          agentItems.push({ label: `Get ${a.name}…`, icon: <ExternalLink size={14} />, onClick: () => openExternal(a.installUrl) });
        }
      }
      agentItems[agentItems.length - 1].separatorAfter = true;
      agentItems.push({
        label: "Agent access…",
        icon: <Radio size={14} />,
        onClick: () => useLayout.getState().setAgentDrawerOpen(true),
      });
      items.push({ label: "AI agents", icon: <Bot size={14} />, submenu: agentItems });
    }
    if (connected && sid) {
      if (isSftp) {
        items.push({
          label: "Server view",
          icon: <Activity size={14} />,
          onClick: () => {
            setBrowseLocal(false);
            setActiveSession(sid);
            void useServerView.getState().openFor(sid);
          },
        });
      }
      for (const f of cf ? p.cfForwards ?? [] : []) {
        if (!f.web) continue;
        items.push({
          label: `Open ${f.name} in browser`,
          icon: <Globe size={14} />,
          onClick: () => {
            ipc.cfForwardOpen(p.id, f.name).catch((e) => toastError(e, "Couldn't open the panel"));
          },
        });
      }
      items.push({
        label: "Reconnect",
        icon: <RefreshCw size={14} />,
        ...(active ? keyOf("reconnect") : {}),
        onClick: () => {
          setPendingId(p.id);
          reconnect(sid)
            .then(() => setPendingId((cur) => (cur === p.id ? null : cur)))
            .catch(() => {});
        },
      });
      items.push({
        label: "Disconnect",
        icon: <Unplug size={14} />,
        onClick: () => disconnect(sid),
      });
    }
    items[items.length - 1].separatorAfter = true;

    // 2. This connection
    items.push(
      { label: "Rename", icon: <TextCursorInput size={14} />, ...keyOf("focus.rename"), onClick: () => onRename(p) },
      { label: "Edit…", icon: <Pencil size={14} />, onClick: () => setEditing(p) },
      {
        label: "Test connection…",
        icon: <Stethoscope size={14} />,
        onClick: () => useConnectionCheck.getState().open(p, () => setEditing(p)),
        separatorAfter: true,
      }
    );

    // 3. Folded away
    const share: MenuItem[] = [];
    if (canLink(p)) {
      share.push({
        label: "Copy link",
        icon: <Link2 size={14} />,
        onClick: () => {
          navigator.clipboard
            .writeText(connectLink(p))
            .then(() =>
              toast.success(
                "Link copied",
                "Opening it in Faro prefills a new connection to this server. No password or key is in the link."
              )
            )
            .catch((e) => toastError(e, "Couldn't copy the link"));
        },
      });
    }
    if (cf) share.push({ label: "Invite…", icon: <UserPlus size={14} />, onClick: () => openInvite([p.id]) });
    // One entry: the export dialog itself offers the Faro file or OpenSSH config.
    share.push({
      label: "Export…",
      icon: <Upload size={14} />,
      onClick: () => openExport({ ids: [p.id], format: "faro", label: p.name }),
    });

    const more: MenuItem[] = [
      { label: "Duplicate", icon: <Copy size={14} />, ...keyOf("rail.duplicate"), onClick: () => void duplicate(p) },
    ];
    if (isSftp && !p.jumpProfile && !p.proxyCommand && !p.proxy) {
      more.push({ label: "Move behind Cloudflare…", icon: <Cloud size={14} />, onClick: () => openMoveToCloudflare(p.id) });
    }
    more.push({
      label: p.autoConnect ? "Don't connect on startup" : "Connect on startup",
      icon: <Power size={14} />,
      onClick: () => saveProfile({ ...p, autoConnect: !p.autoConnect }),
    });
    if (sid) {
      more.push({
        label: sessionBridged ? "Turn off Agent Bridge" : "Turn on Agent Bridge",
        icon: <Radio size={14} />,
        onClick: () => setSessionAccess(sid, !sessionBridged),
      });
    }

    if (useMounts.getState().supported) {
      items.push({ label: "Mount as folder…", icon: <HardDrive size={14} />, onClick: () => useMounts.getState().open({ profileId: p.id }) });
    }
    items.push(
      { label: "Share", icon: <Link2 size={14} />, submenu: share },
      organize,
      { label: "More", icon: <MoreHorizontal size={14} />, submenu: more, separatorAfter: true },
      // Delete is always last, and red.
      { label: "Delete…", icon: <Trash2 size={14} />, ...keyOf("rail.delete"), destructive: true, onClick: () => setPendingDelete(p) }
    );
    return items;
  };

  /** The menu for several servers at once. */
  const bulkMenu = (ps: ConnectionProfile[], organize: MenuItem): MenuItem[] => {
    const offline = ps.filter((p) => !connectedIds.has(p.id));
    const live = ps.flatMap((p) => sessions.filter((s) => s.profileId === p.id));
    return [
      {
        label: `Connect all (${offline.length})`,
        icon: <Plug size={14} />,
        disabled: offline.length === 0,
        onClick: () => void connectAll(offline),
      },
      {
        label: `Disconnect all (${live.length})`,
        icon: <Unplug size={14} />,
        disabled: live.length === 0,
        onClick: () => {
          for (const s of live) void disconnect(s.sessionId);
        },
        separatorAfter: true,
      },
      organize,
      {
        label: "Export…",
        icon: <Upload size={14} />,
        onClick: () => openExport({ ids: ps.map((p) => p.id), format: "faro", label: `${ps.length} servers` }),
        separatorAfter: true,
      },
      {
        label: `Delete (${ps.length})…`,
        icon: <Trash2 size={14} />,
        destructive: true,
        onClick: () => setPendingBulkDelete(ps),
      },
    ];
  };

  const bridgeMenu = (): MenuItem[] => [
    {
      label: "Open bridge panel",
      icon: <Shield size={14} />,
      onClick: () => openDialog("agentBridge"),
      separatorAfter: true,
    },
    bridgeRunning
      ? { label: "Stop bridge", icon: <Power size={14} />, onClick: stopBridge }
      : { label: "Start bridge", icon: <Power size={14} />, onClick: startBridge },
  ];

  const deleteMany = async (ps: ConnectionProfile[]) => {
    const failed: string[] = [];
    for (const p of ps) {
      try {
        await deleteProfile(p.id);
      } catch {
        failed.push(p.name);
      }
    }
    onBulkDeleted();
    if (failed.length) toast.error(`Couldn't delete ${failed.join(", ")}`);
    else toast.success(`Deleted ${ps.length} servers`);
  };

  // One step, no dialog: the copy is saved right away as "X copy" (then
  // "X copy 2"…), in the same folder. It keeps the original's sortOrder, so
  // it lands right after it. Edit it afterwards for a sibling login.
  const duplicate = async (p: ConnectionProfile) => {
    const oauthAccount =
      p.protocol === "dropbox" ||
      p.protocol === "onedrive" ||
      p.protocol === "gdrive" ||
      p.protocol === "box" ||
      p.protocol === "dynamics";
    const name = copyName(p.name, useConnections.getState().profiles.map((x) => x.name));
    const copy: ConnectionProfile = {
      ...p,
      id: crypto.randomUUID(),
      name,
      autoConnect: undefined,
      // OAuth tokens are keyed by profile id — the copy must sign in anew.
      account: oauthAccount ? undefined : p.account,
    };
    try {
      await saveProfile(copy);
      toast.success(`Duplicated as “${name}”`, undefined, undefined, { log: false });
    } catch (e) {
      toastError(e, `Couldn't duplicate ${p.name}`);
    }
  };

  const rename = async (p: ConnectionProfile, name: string) => {
    if (profiles.some((x) => x.id !== p.id && x.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`A server named “${name}” already exists`);
    }
    try {
      await saveProfile({ ...p, name });
    } catch (e) {
      throw new Error(`Couldn't rename ${p.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Portaled: a list can be a stacking context of its own, which would cap
  // these dialogs at its level instead of their own z-modal/menu.
  const overlays = createPortal(
    <>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menu.items}
          onClose={closeMenu}
        />
      )}
      {editing && (
        <ProfileEditor
          profile={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {pendingBulkDelete && (
        <ConfirmModal
          title={`Delete ${pendingBulkDelete.length} connections`}
          message={`Delete ${pendingBulkDelete.length} connections (${pendingBulkDelete.slice(0, 5).map((p) => p.name).join(", ")}${pendingBulkDelete.length > 5 ? `, and ${pendingBulkDelete.length - 5} more` : ""})? Their saved credentials are removed from the OS keychain too — this can't be undone.`}
          confirmLabel={`Delete ${pendingBulkDelete.length}`}
          destructive
          onClose={() => setPendingBulkDelete(null)}
          onConfirm={() => void deleteMany(pendingBulkDelete)}
        />
      )}
      {pendingDelete && (
        <ConfirmModal
          title="Delete connection"
          message={`Delete “${pendingDelete.name}” (${profileAddress(pendingDelete)})? Its saved credentials are removed from the OS keychain too — this can't be undone.`}
          confirmLabel="Delete"
          destructive
          onClose={() => setPendingDelete(null)}
          onConfirm={() => deleteProfile(pendingDelete.id)}
        />
      )}
    </>,
    document.body
  );

  return {
    connectedIds,
    sidFor,
    bridgedIds,
    agentOf,
    grantedCount,
    pendingByProfile,
    rowState,
    problemOf,
    noticeOf,
    connect: doConnect,
    connectAll,
    rename,
    duplicate,
    edit: setEditing,
    remove: setPendingDelete,
    removeMany: setPendingBulkDelete,
    serverMenu,
    bulkMenu,
    bridgeMenu,
    sortItem,
    menu,
    setMenu,
    overlays,
  };
}
