import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Plus,
  Download,
  Upload,
  Link2,
  UserPlus,
  Cloud,
  Search,
  Radio,
  Activity,
  Plug,
  Unplug,
  TerminalSquare,
  Pencil,
  Trash2,
  Copy,
  RefreshCw,
  Power,
  Shield,
  X,
  HardDrive,
  ChevronsLeft,
  ChevronsRight,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderMinus,
  ArrowUp,
  ArrowDown,
  Bot,
  ExternalLink,
  Globe,
  Stethoscope,
  MoreHorizontal,
  TextCursorInput,
  TriangleAlert,
  ArrowUpDown,
} from "lucide-react";
import { useConnections } from "@/stores/connectionsStore";
import { useMounts } from "@/stores/mountStore";
import { useBridge } from "@/stores/bridgeStore";
import { useLayout } from "@/stores/layoutStore";
import { useServerView } from "@/stores/serverViewStore";
import { useSettings } from "@/stores/settingsStore";
import { ProfileEditor } from "./ProfileEditor";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { keyCombo } from "@/lib/shortcuts";
import { useKeyOf, useKeybinding } from "@/lib/keybindings";
import { useFocusedItem } from "@/stores/focusStore";
import { InlineRename } from "@faro/file-ui";
import { ConfirmModal } from "./ConfirmModal";
import { Tooltip } from "./ui/Tooltip";
import { useDialog } from "@/hooks/useDialog";
import { monogram } from "@/lib/format";
import {
  PROTOCOL_DEFAULT_PORT,
  PROTOCOL_LABEL,
  type ConnectionProfile,
  type Protocol,
} from "@/lib/types";
import { cn } from "@/lib/cn";
import { BrandIcon, protocolIcon } from "@/lib/brandIcons";
import { BRAND_ICONS } from "@/lib/brandIconData";
import { ServerSites } from "./ServerSites";
import { browseLocalFiles, connectForFiles } from "@/lib/linkTarget";
import { useSites } from "@/stores/sitesStore";
import { toastError } from "@/lib/errors";
import { openAgentOnProfile, useLocalAgents } from "@/lib/localAgents";
import { openExternal } from "@/lib/openExternal";
import { canLink, connectLink } from "@/lib/connectLink";
import { toast } from "@/stores/toastStore";
import { ipc } from "@/lib/ipc";
import { CfForwardsRail } from "./CfForwardsRail";
import { useConnectionCheck } from "./ConnectionCheckDialog";
import { useRailDrag, type RailDropTarget } from "@/hooks/useRailDrag";
import { effectiveAccess, accessSummary } from "@/lib/agentAccess";
import { searchRank } from "@/lib/serverSearch";
import { isClipped } from "@/lib/truncation";
import {
  applySort,
  copyName,
  nextSort,
  lastFailure,
  profileProblem,
  rangeBetween,
  sortItemLabel,
} from "@/lib/railOps";
import type { ProfileAccess } from "@/lib/types";

type RowState = "focused" | "connected" | "connecting" | "error" | "idle";

// Servers sort by protocol (SFTP first — the primary use), then by name, so the
// rail order stays learnable as connections come and go.
const GROUP_ORDER: Protocol[] = ["sftp", "ftps", "ftp", "s3", "azure", "gcs", "webdav", "http", "dropbox", "onedrive", "gdrive", "box", "shopify", "hubspot", "dynamics", "wordpress", "faro-agent"];

const fallbackColor = "rgb(var(--accent))";

export function profileAddress(p: ConnectionProfile): string {
  if (p.protocol === "s3") return `s3://${p.bucket ?? "?"}`;
  if (p.protocol === "azure") return `az://${p.account ?? "?"}/${p.bucket ?? "?"}`;
  if (p.protocol === "gcs") return `gs://${p.bucket ?? "?"}`;
  if (p.protocol === "webdav" || p.protocol === "http") return p.endpoint ?? p.host;
  if (p.protocol === "dropbox") return p.account ? `Dropbox · ${p.account}` : "Dropbox";
  if (p.protocol === "onedrive") return p.account ? `OneDrive · ${p.account}` : "OneDrive";
  if (p.protocol === "gdrive") return p.account ? `Drive · ${p.account}` : "Google Drive";
  if (p.protocol === "box") return p.account ? `Box · ${p.account}` : "Box";
  if (p.protocol === "shopify") return p.host;
  if (p.protocol === "hubspot") return p.host;
  if (p.protocol === "dynamics") return p.host;
  if (p.protocol === "wordpress") {
    const site = (p.endpoint ?? p.host).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    return p.username ? `${p.username}@${site}` : site;
  }
  const port =
    p.port !== PROTOCOL_DEFAULT_PORT[p.protocol] ? `:${p.port}` : "";
  // A Faro Agent connection controls a machine, not a login — no username.
  if (p.protocol === "faro-agent") return `${p.host}${port}`;
  return `${p.username}@${p.host}${port}`;
}

/// How the connection reaches its server, for the tooltip: "via <bastion>",
/// "via SOCKS5 proxy host:port" or "via Cloudflare Access". Empty for a
/// direct connection.
function profileRoute(p: ConnectionProfile, profiles: ConnectionProfile[]): string {
  if (p.protocol === "sftp" && p.jumpProfile) {
    const bastion = profiles.find((b) => b.id === p.jumpProfile);
    return `via ${bastion?.name ?? "a deleted jump host"}`;
  }
  if (p.jumpHost) return `via ${p.jumpHost}`;
  if (p.proxy) {
    return `via ${p.proxy.kind === "socks5" ? "SOCKS5" : "HTTP"} proxy ${p.proxy.host}:${p.proxy.port}`;
  }
  if (p.proxyCommand?.kind === "cloudflare") {
    // A service token is a standing credential; say so.
    const login = p.auth.kind === "cloudflarecert" ? " · Cloudflare certificate" : "";
    return `via Cloudflare Access${p.proxyCommand.serviceTokenId ? " · service token" : login}`;
  }
  if (p.proxyCommand?.kind === "command") return "via proxy command";
  return "";
}

/// "Password from 1Password" when a password manager supplies the login.
function vaultSource(p: ConnectionProfile): string {
  const provider = p.credentialRef?.provider;
  if (provider === "1password") return "Password from 1Password";
  if (provider === "bitwarden") return "Password from Bitwarden";
  return "";
}

// The single connection navigator — a Discord-style vertical rail of round
// "server" bubbles. Replaces the old ConnectionManager sidebar and the
// ConnectionTabs strip: one bubble per saved server, status dot, hover name,
// click-to-act menu, plus a dedicated Agent Bridge section below the divider.
export function ServerRail() {
  const {
    profiles,
    sessions,
    activeProfileId,
    activeSessionId,
    connecting,
    error,
    loadProfiles,
    connect,
    disconnect,
    reconnect,
    deleteProfile,
    setActiveSession,
    saveProfile,
    saveProfiles,
    renameGroup: saveGroupName,
    reorderProfiles,
    reordering,
    undoOrganization,
    organizationHistory,
    connectFailures,
  } = useConnections();
  const setTerminalOpen = useLayout((s) => s.setTerminalOpen);
  const localAgentList = useLocalAgents();
  const openDialog = useLayout((s) => s.openDialog);
  const openExport = useLayout((s) => s.openExport);
  const openImport = useLayout((s) => s.openImport);
  const openInvite = useLayout((s) => s.openInvite);
  const openMoveToCloudflare = useLayout((s) => s.openMoveToCloudflare);
  const browseLocal = useLayout((s) => s.browseLocal);
  const setBrowseLocal = useLayout((s) => s.setBrowseLocal);
  const browserLayout = useSettings((s) => s.browserLayout);
  // `pinned` is the persisted "keep it open" choice; the rail also flies open on
  // hover (Edge vertical-tabs style) — see `expanded` below.
  const pinned = useSettings((s) => s.railExpanded);
  const setRailExpanded = useSettings((s) => s.setRailExpanded);
  const collapsedGroups = useSettings((s) => s.railCollapsedGroups);
  const toggleRailGroup = useSettings((s) => s.toggleRailGroup);
  const railSort = useSettings((s) => s.railSort);
  const setRailSort = useSettings((s) => s.setRailSort);

  const enabledSessions = useBridge((s) => s.status.enabledSessions);
  const bridgeRunning = useBridge((s) => s.status.running);
  const bridgeStatus = useBridge((s) => s.status);
  const approvals = useBridge((s) => s.approvals);
  const setSessionAccess = useBridge((s) => s.setSessionAccess);
  const startBridge = useBridge((s) => s.start);
  const stopBridge = useBridge((s) => s.stop);

  const [editing, setEditing] = useState<ConnectionProfile | "new" | null>(null);
  const editProfileId = useLayout((s) => s.editProfileId);
  useEffect(() => {
    if (!editProfileId) return;
    const p = profiles.find((x) => x.id === editProfileId);
    if (p) setEditing(p);
    useLayout.getState().openEditProfile(null);
  }, [editProfileId, profiles]);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchToggleRef = useRef<HTMLDivElement>(null);
  // Which profile we last asked to connect — localizes the global
  // connecting/error flags onto the owning bubble (mirrors ConnectionManager).
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    items: MenuItem[];
  } | null>(null);
  const [hovering, setHovering] = useState(false);
  const [siteMenuOpen, setSiteMenuOpen] = useState(false);
  const hoverTimer = useRef<number | null>(null);

  const { scrollRef, dragId, dropTarget, onPointerDown, onClickCapture } = useRailDrag(
    (id, target) => commitDrop(id, target), reordering
  );
  // Naming/renaming a group happens through a small prompt dialog.
  const [groupPrompt, setGroupPrompt] = useState<
    | { kind: "assign"; profiles: ConnectionProfile[] }
    | { kind: "rename"; from: string }
    | null
  >(null);
  // Deleting a connection is irreversible (saved credentials are wiped from
  // the OS keychain too) — the context menu arms this instead of deleting
  // outright, and a ConfirmModal does the rest.
  const [pendingDelete, setPendingDelete] = useState<ConnectionProfile | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState<ConnectionProfile[] | null>(null);
  // Multi-selection of servers (Ctrl-click, Shift-click). Held as profile ids,
  // so a group picked along with some of its members still counts each
  // server once. `anchor` is where a Shift-click range starts.
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const anchorRef = useRef<string | null>(null);
  const clearSelection = () => setSelected((cur) => (cur.size ? new Set() : cur));
  // In-place rename of a server's display name or a group's name (F2).
  const [renaming, setRenaming] = useState<
    { kind: "server"; id: string } | { kind: "group"; name: string } | null
  >(null);
  const keyOf = useKeyOf();

  // Effective expanded state. Open when pinned, while hovering the collapsed
  // rail, while a rail menu / search popover is up (so the flyout doesn't
  // collapse out from under what you're clicking), or mid-drag.
  const expanded = pinned || hovering || !!menu || siteMenuOpen || searchOpen || !!dragId || !!renaming;

  const onRailEnter = () => {
    if (pinned) return;
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setHovering(true), 120);
  };
  const onRailLeave = () => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setHovering(false), 140);
  };
  useEffect(
    () => () => {
      if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    },
    []
  );

  // Load profiles once, then auto-connect any flagged servers in sequence so
  // host-key prompts queue through the always-mounted HostKeyModal rather than
  // racing. Runs a single time per launch.
  const autoRan = useRef(false);
  useEffect(() => {
    void useSites.getState().load().catch(e => toastError(e, "Couldn't load saved sites"));
  }, []);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await loadProfiles();
      if (cancelled || autoRan.current) return;
      autoRan.current = true;
      const st = useConnections.getState();
      for (const p of st.profiles) {
        if (!p.autoConnect) continue;
        if (st.sessions.some((s) => s.profileId === p.id)) continue;
        try {
          await st.connect(p.id);
        } catch {
          // connect() already surfaces failures as a toast.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadProfiles]);

  // "/" (remappable) opens the search popover from anywhere unless typing.
  useKeybinding("rail.search", () => setSearchOpen(true));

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
  // how many approvals are waiting on it — the rail's amber dot and red badge.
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

  // Manual drag-and-drop order first (sortOrder), then the learnable default
  // (protocol group, name) for profiles that have never been dragged.
  const ordered = useMemo(
    () =>
      [...profiles].sort((a, b) => {
        const sa = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
        const sb = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
        if (sa !== sb) return sa - sb;
        const ga = GROUP_ORDER.indexOf(a.protocol);
        const gb = GROUP_ORDER.indexOf(b.protocol);
        if (ga !== gb) return ga - gb;
        return a.name.localeCompare(b.name);
      }),
    [profiles]
  );
  // A–Z / Z–A is a view over the custom order, never a rewrite of it.
  const shown = useMemo(() => applySort(ordered, railSort), [ordered, railSort]);
  const sorted = railSort === "az" || railSort === "za";

  // Rail sections: ungrouped servers first, then one folder per group name (in
  // order of each group's first member). Groups exist purely as `profile.group`
  // strings — no separate registry to keep in sync.
  const sections = useMemo(() => {
    const ungrouped: ConnectionProfile[] = [];
    const groups = new Map<string, ConnectionProfile[]>();
    for (const p of shown) {
      if (!p.group) ungrouped.push(p);
      else if (groups.has(p.group)) groups.get(p.group)!.push(p);
      else groups.set(p.group, [p]);
    }
    const entries = [...groups.entries()];
    // Sorted views order the folders by name too.
    const byName = sorted
      ? applySort(entries.map(([name, items]) => ({ name, items })), railSort).map((g) => [g.name, g.items] as [string, ConnectionProfile[]])
      : entries;
    return { ungrouped, groups: byName };
  }, [shown, sorted, railSort]);
  const groupNames = useMemo(
    () => sections.groups.map(([name]) => name),
    [sections]
  );

  // ---- Drag-and-drop reorder ----

  /** Every server in on-screen order (ungrouped, then each group's members). */
  const flatOrder = () => [
    ...sections.ungrouped,
    ...sections.groups.flatMap(([, items]) => items),
  ];

  const commitDrop = (id: string, target: RailDropTarget) => {
    if (reordering) return;
    const rest = flatOrder().filter((p) => p.id !== id);
    const dragged = profiles.find((p) => p.id === id);
    if (!dragged) return;

    let at: number;
    let group: string | undefined;
    if (target.kind === "row") {
      const ti = rest.findIndex((p) => p.id === target.id);
      if (ti < 0) return;
      group = rest[ti].group;
      at = ti + (target.after ? 1 : 0);
    } else if (target.kind === "top") {
      group = undefined;
      at = 0;
    } else if (target.kind === "sectionEnd" && target.group === undefined) {
      // Ungrouped renders first, so its end is right after the last
      // group-less profile — this is also how a bubble leaves a folder.
      group = undefined;
      at = rest.filter((p) => !p.group).length;
    } else {
      const g = target.kind === "sectionEnd" ? target.group : target.name;
      group = g;
      at = rest.length;
      for (let i = rest.length - 1; i >= 0; i--) {
        if (rest[i].group === g) {
          at = i + 1;
          break;
        }
      }
    }
    // A sorted view has no positions to save — keep the custom order intact
    // and only file the server into its new folder, if it changed.
    if (sorted) {
      if ((dragged.group || undefined) !== group) void saveProfiles([{ ...dragged, group }]);
      else toast.info("Sorted by name", "Switch the sort to Custom order to rearrange servers.");
      return;
    }
    const ids = [
      ...rest.slice(0, at).map((p) => p.id),
      id,
      ...rest.slice(at).map((p) => p.id),
    ];
    void reorderProfiles(
      ids,
      dragged.group !== group ? { id, group } : undefined
    ).catch(e => toastError(e, "Couldn't save server order"));
  };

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
      /* surfaced on the bubble */
    }
  };

  // The server menu, in the order people reach for things: what this server
  // can do right now (by connection state), then edit/test, then the rarer
  // actions folded into Share / Organize / More, and Delete last.
  const bubbleMenuItems = (p: ConnectionProfile): MenuItem[] => {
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
      { label: "Rename", icon: <TextCursorInput size={14} />, ...keyOf("focus.rename"), onClick: () => setRenaming({ kind: "server", id: p.id }) },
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

    const siblings = flatOrder().filter(item => (item.group || undefined) === (p.group || undefined));
    const position = siblings.findIndex(item => item.id === p.id);
    const move = (offset: number) => {
      const neighbour = siblings[position + offset];
      if (neighbour) commitDrop(p.id, { kind: "row", id: neighbour.id, after: offset > 0 });
    };
    const organize: MenuItem[] = [
      ...groupNames
        .filter((g) => g !== p.group)
        .map((g) => ({
          label: `Move to "${g}"`,
          icon: <Folder size={14} />,
          onClick: () => saveProfiles([{ ...p, group: g }]),
        })),
      { label: "New group…", icon: <FolderPlus size={14} />, onClick: () => setGroupPrompt({ kind: "assign", profiles: [p] }) },
      ...(p.group
        ? [{ label: "Remove from group", icon: <FolderMinus size={14} />, onClick: () => saveProfiles([{ ...p, group: undefined }]) }]
        : []),
    ];
    organize[organize.length - 1].separatorAfter = true;
    organize.push(
      { label: "Move up", icon: <ArrowUp size={14} />, disabled: sorted || reordering || position <= 0, onClick: () => move(-1) },
      { label: "Move down", icon: <ArrowDown size={14} />, disabled: sorted || reordering || position >= siblings.length - 1, onClick: () => move(1), separatorAfter: true },
      sortItem()
    );

    const more: MenuItem[] = [
      { label: "Duplicate", icon: <Copy size={14} />, ...keyOf("rail.duplicate"), onClick: () => void duplicateProfile(p) },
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
      { label: "Organize", icon: <Folder size={14} />, submenu: organize },
      { label: "More", icon: <MoreHorizontal size={14} />, submenu: more, separatorAfter: true },
      // Delete is always last, and red.
      { label: "Delete…", icon: <Trash2 size={14} />, ...keyOf("rail.delete"), destructive: true, onClick: () => setPendingDelete(p) }
    );
    return items;
  };

  const problemOf = (p: ConnectionProfile) => profileProblem(p);
  /** What the rail shows under the name: a missing field, or the last failure. */
  const noticeOf = (p: ConnectionProfile) => problemOf(p) ?? lastFailure(connectFailures[p.id]);

  // One cycling item; its label names the state it switches to.
  const sortItem = (): MenuItem => ({
    label: sortItemLabel(railSort),
    icon: <ArrowUpDown size={14} />,
    onClick: () => setRailSort(nextSort(railSort)),
  });

  // ---- Multi-selection ----

  /** Servers as they sit on screen: closed folders hide their members. */
  const visibleIds = () => [
    ...sections.ungrouped.map((p) => p.id),
    ...sections.groups.flatMap(([name, items]) =>
      collapsedGroups.includes(name) ? [] : items.map((p) => p.id)
    ),
  ];
  const selectedProfiles = () => shown.filter((p) => selected.has(p.id));

  /** Ctrl/Cmd-click toggles, Shift-click selects a range (Ctrl+Shift adds
   *  it). Returns false for a plain click, which the caller handles. */
  const selectClick = (e: React.MouseEvent, p: ConnectionProfile): boolean => {
    const toggle = e.ctrlKey || e.metaKey;
    if (e.shiftKey) {
      const range = rangeBetween(visibleIds(), anchorRef.current, p.id);
      setSelected((cur) => new Set(toggle ? [...cur, ...range] : range));
      if (!anchorRef.current) anchorRef.current = p.id;
      return true;
    }
    if (toggle) {
      setSelected((cur) => {
        const next = new Set(cur);
        if (next.has(p.id)) next.delete(p.id);
        else next.add(p.id);
        return next;
      });
      anchorRef.current = p.id;
      return true;
    }
    clearSelection();
    anchorRef.current = p.id;
    return false;
  };

  /** Ctrl/Shift-click on a folder picks all of its servers, or drops them
   *  when they're all picked already. */
  const selectGroupClick = (e: React.MouseEvent, name: string): boolean => {
    if (!(e.ctrlKey || e.metaKey || e.shiftKey)) return false;
    const ids = (sections.groups.find(([g]) => g === name)?.[1] ?? []).map((m) => m.id);
    setSelected((cur) => {
      const all = ids.every((id) => cur.has(id));
      const next = new Set(cur);
      for (const id of ids) {
        if (all) next.delete(id);
        else next.add(id);
      }
      return next;
    });
    return true;
  };

  // Esc clears the selection (an open menu takes its own Esc first).
  useEffect(() => {
    if (!selected.size || menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, menu]);

  // Deleted servers drop out of the selection.
  useEffect(() => {
    setSelected((cur) => {
      if (!cur.size) return cur;
      const next = new Set([...cur].filter((id) => profiles.some((p) => p.id === id)));
      return next.size === cur.size ? cur : next;
    });
  }, [profiles]);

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

  const bulkMenuItems = (ps: ConnectionProfile[]): MenuItem[] => {
    const offline = ps.filter((p) => !connectedIds.has(p.id));
    const live = ps.flatMap((p) => sessions.filter((s) => s.profileId === p.id));
    const moveTo: MenuItem[] = [
      ...groupNames
        .filter((g) => ps.some((p) => p.group !== g))
        .map((g) => ({
          label: `"${g}"`,
          icon: <Folder size={14} />,
          onClick: () => void saveProfiles(ps.map((p) => ({ ...p, group: g }))),
        })),
      { label: "New group…", icon: <FolderPlus size={14} />, onClick: () => setGroupPrompt({ kind: "assign", profiles: ps }) },
      ...(ps.some((p) => p.group)
        ? [{ label: "Remove from group", icon: <FolderMinus size={14} />, onClick: () => void saveProfiles(ps.map((p) => ({ ...p, group: undefined }))) }]
        : []),
    ];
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
      { label: "Move to group", icon: <Folder size={14} />, submenu: moveTo },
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

  const deleteMany = async (ps: ConnectionProfile[]) => {
    const failed: string[] = [];
    for (const p of ps) {
      try {
        await deleteProfile(p.id);
      } catch {
        failed.push(p.name);
      }
    }
    clearSelection();
    if (failed.length) toast.error(`Couldn't delete ${failed.join(", ")}`);
    else toast.success(`Deleted ${ps.length} servers`);
  };

  // One step, no dialog: the copy is saved right away as "X copy" (then
  // "X copy 2"…), in the same folder. It keeps the original's sortOrder, so
  // it lands right after it. Edit it afterwards for a sibling login.
  const duplicateProfile = async (p: ConnectionProfile) => {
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

  // The menu's shortcuts, on the focused server in the rail. Row-level: they
  // only fire while that bubble has focus, and follow the user's bindings.
  const onBubbleKeyDown = (e: React.KeyboardEvent, p: ConnectionProfile) => {
    if (e.defaultPrevented) return;
    const combo = keyCombo(e.nativeEvent);
    if (combo === keyOf("rail.connect").combo) {
      if (connectedIds.has(p.id)) return; // Enter on a live server just clicks it
      if (problemOf(p)) openMenuAt(e, bubbleMenuItems(p));
      else doConnect(p.id);
    } else if (combo === keyOf("focus.rename").combo) setRenaming({ kind: "server", id: p.id });
    else if (combo === keyOf("rail.delete").combo) {
      // Delete on a server inside a multi-selection deletes the selection.
      if (selected.size > 1 && selected.has(p.id)) setPendingBulkDelete(selectedProfiles());
      else setPendingDelete(p);
    } else if (combo === keyOf("rail.duplicate").combo) duplicateProfile(p);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const renameServer = async (p: ConnectionProfile, name: string) => {
    if (profiles.some((x) => x.id !== p.id && x.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`A server named “${name}” already exists`);
    }
    try {
      await saveProfile({ ...p, name });
    } catch (e) {
      throw new Error(`Couldn't rename ${p.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const renameGroup = async (from: string, to: string) => {
    await saveGroupName(from, to);
    // Nested groups are renamed too: none of the old names stays listed as closed.
    const names = new Set(useConnections.getState().profiles.map((p) => p.group));
    for (const g of collapsedGroups) {
      if ((g === from || g.startsWith(`${from}/`)) && !names.has(g)) toggleRailGroup(g);
    }
  };
  // Hand focus back to the row that was renamed, so the keyboard carries on.
  const endRename = (selector: string) => {
    setRenaming(null);
    requestAnimationFrame(() =>
      scrollRef.current?.querySelector<HTMLElement>(`${selector} button`)?.focus()
    );
  };

  // The reconciled click rule: connected → switch; auto-connect → connect;
  // otherwise open the bubble menu (Connect is the first item).
  const onBubbleClick = (e: React.MouseEvent, p: ConnectionProfile) => {
    if (selectClick(e, p)) return;
    // After a rejected sign-in, ask first instead of trying again on a click.
    if (sidFor(p.id) || (p.autoConnect && !noticeOf(p))) {
      doConnect(p.id);
      return;
    }
    openMenuAt(e, bubbleMenuItems(p));
  };

  // Right-click inside a multi-selection acts on all of it; anywhere else it
  // drops the selection and opens that server's own menu.
  const onBubbleContextMenu = (e: React.MouseEvent, p: ConnectionProfile) => {
    e.preventDefault();
    if (selected.size > 1 && selected.has(p.id)) {
      openMenuAt(e, bulkMenuItems(selectedProfiles()));
      return;
    }
    clearSelection();
    openMenuAt(e, bubbleMenuItems(p));
  };

  const openMenuAt = (e: React.MouseEvent | React.KeyboardEvent, items: MenuItem[]) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu({ x: r.right + 6, y: r.top, items });
  };

  const groupMenu = (e: React.MouseEvent, name: string) => {
    e.preventDefault();
    const members = sections.groups.find(([g]) => g === name)?.[1] ?? [];
    // A folder whose servers are all in the selection opens the bulk menu.
    if (selected.size > 1 && members.length && members.every((m) => selected.has(m.id))) {
      openMenuAt(e, bulkMenuItems(selectedProfiles()));
      return;
    }
    clearSelection();
    openMenuAt(e, [
      {
        label: collapsedGroups.includes(name) ? "Expand group" : "Collapse group",
        icon: collapsedGroups.includes(name) ? (
          <ChevronDown size={14} />
        ) : (
          <ChevronRight size={14} />
        ),
        onClick: () => toggleRailGroup(name),
        separatorAfter: true,
      },
      {
        label: "Rename group",
        icon: <TextCursorInput size={14} />,
        ...keyOf("focus.rename"),
        onClick: () => setRenaming({ kind: "group", name }),
      },
      {
        label: "Ungroup servers",
        icon: <FolderMinus size={14} />,
        onClick: () =>
          void saveProfiles(members.map((m) => ({ ...m, group: undefined }))),
      },
      { ...sortItem(), separatorAfter: true },
      {
        label: "Export group…",
        icon: <Upload size={14} />,
        onClick: () => openExport({ ids: members.map((m) => m.id), format: "faro", label: name }),
      },
      ...(members.some((m) => m.protocol === "sftp" && m.proxyCommand?.kind === "cloudflare")
        ? [
            {
              label: "Invite to group…",
              icon: <UserPlus size={14} />,
              onClick: () => openInvite(members.map((m) => m.id)),
            },
          ]
        : []),
    ]);
  };

  const submitGroupPrompt = (name: string) => {
    const prompt = groupPrompt;
    setGroupPrompt(null);
    if (!prompt) return;
    if (prompt.kind === "assign") {
      void saveProfiles(prompt.profiles.map((p) => ({ ...p, group: name })));
    } else {
      renameGroup(prompt.from, name).catch((e) => toastError(e, `Couldn't rename ${prompt.from}`));
    }
  };

  const pickFromSearch = (p: ConnectionProfile) => {
    doConnect(p.id);
    setSearchOpen(false);
  };

  // Right-click on the rail's empty space: rail-wide actions.
  const railMenu = (e: React.MouseEvent) => {
    if ((e.target as Element).closest("[data-rail-profile-id],[data-rail-group],button")) return;
    e.preventDefault();
    clearSelection();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { ...sortItem(), separatorAfter: true },
        { label: "New connection…", icon: <Plus size={14} />, onClick: () => setEditing("new") },
        { label: "Import connections…", icon: <Download size={14} />, onClick: () => openImport() },
      ],
    });
  };
  // A click on empty rail space drops the selection.
  const onRailBackgroundClick = (e: React.MouseEvent) => {
    if ((e.target as Element).closest("[data-rail-profile-id],[data-rail-group],button")) return;
    clearSelection();
  };

  // When the focused session changes from anywhere (palette, deep link, a
  // tab), open its folder and bring its bubble into view — only scrolling if
  // it isn't already visible.
  useEffect(() => {
    if (!activeProfileId) return;
    const p = useConnections.getState().profiles.find((x) => x.id === activeProfileId);
    if (!p) return;
    if (p.group && useSettings.getState().railCollapsedGroups.includes(p.group)) toggleRailGroup(p.group);
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => {
        const box = scrollRef.current;
        const el = box?.querySelector<HTMLElement>(`[data-rail-profile-id="${CSS.escape(p.id)}"]`);
        if (!box || !el) return;
        const r = el.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        if (r.top < b.top || r.bottom > b.bottom) el.scrollIntoView({ block: "nearest" });
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [activeProfileId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Agent Bridge section ----
  const masterBridgeMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    openMenuAt(e, [
      {
        label: "Open bridge panel",
        icon: <Shield size={14} />,
        onClick: () => openDialog("agentBridge"),
        separatorAfter: true,
      },
      bridgeRunning
        ? { label: "Stop bridge", icon: <Power size={14} />, onClick: stopBridge }
        : { label: "Start bridge", icon: <Power size={14} />, onClick: startBridge },
    ]);
  };

  const renderBubble = (p: ConnectionProfile) => (
    <div key={p.id} data-rail-server={p.id} className="relative w-full">
    {dropTarget?.kind === "row" && dropTarget.id === p.id && (
      <span aria-hidden className={cn(
        "pointer-events-none absolute left-2 right-2 z-10 h-0.5 rounded-full bg-accent",
        dropTarget.after ? "-bottom-1" : "-top-1"
      )} />
    )}
    <RailBubble
      key={p.id}
      profile={p}
      state={rowState(p)}
      bridged={bridgedIds.has(p.id)}
      agent={agentOf(p.id)}
      pending={pendingByProfile.get(p.id) ?? 0}
      expanded={expanded}
      dragging={dragId === p.id}
      selected={selected.has(p.id)}
      problem={connectedIds.has(p.id) ? null : noticeOf(p)}
      onClick={(e) => onBubbleClick(e, p)}
      onContextMenu={(e) => onBubbleContextMenu(e, p)}
      onPointerDown={(e) => onPointerDown(e, p.id)}
      onKeyDown={(e) => onBubbleKeyDown(e, p)}
      onFocus={() => useFocusedItem.getState().setItem({ kind: "server", profileId: p.id })}
      rename={
        renaming?.kind === "server" && renaming.id === p.id ? (
          <InlineRename
            value={p.name}
            aria-label={`Rename ${p.name}`}
            onSubmit={(n) => renameServer(p, n)}
            onDone={() => endRename(`[data-rail-profile-id="${CSS.escape(p.id)}"]`)}
          />
        ) : null
      }
    />
    <ServerSites profileId={p.id} serverName={p.name} expanded={expanded} onMenuChange={setSiteMenuOpen} />
    </div>
  );

  return (
    // Outer spacer reserves the rail's *layout* width (collapsed unless pinned),
    // so a hover flyout overlays the file panes instead of shoving them aside.
    <div className={cn("relative h-full shrink-0", pinned ? "w-64" : "w-[68px]")}>
      <div
        onMouseEnter={onRailEnter}
        onMouseLeave={onRailLeave}
        onClickCapture={onClickCapture}
        onDragStartCapture={e => e.preventDefault()}
        className={cn(
          "absolute inset-y-0 left-0 z-dropdown flex flex-col border-r border-border bg-bg transition-[width] duration-150 motion-reduce:transition-none",
          expanded ? "w-64" : "w-[68px]",
          !pinned && expanded && "shadow-elev-3",
          !!dragId && "cursor-grabbing [&_button]:cursor-grabbing"
        )}
      >
      <div ref={scrollRef} data-rail-scroll onClick={onRailBackgroundClick} onContextMenu={railMenu} className="flex-1 overflow-y-auto overflow-x-hidden py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {organizationHistory.length > 0 && <button title="Undo last group or order change" aria-label="Undo organization" disabled={reordering} onClick={() => void undoOrganization()} className="mx-2 mb-2 truncate whitespace-nowrap rounded border border-border px-2 py-1 text-[11px] text-text-muted disabled:opacity-50">{expanded ? "Undo organization" : "↶"}</button>}
        {/* Local files (single-pane layout only) */}
        {browserLayout === "single" && (
          <div className="mb-2 flex flex-col items-center gap-1.5">
            <div
              className={cn(
                "group relative flex w-full items-center",
                expanded ? "justify-start pr-2" : "justify-center"
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full transition-all duration-150 motion-reduce:transition-none",
                  browseLocal
                    ? "h-7 bg-accent"
                    : "h-0 bg-text group-hover:h-3"
                )}
              />
              <RailRow
                expanded={expanded}
                tooltip="Local files"
                onClick={browseLocalFiles}
                ariaLabel="Local files"
                bubble={
                  <span
                    className={cn(
                      "flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl transition-colors",
                      browseLocal
                        ? "glow-accent bg-accent-soft text-accent"
                        : "bg-bg-subtle text-text-muted group-hover:bg-bg-hover group-hover:text-text"
                    )}
                  >
                    <HardDrive size={19} />
                  </span>
                }
                label={<span className="text-[13px] font-medium text-text">Local files</span>}
              />
            </div>
            <span className={cn("h-px rounded-full bg-border", expanded ? "w-full" : "w-7")} />
          </div>
        )}
        {/* Connections */}
        <div data-rail-connections className="flex flex-col items-center gap-1.5">
          {ordered.length === 0 ? (
            <div
              className={cn(
                "group flex w-full items-center",
                expanded ? "justify-start px-2" : "justify-center"
              )}
            >
              <RailRow
                expanded={expanded}
                tooltip="Add your first server"
                onClick={() => openDialog("welcome")}
                ariaLabel="Add a server"
                bubble={
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-dashed border-border text-text-dim transition-colors group-hover:border-accent group-hover:text-accent">
                    <Plus size={20} />
                  </span>
                }
                label={<span className="text-[13px] text-text-dim">Add your first server</span>}
              />
            </div>
          ) : (
            <>
              <DropStrip
                dragging={!!dragId}
                hot={dropTarget?.kind === "top"}
                target={{ kind: "top" }}
              />
              {sections.ungrouped.map(renderBubble)}
              <DropStrip
                dragging={!!dragId}
                hot={dropTarget?.kind === "sectionEnd" && dropTarget.group === undefined}
                target={{ kind: "sectionEnd", group: undefined }}
              />
              {sections.groups.map(([name, items]) => {
                const collapsed = collapsedGroups.includes(name);
                return (
                  // An open folder sits in a tinted strip (Discord-style) so its
                  // members read as one unit; a closed one is a single tile.
                  <div
                    key={name}
                    className={cn(
                      "flex flex-col items-center gap-1.5",
                      collapsed
                        ? "w-full"
                        : cn(
                            "rounded-2xl bg-bg-panel pb-1 ring-1 ring-border-subtle",
                            expanded ? "w-[calc(100%-0.75rem)]" : "w-[58px]"
                          )
                    )}
                  >
                    <RailGroupHeader
                      name={name}
                      count={items.length}
                      members={items}
                      agentAny={items.some((p) => bridgeStatus.enabledProfiles.includes(p.id))}
                      pending={items.reduce((n, p) => n + (pendingByProfile.get(p.id) ?? 0), 0)}
                      collapsed={collapsed}
                      expanded={expanded}
                      isDropTarget={
                        dropTarget?.kind === "group" && dropTarget.name === name
                      }
                      selected={items.length > 0 && items.every((p) => selected.has(p.id))}
                      onToggle={(e) => {
                        if (selectGroupClick(e, name)) return;
                        clearSelection();
                        toggleRailGroup(name);
                      }}
                      onContextMenu={(e) => groupMenu(e, name)}
                      onKeyDown={(e) => {
                        if (e.defaultPrevented) return;
                        if (keyCombo(e.nativeEvent) !== keyOf("focus.rename").combo) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setRenaming({ kind: "group", name });
                      }}
                      rename={
                        renaming?.kind === "group" && renaming.name === name ? (
                          <InlineRename
                            value={name}
                            aria-label={`Rename group ${name}`}
                            onSubmit={(n) => renameGroup(name, n)}
                            onDone={() => endRename(`[data-rail-group="${CSS.escape(name)}"]`)}
                          />
                        ) : null
                      }
                    />
                    {!collapsed && items.map(renderBubble)}
                    {!collapsed && (
                      <DropStrip
                        dragging={!!dragId}
                        hot={
                          dropTarget?.kind === "sectionEnd" && dropTarget.group === name
                        }
                        target={{ kind: "sectionEnd", group: name }}
                      />
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>

        <CfForwardsRail expanded={expanded} profiles={ordered} />

        {/* Divider + Agent Bridge */}
        <div className="mt-3 flex flex-col items-center gap-1.5">
          <span className={cn("mb-1 h-px rounded-full bg-border", expanded ? "w-full" : "w-7")} />
          <div
            className={cn(
              "group relative flex w-full items-center",
              expanded ? "justify-start pr-2" : "justify-center"
            )}
          >
            <RailRow
              expanded={expanded}
              tooltip={
                <span className="flex flex-col gap-0.5 text-left">
                  <span className="font-semibold text-text">Agent Bridge</span>
                  <span className="text-[10px] text-text-dim">
                    {bridgeRunning ? "running" : "off"} · {grantedCount} server
                    {grantedCount === 1 ? "" : "s"} with access
                  </span>
                  {approvals.length > 0 && (
                    <span className="text-[10px] text-danger">
                      {approvals.length} waiting for you
                    </span>
                  )}
                </span>
              }
              onClick={() => openDialog("agentBridge")}
              onContextMenu={masterBridgeMenu}
              ariaLabel="Agent Bridge"
              bubble={
                <span
                  className={cn(
                    "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-bg-subtle transition-colors group-hover:bg-bg-hover",
                    bridgeRunning ? "text-accent" : "text-text-dim group-hover:text-text"
                  )}
                >
                  <Radio size={19} />
                  {approvals.length > 0 ? (
                    <PendingBadge count={approvals.length} />
                  ) : (
                    <StatusDot kind={bridgeRunning ? "connected" : "idle"} />
                  )}
                </span>
              }
              label={
                <span className="flex flex-col text-left">
                  <span className="text-[13px] font-medium text-text">Agent Bridge</span>
                  <span className="truncate text-[10px] text-text-dim">
                    {bridgeRunning
                      ? `${grantedCount} server${grantedCount === 1 ? "" : "s"} · running`
                      : "off"}
                  </span>
                </span>
              }
            />
          </div>
        </div>
      </div>

      {/* Pinned controls */}
      <div className="relative flex flex-col items-center gap-1 border-t border-border py-2">
        <div ref={searchToggleRef} className="contents">
          <RailIconButton
            expanded={expanded}
            label="Search servers  ·  /"
            active={searchOpen}
            onClick={() => setSearchOpen((v) => !v)}
          >
            <Search size={17} />
          </RailIconButton>
        </div>
        <RailIconButton
          expanded={expanded}
          label="New connection"
          onClick={() => setEditing("new")}
        >
          <Plus size={19} />
        </RailIconButton>
        <RailIconButton
          expanded={expanded}
          label="Import connections…"
          onClick={() => openImport()}
        >
          <Download size={16} />
        </RailIconButton>
        <RailIconButton
          expanded={expanded}
          label={pinned ? "Collapse rail" : "Keep rail expanded"}
          active={pinned}
          onClick={() => setRailExpanded(!pinned)}
        >
          {pinned ? <ChevronsLeft size={18} /> : <ChevronsRight size={18} />}
        </RailIconButton>

        {searchOpen && (
          <RailSearch
            profiles={ordered}
            connectedIds={connectedIds}
            onPick={pickFromSearch}
            onClose={() => setSearchOpen(false)}
            toggleRef={searchToggleRef}
          />
        )}
      </div>

      {/* Portaled: the rail's z-dropdown layer is a stacking context, which would
          otherwise cap these dialogs at z-30 instead of their own z-modal/menu. */}
      {createPortal(
        <>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menu.items}
          onClose={() => setMenu(null)}
        />
      )}
      {editing && (
        <ProfileEditor
          profile={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
      {groupPrompt && (
        <GroupNameDialog
          title={
            groupPrompt.kind === "assign"
              ? groupPrompt.profiles.length === 1
                ? `Group for “${groupPrompt.profiles[0].name}”`
                : `Group for ${groupPrompt.profiles.length} servers`
              : `Rename “${groupPrompt.from}”`
          }
          initial={groupPrompt.kind === "rename" ? groupPrompt.from : ""}
          existing={groupNames}
          onSubmit={submitGroupPrompt}
          onClose={() => setGroupPrompt(null)}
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
      )}
      </div>
    </div>
  );
}

// Shared rail row: in compact mode it's a tooltip-wrapped icon button; in
// expanded mode a name/label column is shown to the right of the bubble and the
// tooltip only appears when the label is actually clipped (long server names).
// NOTE: the row must be the same height in both modes — the rail flies open on
// hover, and any height change would shift the list under the cursor.
function RailRow({
  expanded,
  tooltip,
  onClick,
  onContextMenu,
  ariaLabel,
  bubble,
  label,
  selected,
}: {
  expanded: boolean;
  /** Part of a multi-selection: the row is tinted. */
  selected?: boolean;
  tooltip: React.ReactNode;
  onClick: (e: React.MouseEvent) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  ariaLabel: string;
  bubble: React.ReactNode;
  label: React.ReactNode;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [clipped, setClipped] = useState(false);
  // Measured at hover/focus time (the rail may still be mid-expansion on mount).
  const measure = () => setClipped(isClipped(btnRef.current));
  const btn = (
    <button
      ref={btnRef}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onMouseEnter={expanded ? measure : undefined}
      onFocus={expanded ? measure : undefined}
      aria-label={ariaLabel}
      className={cn(
        // Keyboard focus is an outline; selection is a tint (and a ring on
        // the bubble); the active server is the accent pill — three looks.
        "relative flex items-center rounded-2xl outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        expanded && "w-full gap-2.5 px-2 text-left transition-colors",
        expanded && (selected ? "bg-accent-soft hover:bg-accent-soft" : "hover:bg-bg-hover")
      )}
    >
      {bubble}
      {expanded && (
        <span className="min-w-0 flex-1 overflow-hidden">{label}</span>
      )}
    </button>
  );
  if (expanded)
    return (
      <Tooltip
        portal
        side="right"
        label={clipped ? tooltip : null}
        className="w-full min-w-0"
      >
        {btn}
      </Tooltip>
    );
  return (
    <Tooltip portal side="right" label={tooltip}>
      {btn}
    </Tooltip>
  );
}

function RailBubble({
  profile: p,
  state,
  bridged,
  agent,
  pending,
  expanded,
  dragging,
  selected,
  problem,
  onClick,
  onContextMenu,
  onPointerDown,
  onKeyDown,
  onFocus,
  rename,
}: {
  profile: ConnectionProfile;
  /** In the rail's multi-selection. */
  selected: boolean;
  /** Why this profile can't connect as saved (shown as a warning marker). */
  problem: string | null;
  state: RowState;
  bridged: boolean;
  /** Levels granted to the agent on this server; null = no access. */
  agent: ProfileAccess | null;
  /** Agent requests waiting for approval on this server. */
  pending: number;
  expanded: boolean;
  dragging: boolean;
  onClick: (e: React.MouseEvent) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  onFocus?: () => void;
  /** The inline rename editor, laid over the name while renaming. */
  rename?: React.ReactNode;
}) {
  const focused = state === "focused";
  const connected = state === "focused" || state === "connected";
  const connecting = state === "connecting";
  const isError = state === "error";
  const plaintext = p.protocol === "ftp";
  const color = p.color || fallbackColor;
  const addr = profileAddress(p);
  const route = useConnections((s) => profileRoute(p, s.profiles));
  // Custom bubble glyph (profile.icon): a bundled Iconify key wins; an emoji /
  // short string renders as text; anything else (or an unknown key) falls back
  // to the name monogram.
  const customIcon = p.icon?.trim();
  const customBrand =
    customIcon && customIcon.includes(":") && BRAND_ICONS[customIcon]
      ? customIcon
      : null;
  const customText = customIcon && !customIcon.includes(":") ? customIcon : null;

  const bubble = (
    <span
      className={cn(
        // Rounded-square tile (not a circle) so it sits as a tidy list item when
        // the rail expands; a touch rounder when active for emphasis.
        "relative flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-bg-subtle text-[13px] font-bold leading-none transition-[border-radius,box-shadow] duration-150 motion-reduce:transition-none",
        (focused || connected) && "rounded-2xl",
        focused && "glow-accent",
        selected
          ? "ring-2 ring-accent"
          : isError
            ? "ring-1 ring-danger"
            : plaintext && "ring-1 ring-warning/50"
      )}
    >
      {/* Saved-but-offline servers dim their glyph so the open ones read at a
          glance down a long rail. */}
      <span
        className={cn(
          "flex items-center justify-center transition-opacity",
          !connected && !connecting && !isError && "opacity-55 group-hover:opacity-90"
        )}
      >
        {customBrand ? (
          <span style={{ color }}>
            <BrandIcon icon={customBrand} size={20} />
          </span>
        ) : (
          <span style={{ color }} className={customText ? "text-[16px]" : undefined}>
            {customText ?? monogram(p.name)}
          </span>
        )}
      </span>
      {/* Protocol brand mark — a small top-left chip that says "S3 / Azure / SSH
          / a Faro agent" at a glance. The colour monogram stays the connection's
          primary identity; this only adds recognizability, never replaces it. */}
      <span className="absolute -left-0.5 -top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-bg text-text-muted ring-1 ring-border">
        <BrandIcon icon={protocolIcon(p.protocol)} size={12} />
      </span>
      {pending > 0 ? (
        <PendingBadge count={pending} />
      ) : problem ? (
        <ProblemMark />
      ) : (
        <StatusDot
          kind={
            connected
              ? "connected"
              : connecting
                ? "connecting"
                : isError
                  ? "error"
                  : "idle"
          }
        />
      )}
      {agent && <AgentDot />}
    </span>
  );

  return (
    <div
      data-rail-profile-id={p.id}
      data-selected={selected || undefined}
      data-active={focused || undefined}
      data-broken={problem ? "" : undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      className={cn(
        "group relative flex w-full touch-none select-none items-center",
        expanded ? "justify-start pr-2" : "justify-center",
        dragging && "cursor-grabbing opacity-40"
      )}
    >
      {/* Active / connected pill on the rail's left edge. */}
      <span
        aria-hidden
        className={cn(
          "absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full transition-all duration-150 motion-reduce:transition-none",
          focused
            ? "h-7 bg-accent"
            : connected
              ? "h-3 bg-text group-hover:h-5"
              : "h-0 bg-text group-hover:h-3"
        )}
      />
      <RailRow
        expanded={expanded}
        selected={selected}
        onClick={onClick}
        onContextMenu={onContextMenu}
        ariaLabel={problem ? `${p.name} (${problem.toLowerCase()})` : p.name}
        tooltip={
          <span className="flex flex-col gap-0.5 text-left">
            <span className="font-semibold text-text">{p.name}</span>
            <span className="font-mono text-[10px] text-text-dim">{addr}</span>
            {route && <span className="text-[10px] text-text-dim">{route}</span>}
            {vaultSource(p) && (
              <span data-rail-vault className="text-[10px] text-text-dim">{vaultSource(p)}</span>
            )}
            <span className="text-[10px] text-text-dim">
              {PROTOCOL_LABEL[p.protocol]}
              {bridged ? " · agent connected" : ""}
            </span>
            {agent && (
              <span className="mt-0.5 border-t border-border pt-1 text-[10px] text-text-muted">
                Agent: {accessSummary(agent)}
              </span>
            )}
            {pending > 0 && (
              <span className="text-[10px] text-danger">
                {pending} request{pending === 1 ? "" : "s"} waiting for you
              </span>
            )}
            {problem && <span className="text-[10px] text-warning">{problem}</span>}
          </span>
        }
        bubble={bubble}
        label={
          <span className="flex flex-col">
            <span className="truncate text-[13px] font-medium text-text">
              {p.name}
            </span>
            <span className="truncate font-mono text-[10px] text-text-dim">
              {addr}
            </span>
          </span>
        }
      />
      {rename && expanded && <RenameOverlay>{rename}</RenameOverlay>}
    </div>
  );
}

// The rename editor sits over the row's name (outside its button, so typing
// can't click the row). Same row height, so nothing shifts.
function RenameOverlay({ children }: { children: React.ReactNode }) {
  return (
    <div className="absolute inset-y-0 left-[56px] right-2 z-10 flex items-center bg-bg text-[13px]">
      {children}
    </div>
  );
}

// Thin drop strip between rail sections (rail top, end of the ungrouped list,
// end of a group). Always rendered so it never shifts rows mid-drag; invisible
// normally, a faint line while a bubble is dragged, accent when it's the
// current drop target. It is what makes "drop above the first row", "drop
// below the last", and "drag out of a folder" possible.
function DropStrip({
  dragging,
  hot,
  target,
}: {
  dragging: boolean;
  hot: boolean;
  target: { kind: "top" } | { kind: "sectionEnd"; group: string | undefined };
}) {
  return (
    <div
      aria-hidden
      data-rail-drop={target.kind === "top" ? "top" : "end"}
      data-rail-group-name={target.kind === "sectionEnd" ? target.group : undefined}
      className="flex w-full items-center px-3 py-[3px]"
    >
      <span
        className={cn(
          "h-0.5 w-full rounded-full transition-colors",
          hot ? "bg-accent" : dragging ? "bg-border/40" : "bg-transparent"
        )}
      />
    </div>
  );
}

// A collapsible folder heading in the rail. Same height in compact and
// expanded modes (see RailRow's note) — compact shows a folder glyph, expanded
// shows the name, a count and a disclosure chevron. Also a drop target: drag a
// server onto it to file the server into the group.
function RailGroupHeader({
  name,
  count,
  members,
  agentAny,
  pending,
  collapsed,
  expanded,
  isDropTarget,
  selected,
  onToggle,
  onContextMenu,
  onKeyDown,
  rename,
}: {
  name: string;
  /** Every server in the folder is in the multi-selection. */
  selected: boolean;
  count: number;
  members: ConnectionProfile[];
  /** Any member is open to the agent → amber dot on the closed folder tile. */
  agentAny: boolean;
  /** Approvals waiting across the members → red count on the folder tile. */
  pending: number;
  collapsed: boolean;
  expanded: boolean;
  isDropTarget: boolean;
  onToggle: (e: React.MouseEvent) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  rename?: React.ReactNode;
}) {
  const label = `${name} group, ${count} server${count === 1 ? "" : "s"}`;
  const headerRef = useRef<HTMLButtonElement>(null);
  const [clipped, setClipped] = useState(false);
  const measure = () => setClipped(isClipped(headerRef.current));
  if (collapsed) {
    // Closed folder: one 44px tile with a 2×2 grid of member colours, same
    // height in both rail modes (see RailRow's note).
    const tile = (
      <span
        className={cn(
          "relative grid h-11 w-11 shrink-0 grid-cols-2 gap-[3px] rounded-xl bg-bg-subtle p-[7px] transition-colors group-hover:bg-bg-hover",
          (isDropTarget || selected) && "ring-2 ring-accent"
        )}
      >
        {[0, 1, 2, 3].map((i) => (
          <span
            key={i}
            className="rounded-[3px]"
            style={{
              background: members[i]
                ? members[i].color || fallbackColor
                : "transparent",
              opacity: members[i] ? 0.9 : 0,
            }}
          />
        ))}
        {pending > 0 ? <PendingBadge count={pending} /> : null}
        {agentAny && <AgentDot />}
      </span>
    );
    return (
      <div
        data-rail-group={name}
        onKeyDown={onKeyDown}
        className={cn(
          "group relative flex w-full items-center",
          expanded ? "justify-start pr-2" : "justify-center"
        )}
      >
        {rename && expanded && <RenameOverlay>{rename}</RenameOverlay>}
        <RailRow
          expanded={expanded}
          selected={selected}
          onClick={onToggle}
          onContextMenu={onContextMenu}
          ariaLabel={label}
          tooltip={
            <span className="flex flex-col gap-0.5 text-left">
              <span className="font-semibold text-text">{name}</span>
              <span className="text-[10px] text-text-dim">
                {count} server{count === 1 ? "" : "s"} · click to open
              </span>
            </span>
          }
          bubble={tile}
          label={
            <span className="flex flex-col">
              <span className="truncate text-[13px] font-medium text-text">{name}</span>
              <span className="text-[10px] text-text-dim">
                {count} server{count === 1 ? "" : "s"}
              </span>
            </span>
          }
        />
      </div>
    );
  }
  const btn = (
    <button
      ref={headerRef}
      onClick={onToggle}
      onContextMenu={onContextMenu}
      onMouseEnter={expanded ? measure : undefined}
      onFocus={expanded ? measure : undefined}
      aria-label={label}
      aria-expanded={!collapsed}
      className={cn(
        "flex h-6 items-center rounded-md text-text-dim outline-none transition-colors hover:bg-bg-hover hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
        expanded ? "w-full gap-1 px-2 text-left" : "w-9 justify-center",
        (isDropTarget || selected) && "bg-accent-soft text-accent"
      )}
    >
      {expanded ? (
        <>
          {collapsed ? (
            <ChevronRight size={11} className="shrink-0" />
          ) : (
            <ChevronDown size={11} className="shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate text-[10px] font-semibold uppercase tracking-wider">
            {name}
          </span>
          <span className="shrink-0 text-[10px] tabular-nums">{count}</span>
        </>
      ) : collapsed ? (
        <Folder size={14} />
      ) : (
        <FolderOpen size={14} />
      )}
    </button>
  );
  return (
    <div
      data-rail-group={name}
      onKeyDown={onKeyDown}
      className={cn(
        "relative mt-1.5 flex w-full items-center",
        expanded ? "justify-start px-1" : "justify-center"
      )}
    >
      {rename && expanded && (
        <div className="absolute inset-y-0 left-1 right-1 z-10 flex items-center bg-bg-panel text-[11px]">
          {rename}
        </div>
      )}
      {expanded ? (
        // Expanded, the name is on screen: a tooltip only when it's cut off.
        <Tooltip portal side="right" label={clipped ? name : null} className="w-full min-w-0">
          {btn}
        </Tooltip>
      ) : (
        <Tooltip
          portal
          side="right"
          label={`${name} — ${count} server${count === 1 ? "" : "s"}`}
        >
          {btn}
        </Tooltip>
      )}
    </div>
  );
}

// Minimal prompt for naming a group (create via "New group…" or rename). A
// datalist offers the existing names so joining a group is one pick away.
function GroupNameDialog({
  title,
  initial,
  existing,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  existing: string[];
  onSubmit: (name: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useDialog(panelRef, { onClose });
  useEffect(() => inputRef.current?.select(), []);
  const name = value.trim();
  const submit = () => name && onSubmit(name);
  return (
    <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        className="anim-modal w-72 rounded-xl border border-border bg-bg-panel p-4 shadow-elev-3"
      >
        <div className="mb-3 text-sm font-semibold">{title}</div>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
          list="rail-group-names"
          placeholder="Group name"
          aria-label="Group name"
          className="w-full rounded-md border border-border bg-bg-subtle px-2.5 py-1.5 text-sm outline-none focus:border-accent"
        />
        <datalist id="rail-group-names">
          {existing.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
        <div className="mt-4 flex justify-end gap-2">
          <button
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-bg-hover"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            className="btn-accent rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-40"
            disabled={!name}
            onClick={submit}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

// Corner chip (top-right): the agent has access to this server. Neutral like
// the protocol chip opposite it, because colour on the bubble means connection
// state only (the bottom-right StatusDot).
function AgentDot() {
  return (
    <span
      aria-hidden
      className="absolute -right-0.5 -top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-bg text-text-muted ring-1 ring-border"
    >
      <Bot size={10} />
    </span>
  );
}

// Amber warning (bottom-right, in the status dot's slot): the profile can't
// connect as saved. Its menu is cut down to Edit, Test and Delete.
function ProblemMark() {
  return (
    <span
      aria-hidden
      className="absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-bg text-warning ring-1 ring-border"
    >
      <TriangleAlert size={10} strokeWidth={2.5} />
    </span>
  );
}

// Red count (bottom-right, over the status dot): agent requests waiting on
// the user. Same slot as the status dot so a busy rail never stacks badges.
function PendingBadge({ count }: { count: number }) {
  return (
    <span
      aria-label={`${count} waiting for approval`}
      className="absolute -bottom-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-danger px-1 text-[10px] font-semibold leading-none text-bg ring-2 ring-bg"
    >
      {count}
    </span>
  );
}

// The one place color means connection state — mirrors ConnectionManager's Lamp,
// rendered as a corner badge on the bubble.
function StatusDot({
  kind,
}: {
  kind: "connected" | "connecting" | "error" | "idle";
}) {
  return (
    <span className="absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-bg">
      <span
        className={cn(
          "h-2 w-2 rounded-full",
          kind === "connected"
            ? "bg-success ring-2 ring-success/25"
            : kind === "connecting"
              ? "bg-accent animate-pulse motion-reduce:animate-none"
              : kind === "error"
                ? "bg-danger"
                : "border border-text-dim"
        )}
      />
    </span>
  );
}

function RailIconButton({
  children,
  label,
  active,
  expanded,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  active?: boolean;
  expanded?: boolean;
  onClick: () => void;
}) {
  const btn = (
    <button
      onClick={onClick}
      aria-label={label}
      className={cn(
        // h-9 in BOTH modes — hover-expansion must not change row heights (the
        // list would shift under the cursor).
        "flex h-9 items-center rounded-xl transition-colors",
        expanded ? "w-full gap-2.5 px-2 text-left" : "w-9 justify-center",
        active
          ? "bg-accent-soft text-accent"
          : "text-text-muted hover:bg-bg-hover hover:text-text"
      )}
    >
      <span
        className={cn(
          "flex shrink-0 items-center justify-center",
          expanded && "w-9"
        )}
      >
        {children}
      </span>
      {expanded && (
        <span className="min-w-0 flex-1 truncate text-[12px]">{label}</span>
      )}
    </button>
  );
  if (expanded) return btn;
  return (
    <Tooltip portal side="right" label={label}>
      {btn}
    </Tooltip>
  );
}

// Searchable popover over every saved server — the rail's replacement for the
// old sidebar filter. Click a result to focus it (if open) or connect.
function RailSearch({
  profiles,
  connectedIds,
  onPick,
  onClose,
  toggleRef,
}: {
  profiles: ConnectionProfile[];
  connectedIds: Set<string>;
  onPick: (p: ConnectionProfile) => void;
  onClose: () => void;
  /** The button that toggles search: its own click closes it, so an outside
   *  mousedown there must not close first (the click would just reopen it). */
  toggleRef: React.RefObject<HTMLElement>;
}) {
  const [query, setQuery] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    // Esc peels one layer: the typed query first, then the popover.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (inputRef.current && inputRef.current.value) {
        e.preventDefault();
        setQuery("");
        inputRef.current.focus();
        return;
      }
      onClose();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrapRef.current?.contains(t) && !toggleRef.current?.contains(t))
        onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  // Loose match: separators ignored, each word on its own, ranked best first.
  const results = searchRank(profiles, query, (p) => [
    { text: p.name, weight: 40 },
    { text: p.group, weight: 25 },
    { text: p.host, weight: 20 },
    { text: p.username, weight: 10 },
    { text: p.bucket, weight: 10 },
    { text: p.account, weight: 10 },
    { text: PROTOCOL_LABEL[p.protocol], weight: 0 },
  ]);

  return (
    <div
      ref={wrapRef}
      className="anim-modal absolute bottom-2 left-full z-menu ml-2 w-72 overflow-hidden rounded-lg border border-border bg-bg-panel shadow-elev-3"
    >
      <div className="border-b border-border bg-bg-subtle px-2 py-1.5">
        <div className="relative">
          <Search
            size={12}
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-text-dim"
          />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && results[0]) onPick(results[0]);
            }}
            placeholder="Search servers…"
            aria-label="Search servers"
            className="w-full rounded-md border border-border-subtle bg-bg px-7 py-1 text-xs outline-none focus:border-accent"
          />
          {query && (
            <button
              onClick={() => setQuery("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-text-dim hover:text-text"
              aria-label="Clear search"
            >
              <X size={11} />
            </button>
          )}
        </div>
      </div>
      <div className="max-h-80 overflow-y-auto py-1">
        {results.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-text-dim">
            {query.trim() ? <>No servers match “{query}”.</> : "No servers yet."}
          </div>
        ) : (
          results.map((p) => {
            const online = connectedIds.has(p.id);
            return (
              <button
                key={p.id}
                onClick={() => onPick(p)}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-bg-hover"
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: p.color || fallbackColor }}
                />
                {/* Real protocol/brand logo (S3, Azure, SSH, the Faro
                    lighthouse…) instead of a generic cloud/server glyph. */}
                <span className="flex h-4 w-4 shrink-0 items-center justify-center text-text-dim">
                  <BrandIcon icon={protocolIcon(p.protocol)} size={14} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium">{p.name}</div>
                  <div className="truncate font-mono text-[10px] text-text-dim">
                    {profileAddress(p)}
                  </div>
                </div>
                {online && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-success"
                    title="Connected"
                  />
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
