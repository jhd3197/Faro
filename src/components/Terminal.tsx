import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Plus,
  X,
  TerminalSquare,
  PictureInPicture2,
  Braces,
  Settings2,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Maximize2,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Laptop,
  Eraser,
  ClipboardCopy,
  Save,
  RadioTower,
  Lock,
  LockOpen,
  Pin,
  PinOff,
  CopyPlus,
  History,
  RotateCw,
  Check,
  Bot,
} from "lucide-react";
import {
  clearTerminal,
  copyTerminalOutput,
  saveTerminalOutput,
} from "@/lib/terminalActions";
import { LOCAL_SESSION, type LocalShell, type SessionId } from "@/lib/types";
import { localShells, openLocalTerminal } from "@/lib/localTerminal";
import { localAgents, openAgentOnServer } from "@/lib/localAgents";
import {
  detachedSessions,
  persistEnabled,
  restoreWorkspace,
  startWorkspaceSync,
} from "@/lib/terminalWorkspace";
import { persistNameFor } from "@/lib/terminalWorkspaceCore";
import { ipc } from "@/lib/ipc";
import { relTime } from "@/lib/format";
import { setSetting } from "@/stores/settingsStore";
import {
  acquirePane,
  disposePane,
  getPane,
  terminalOptions,
  type PaneState,
} from "@/lib/terminalRegistry";
import { noteTerminalFocus } from "@/lib/termInput";
import { useSettings, TERMINAL_THEMES } from "@/stores/settingsStore";
import { useConnections } from "@/stores/connectionsStore";
import { useSnippets } from "@/stores/snippetsStore";
import {
  useTerminals,
  dockTabsOf,
  type TerminalTab,
  type PaneNode,
  type SplitDir,
} from "@/stores/terminalsStore";
import { openTerminalWindow, popoutBufferKey } from "@/lib/popout";
import { InlineRename } from "@faro/file-ui";
import { useKeyOf } from "@/lib/keybindings";
import { TERMINAL_CHORDS } from "@/lib/terminalChords";
import { useLayout } from "@/stores/layoutStore";
import { useTabDrag } from "@/hooks/useTabDrag";
import { keyCombo } from "@/lib/shortcuts";
import { toast } from "@/stores/toastStore";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { cn } from "@/lib/cn";

/// Tabbed terminal dock. Each tab owns a LAYOUT TREE of panes (Plan 11): a leaf
/// is one shell (its own PTY channel on the shared SSH connection), a split
/// arranges two subtrees. Every tab across all sessions stays mounted; only the
/// active tab's tree is visible. xterm instances live in the terminal registry
/// (outside React) so scrollback survives tab switches, dock toggles, splits,
/// popouts, and HMR — components only attach/detach the cached node.
export function TerminalDock({
  sessionId,
  visible,
}: {
  sessionId: SessionId | null;
  visible: boolean;
}) {
  const tabs = useTerminals((s) => s.tabs);
  const activeId = useTerminals((s) => s.activeId);
  const openTab = useTerminals((s) => s.openTab);
  const closeTab = useTerminals((s) => s.closeTab);
  const closeTabs = useTerminals((s) => s.closeTabs);
  const moveTab = useTerminals((s) => s.moveTab);
  const setActive = useTerminals((s) => s.setActive);
  const renameTab = useTerminals((s) => s.renameTab);
  const splitActivePane = useTerminals((s) => s.splitActivePane);
  const toggleZoom = useTerminals((s) => s.toggleZoom);
  const toggleBroadcast = useTerminals((s) => s.toggleBroadcast);
  const toggleLock = useTerminals((s) => s.toggleLock);
  const togglePin = useTerminals((s) => s.togglePin);
  const duplicateTab = useTerminals((s) => s.duplicateTab);

  // A locked tab refuses to close and says why; bulk closes report how many
  // locked tabs they left open.
  const closeOne = (tab: TerminalTab) => {
    if (!closeTab(tab.id)) toast.info("This tab is locked", "Unlock it to close it.");
  };
  const closeMany = (ids: string[], focus?: string) => {
    const kept = closeTabs(ids, focus);
    if (kept > 0) toast.info(`${kept} locked ${kept === 1 ? "tab" : "tabs"} kept open`);
    return kept;
  };
  const snippets = useSnippets((s) => s.snippets);
  const requestInsert = useSnippets((s) => s.requestInsert);
  const openSnippets = useSnippets((s) => s.openPanel);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(
    null
  );
  const keyOf = useKeyOf();

  // The strip shows this connection's shells, then the local ones. A drag
  // reports an index in the strip; a tab only moves among its own kind.
  const sessionTabs = dockTabsOf(tabs, sessionId);
  const remoteCount = sessionTabs.filter((t) => t.sessionId !== LOCAL_SESSION).length;
  const moveInStrip = (id: string, index: number) => {
    const local = tabs.find((t) => t.id === id)?.sessionId === LOCAL_SESSION;
    moveTab(id, local ? index - remoteCount : index);
  };
  const { stripRef, dragId, onPointerDown, onClickCapture } = useTabDrag(moveInStrip);

  // A new tab is a shell on the focused server when it has one, else local.
  const newTab = () => {
    if (sessionId) openTab(sessionId);
    else void openLocalTerminal();
  };
  const openNewTabMenu = async (e: React.MouseEvent) => {
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const shells: LocalShell[] = await localShells(true);
    const items: MenuItem[] = [];
    if (sessionId) {
      items.push({
        label: "Shell on this server",
        icon: <TerminalSquare size={12} />,
        onClick: () => openTab(sessionId),
        separatorAfter: true,
      });
    }
    // Agents on this computer, opened against the focused connection (any
    // backend: they work through the Agent Bridge, not a shell).
    const target = useConnections.getState().activeSessionId;
    const agents = target ? (await localAgents(true)).filter((a) => a.installed) : [];
    agents.forEach((agent, i) => {
      items.push({
        label: `${agent.name} on this server`,
        icon: <Bot size={12} />,
        onClick: () => void openAgentOnServer(agent.id, target!),
        separatorAfter: i === agents.length - 1,
      });
    });
    if (shells.length === 0) {
      items.push({
        label: "No local shell found",
        icon: <TerminalSquare size={12} />,
        disabled: true,
        onClick: () => {},
      });
    }
    shells.forEach((shell, i) => {
      items.push({
        label: shell.name,
        icon: <Laptop size={12} />,
        onClick: () => void openLocalTerminal({ shell: shell.id }),
        separatorAfter: !!sessionId && i === shells.length - 1,
      });
    });
    if (sessionId) {
      // Persistent shells: the choice is per connection, and sessions left on
      // the host by an earlier run can be picked up or ended from here.
      const on = persistEnabled(sessionId);
      const profileId = useConnections
        .getState()
        .sessions.find((x) => x.sessionId === sessionId)?.profileId;
      const left = on ? await detachedSessions(sessionId) : [];
      items.push({
        label: "Keep shells running after disconnect",
        icon: on ? <Check size={12} /> : <span className="inline-block w-3" />,
        disabled: !profileId,
        onClick: () => {
          if (!profileId) return;
          setSetting("terminalPersistOverrides", {
            ...useSettings.getState().terminalPersistOverrides,
            [profileId]: !on,
          });
          toast.info(
            on ? "New shells here end with the connection" : "New shells here keep running",
            on
              ? "Shells already open are not changed."
              : "They run inside tmux on the server and are picked up when you reconnect."
          );
        },
        separatorAfter: left.length > 0,
      });
      for (const s of left) {
        items.push({
          label: s.lastActivity
            ? `Attach shell left running (${relTime(s.lastActivity * 1000)} ago)`
            : "Attach shell left running",
          icon: <History size={12} />,
          onClick: () => openTab(sessionId, undefined, { persistName: s.name }),
        });
      }
      if (left.length > 0) {
        items.push({
          label: left.length === 1 ? "End that shell" : `End all ${left.length} left running`,
          icon: <X size={12} />,
          destructive: true,
          onClick: () => {
            void Promise.all(
              left.map((s) => ipc.terminalPersistKill(sessionId, s.name).catch(() => {}))
            ).then(() => toast.success(left.length === 1 ? "Shell ended" : `${left.length} shells ended`));
          },
        });
      }
    }
    setMenu({ x: r.left, y: r.bottom + 4, items });
  };

  // Move the active pane's shell into its own window: hand the live PTY over
  // (scrollback serialized through localStorage) and drop it here.
  const popOut = async (tab: TerminalTab) => {
    const entry = getPane(tab.activePaneId);
    const terminalId = entry?.getTerminalId() ?? null;
    if (entry && terminalId) {
      try {
        const buffer = entry.serialize();
        if (buffer) localStorage.setItem(popoutBufferKey(terminalId), buffer);
      } catch {}
      entry.setHandedOff(true);
    }
    try {
      await openTerminalWindow({
        sessionId: tab.sessionId,
        title: tab.title,
        terminalId: terminalId ?? undefined,
        historyKey: useConnections
          .getState()
          .sessions.find((x) => x.sessionId === tab.sessionId)?.profileId,
      });
      // Dispose won't close the handed-off PTY; the new window owns it now.
      useTerminals
        .getState()
        .closePane(tab.id, tab.activePaneId, { remember: false, force: true });
    } catch (e) {
      if (entry && terminalId) {
        entry.setHandedOff(false);
        localStorage.removeItem(popoutBufferKey(terminalId));
      }
      toast.error("Pop out failed", String(e));
    }
  };

  // The split items act on the right-clicked tab, so their chord is shown as a
  // hint only (pressed, a chord acts on the active tab, maybe another one).
  const hintOf = (id: string, def: string) => ({ hint: keyOf(id, def).hint });

  const tabMenuItems = (tab: TerminalTab): MenuItem[] => {
    const at = sessionTabs.findIndex((t) => t.id === tab.id);
    const others = sessionTabs.filter((t) => t.id !== tab.id).map((t) => t.id);
    const toRight = sessionTabs.slice(at + 1).map((t) => t.id);
    return [
      {
        label: "Split right",
        icon: <SplitSquareHorizontal size={12} />,
        onClick: () => splitActivePane(tab.id, "row"),
        ...hintOf("term-split-right", TERMINAL_CHORDS.splitRight),
      },
      {
        label: "Split down",
        icon: <SplitSquareVertical size={12} />,
        onClick: () => splitActivePane(tab.id, "col"),
        separatorAfter: true,
        ...hintOf("term-split-down", TERMINAL_CHORDS.splitDown),
      },
      {
        label: tab.broadcast ? "Stop broadcasting input" : "Broadcast input to all panes",
        icon: <RadioTower size={12} />,
        disabled: tab.root.kind !== "split" && !tab.broadcast,
        onClick: () => toggleBroadcast(tab.id),
        separatorAfter: true,
      },
      {
        label: "Clear",
        icon: <Eraser size={12} />,
        onClick: () => clearTerminal(tab),
        ...hintOf("term-clear", TERMINAL_CHORDS.clear),
      },
      {
        label: "Copy all output",
        icon: <ClipboardCopy size={12} />,
        onClick: () => void copyTerminalOutput(tab),
      },
      {
        label: "Save output to file…",
        icon: <Save size={12} />,
        onClick: () => void saveTerminalOutput(tab),
        separatorAfter: true,
      },
      {
        label: "Pop out active pane",
        icon: <PictureInPicture2 size={12} />,
        // No PTY id yet (shell still opening) → nothing to hand off.
        disabled: !getPane(tab.activePaneId)?.getTerminalId(),
        onClick: () => void popOut(tab),
        separatorAfter: true,
      },
      {
        label: "Duplicate tab",
        icon: <CopyPlus size={12} />,
        onClick: () => duplicateTab(tab.id),
      },
      {
        label: tab.pinned ? "Unpin tab" : "Pin tab",
        icon: tab.pinned ? <PinOff size={12} /> : <Pin size={12} />,
        onClick: () => togglePin(tab.id),
      },
      {
        label: tab.locked ? "Unlock tab" : "Lock tab",
        icon: tab.locked ? <LockOpen size={12} /> : <Lock size={12} />,
        onClick: () => toggleLock(tab.id),
        separatorAfter: true,
      },
      {
        label: "Close",
        icon: <X size={12} />,
        destructive: true,
        disabled: !!tab.locked,
        onClick: () => closeOne(tab),
      },
      {
        label: "Close others",
        icon: <span className="inline-block w-3" />,
        destructive: true,
        disabled: others.length === 0,
        onClick: () => closeMany(others, tab.id),
      },
      {
        label: "Close to the right",
        icon: <span className="inline-block w-3" />,
        destructive: true,
        disabled: toRight.length === 0,
        onClick: () => closeMany(toRight, tab.id),
      },
      {
        label: "Close all",
        icon: <span className="inline-block w-3" />,
        destructive: true,
        onClick: () => {
          const kept = closeMany(sessionTabs.map((t) => t.id));
          // An empty dock would just open a fresh shell; hide it instead.
          if (kept === 0) useLayout.getState().setTerminalOpen(false);
        },
      },
    ];
  };

  // Overflow: chevrons only while the tabs are wider than the strip.
  const [overflow, setOverflow] = useState({ any: false, left: false, right: false });
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const measure = () => {
      const any = el.scrollWidth > el.clientWidth + 1;
      const next = {
        any,
        left: any && el.scrollLeft > 0,
        right: any && el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
      };
      setOverflow((cur) =>
        cur.any === next.any && cur.left === next.left && cur.right === next.right
          ? cur
          : next
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [stripRef, sessionTabs.length, visible]);

  // Keep the active tab in view; scrolls only when it's clipped.
  useEffect(() => {
    const strip = stripRef.current;
    if (!visible || !activeId || !strip) return;
    const chip = strip.querySelector<HTMLElement>(`[data-term-tab-id="${activeId}"]`);
    if (!chip) return;
    // By hand rather than scrollIntoView, which may also scroll the
    // overflow-hidden panes around the dock.
    const s = strip.getBoundingClientRect();
    const c = chip.getBoundingClientRect();
    if (c.left < s.left) strip.scrollLeft -= s.left - c.left + 4;
    else if (c.right > s.right) strip.scrollLeft += c.right - s.right + 4;
  }, [visible, activeId, sessionTabs.length, overflow.any, stripRef]);

  const scrollStrip = (dir: -1 | 1) => {
    const el = stripRef.current;
    if (el) el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.6), behavior: "smooth" });
  };

  const openSplitMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!activeId) return;
    setMenu({
      x: r.left,
      y: r.bottom + 4,
      items: [
        {
          label: "Split right",
          icon: <SplitSquareHorizontal size={12} />,
          onClick: () => splitActivePane(activeId, "row"),
        },
        {
          label: "Split down",
          icon: <SplitSquareVertical size={12} />,
          onClick: () => splitActivePane(activeId, "col"),
          separatorAfter: true,
        },
        {
          label: "Zoom active pane",
          icon: <Maximize2 size={12} />,
          onClick: () => toggleZoom(activeId),
        },
      ],
    });
  };

  const openSnippetMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItem[] = [];
    if (snippets.length === 0) {
      items.push({ label: "No snippets yet", icon: <Braces size={12} />, disabled: true, onClick: () => {} });
    } else {
      snippets.slice(0, 12).forEach((s, i, arr) => {
        items.push({
          label: s.name || "(unnamed)",
          icon: <Braces size={12} />,
          onClick: () => requestInsert(s),
          separatorAfter: i === arr.length - 1,
        });
      });
    }
    items.push({
      label: "Manage snippets…",
      icon: <Settings2 size={12} />,
      onClick: () => openSnippets(),
    });
    setMenu({ x: r.left, y: r.bottom + 4, items });
  };

  // Open a first shell when the dock is shown for a session that has none.
  const shownRef = useRef<{ session: typeof sessionId; count: number } | null>(null);
  useEffect(() => {
    if (!visible) {
      shownRef.current = null;
      return;
    }
    const before = shownRef.current;
    shownRef.current = { session: sessionId, count: sessionTabs.length };
    // The last tab was just closed (its ×, the menu, the shortcut, or moved
    // to a window): hide the panel instead of opening a fresh shell in its
    // place, which looked like the close did nothing.
    if (before && before.session === sessionId && before.count > 0 && sessionTabs.length === 0) {
      useLayout.getState().setTerminalOpen(false);
      return;
    }
    let cancelled = false;
    // The saved workspace first: this server's, and the local shells'. Then a
    // fresh shell where there is still nothing: on a server shown for the
    // first time, or whenever the strip is empty.
    void (async () => {
      const remote = sessionId ? await restoreWorkspace(sessionId) : "done";
      await restoreWorkspace(LOCAL_SESSION);
      if (cancelled) return;
      const all = useTerminals.getState().tabs;
      const empty = dockTabsOf(all, sessionId).length === 0;
      if (sessionId) {
        const hasOwn = all.some((t) => t.sessionId === sessionId);
        if (!hasOwn && (remote === "first" || empty)) openTab(sessionId);
      } else if (empty) {
        void openLocalTerminal();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, sessionId, sessionTabs.length, openTab]);

  useEffect(() => startWorkspaceSync(), []);

  // While shown, keep the active tab pointed at one in the focused session.
  useEffect(() => {
    if (!visible) return;
    if (!activeId || !sessionTabs.some((t) => t.id === activeId)) {
      const first = sessionTabs[0];
      if (first) setActive(first.id);
    }
  }, [visible, sessionId, sessionTabs, activeId, setActive]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border bg-bg-subtle px-2">
        {overflow.any && (
          <StripChevron dir="left" disabled={!overflow.left} onClick={() => scrollStrip(-1)} />
        )}
        <div
          ref={stripRef}
          data-term-tab-strip
          onClickCapture={onClickCapture}
          className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {sessionTabs.map((tab) => (
            <TabChip
              key={tab.id}
              tab={tab}
              active={tab.id === activeId}
              dragging={tab.id === dragId}
              onPointerDown={(e) => onPointerDown(e, tab.id)}
              onClick={() => setActive(tab.id)}
              onClose={() => closeOne(tab)}
              onUnlock={() => toggleLock(tab.id)}
              onRename={(title) => renameTab(tab.id, title)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, items: tabMenuItems(tab) });
              }}
            />
          ))}
        </div>
        {overflow.any && (
          <StripChevron dir="right" disabled={!overflow.right} onClick={() => scrollStrip(1)} />
        )}
        <button
          onClick={newTab}
          onContextMenu={(e) => void openNewTabMenu(e)}
          title={sessionId ? "New shell (right-click for local shells)" : "New local shell (right-click to choose)"}
          data-term-new-tab
          className="ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text"
        >
          <Plus size={12} />
        </button>
        <button
          onClick={(e) => void openNewTabMenu(e)}
          title="Choose a shell"
          aria-label="Choose a shell"
          data-term-new-tab-menu
          className="flex h-6 w-4 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text"
        >
          <ChevronDown size={11} />
        </button>
        <div className="flex-1" />
        {sessionTabs.length > 0 && (
          <button
            onClick={openSplitMenu}
            title="Split terminal"
            className="flex h-6 shrink-0 items-center justify-center rounded-md px-1.5 text-text-muted hover:bg-bg-hover hover:text-text"
          >
            <SplitSquareHorizontal size={13} />
          </button>
        )}
        {sessionTabs.length > 0 && (
          <button
            onClick={openSnippetMenu}
            title="Insert snippet"
            className="flex h-6 shrink-0 items-center justify-center rounded-md px-1.5 text-text-muted hover:bg-bg-hover hover:text-text"
          >
            <Braces size={13} />
          </button>
        )}
      </div>
      <div className="relative flex-1 overflow-hidden">
        {/* Every tab stays mounted; only the focused session's active tab is
            shown. Zoom collapses the view to one pane (others stay alive in the
            registry). This is what keeps background shells alive. */}
        {tabs.map((tab) => {
          const isVisible = visible && tab.id === activeId;
          const node: PaneNode = tab.zoomedPaneId
            ? { kind: "leaf", paneId: tab.zoomedPaneId }
            : tab.root;
          return (
            <div
              key={tab.id}
              className={cn(
                "absolute inset-0",
                isVisible ? "" : "invisible pointer-events-none"
              )}
              aria-hidden={!isVisible}
            >
              <PaneView tab={tab} node={node} visible={isVisible} />
            </div>
          );
        })}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menu.items}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

function StripChevron({
  dir,
  disabled,
  onClick,
}: {
  dir: "left" | "right";
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      data-strip-chevron={dir}
      aria-label={dir === "left" ? "Scroll tabs left" : "Scroll tabs right"}
      className="flex h-6 w-5 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text disabled:opacity-30 disabled:hover:bg-transparent"
    >
      {dir === "left" ? <ChevronLeft size={12} /> : <ChevronRight size={12} />}
    </button>
  );
}

function TabChip({
  tab,
  active,
  dragging,
  onPointerDown,
  onClick,
  onClose,
  onUnlock,
  onRename,
  onContextMenu,
}: {
  tab: TerminalTab;
  active: boolean;
  dragging: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onClick: () => void;
  onClose: () => void;
  onUnlock: () => void;
  onRename: (title: string) => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const [editing, setEditing] = useState(false);
  const keyOf = useKeyOf();

  if (editing) {
    return (
      <div
        data-term-tab-id={tab.id}
        className={cn(
          "flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 ring-1 ring-inset",
          active ? "bg-bg-panel ring-accent/40" : "bg-bg-panel ring-border"
        )}
      >
        <TerminalSquare size={11} className="text-text-muted" />
        <span className="flex w-24 text-[11px]">
          <InlineRename
            value={tab.title}
            aria-label={`Rename tab ${tab.title}`}
            onSubmit={onRename}
            onDone={() => setEditing(false)}
          />
        </span>
      </div>
    );
  }

  return (
    <button
      data-term-tab-id={tab.id}
      data-active={active || undefined}
      data-dragging={dragging || undefined}
      data-pinned={tab.pinned || undefined}
      data-locked={tab.locked || undefined}
      onPointerDown={onPointerDown}
      // Middle-click closes: stop the autoscroll cursor on press, close on
      // release.
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onMouseUp={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        onClose();
      }}
      onClick={onClick}
      onDoubleClick={() => setEditing(true)}
      onKeyDown={(e) => {
        if (e.defaultPrevented || keyCombo(e.nativeEvent) !== keyOf("focus.rename").combo) return;
        e.preventDefault();
        setEditing(true);
      }}
      onContextMenu={onContextMenu}
      title={`${tab.title} — double-click or ${keyOf("focus.rename").hint ?? "F2"} to rename`}
      className={cn(
        "group/tab flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11px] transition-colors",
        active
          ? "bg-bg-panel text-text ring-1 ring-inset ring-accent/30"
          : "text-text-muted hover:bg-bg-hover hover:text-text",
        dragging && "cursor-grabbing bg-bg-hover opacity-80 shadow-sm ring-1 ring-inset ring-accent/60"
      )}
    >
      {tab.pinned ? (
        <Pin size={11} className={cn("shrink-0", active && "text-accent")} />
      ) : tab.sessionId === LOCAL_SESSION ? (
        <Laptop size={11} className={cn("shrink-0", active && "text-accent")} />
      ) : (
        <TerminalSquare size={11} className={cn("shrink-0", active && "text-accent")} />
      )}
      <span className={cn("truncate", tab.pinned ? "max-w-[7rem]" : "max-w-[18rem]")}>
        {tab.title}
      </span>
      {tab.locked ? (
        <span
          role="button"
          tabIndex={-1}
          aria-label={`Unlock ${tab.title}`}
          title="Locked. Click to unlock."
          data-term-tab-lock
          onClick={(e) => {
            e.stopPropagation();
            onUnlock();
          }}
          className="ml-0.5 flex h-4 w-4 items-center justify-center rounded text-text-dim hover:bg-bg-hover hover:text-text"
        >
          <Lock size={10} />
        </span>
      ) : tab.pinned ? null : (
        <span
          role="button"
          tabIndex={-1}
          aria-label={`Close ${tab.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className="ml-0.5 flex h-4 w-4 items-center justify-center rounded text-text-dim opacity-0 hover:bg-bg-hover hover:text-text group-hover/tab:opacity-100"
        >
          <X size={10} />
        </span>
      )}
    </button>
  );
}

// ---- Layout tree rendering ----

function PaneView({
  tab,
  node,
  visible,
}: {
  tab: TerminalTab;
  node: PaneNode;
  visible: boolean;
}) {
  if (node.kind === "leaf") {
    return <TerminalLeaf tab={tab} paneId={node.paneId} visible={visible} />;
  }
  return <SplitView tab={tab} node={node} visible={visible} />;
}

function SplitView({
  tab,
  node,
  visible,
}: {
  tab: TerminalTab;
  node: Extract<PaneNode, { kind: "split" }>;
  visible: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const setSplitRatio = useTerminals((s) => s.setSplitRatio);
  const onDrag = (clientX: number, clientY: number) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const ratio =
      node.dir === "row"
        ? (clientX - r.left) / r.width
        : (clientY - r.top) / r.height;
    setSplitRatio(tab.id, node.id, ratio);
  };
  return (
    <div
      ref={ref}
      className={cn(
        "flex h-full w-full",
        node.dir === "row" ? "flex-row" : "flex-col"
      )}
    >
      <div
        className="relative min-h-0 min-w-0 overflow-hidden"
        style={{ flex: `0 0 ${node.ratio * 100}%` }}
      >
        <PaneView tab={tab} node={node.a} visible={visible} />
      </div>
      <SplitHandle
        dir={node.dir}
        onDrag={onDrag}
        onReset={() => setSplitRatio(tab.id, node.id, 0.5)}
      />
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        <PaneView tab={tab} node={node.b} visible={visible} />
      </div>
    </div>
  );
}

function SplitHandle({
  dir,
  onDrag,
  onReset,
}: {
  dir: SplitDir;
  onDrag: (clientX: number, clientY: number) => void;
  /** Double-click: back to an even split. */
  onReset: () => void;
}) {
  const start = (e: React.MouseEvent) => {
    e.preventDefault();
    const move = (ev: MouseEvent) => onDrag(ev.clientX, ev.clientY);
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
    document.body.style.userSelect = "none";
    document.body.style.cursor = dir === "row" ? "col-resize" : "row-resize";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  return (
    <div
      onMouseDown={start}
      onDoubleClick={onReset}
      title="Drag to resize, double-click to reset"
      data-split-handle
      className={cn(
        "z-20 shrink-0 bg-border transition-colors hover:bg-accent/60",
        dir === "row" ? "w-1 cursor-col-resize" : "h-1 cursor-row-resize"
      )}
    />
  );
}

function TerminalLeaf({
  tab,
  paneId,
  visible,
}: {
  tab: TerminalTab;
  paneId: string;
  visible: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PaneState>({
    status: "opening",
    error: null,
    exitCode: null,
  });
  // Bumped to reopen an ended pane in place (same pane id, so a persistent
  // pane reattaches to its shell on the host).
  const [epoch, setEpoch] = useState(0);
  const persistName = tab.persist
    ? tab.persistNames?.[paneId] ?? persistNameFor(paneId)
    : undefined;

  const fontSize = useSettings((s) => s.terminalFontSize);
  const fontFamily = useSettings((s) => s.terminalFontFamily);
  const themeKey = useSettings((s) => s.terminalTheme);
  const lineHeight = useSettings((s) => s.terminalLineHeight);
  const cursorStyle = useSettings((s) => s.terminalCursorStyle);
  const cursorBlink = useSettings((s) => s.terminalCursorBlink);
  const broadcasting = useTerminals(
    (s) => !!s.tabs.find((t) => t.id === tab.id)?.broadcast
  );

  const setPaneActive = useTerminals((s) => s.setPaneActive);
  const closePane = useTerminals((s) => s.closePane);
  const isActive = useTerminals(
    (s) => s.tabs.find((t) => t.id === tab.id)?.activePaneId === paneId
  );
  const isSplit = useTerminals((s) => {
    const t = s.tabs.find((t) => t.id === tab.id);
    return t ? t.root.kind === "split" : false;
  });

  // Acquire + attach the registry instance; detach (NEVER dispose — the store
  // owns disposal) on unmount. Capturing `host` targets detach at this leaf so a
  // re-parent doesn't yank the node out of the leaf that adopted it.
  useEffect(() => {
    const host = hostRef.current;
    const initialCommand =
      tab.initialPaneId === paneId ? tab.initialCommand : undefined;
    const entry = acquirePane(paneId, {
      sessionId: tab.sessionId,
      initialCommand,
      shell: tab.shell,
      cwd: tab.cwd,
      persistName,
    });
    if (host) entry.attach(host);
    const unsub = entry.subscribe(setState);
    return () => {
      if (host) entry.detach(host);
      unsub();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, epoch]);

  // Refit whenever the host resizes (splits, ratio drags, zoom, dock show).
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => getPane(paneId)?.refit());
    ro.observe(el);
    return () => ro.disconnect();
  }, [paneId]);

  // Fit + focus the active pane on becoming visible.
  useEffect(() => {
    if (!visible) return;
    const raf = requestAnimationFrame(() => {
      const entry = getPane(paneId);
      if (!entry) return;
      entry.refit();
      if (isActive) {
        entry.term.focus();
        noteTerminalFocus(paneId);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, isActive, paneId]);

  // Live-apply font/theme without recreating the term.
  useEffect(() => {
    const entry = getPane(paneId);
    if (!entry) return;
    Object.assign(entry.term.options, terminalOptions(useSettings.getState()));
    if (visible) entry.refit();
  }, [fontSize, fontFamily, themeKey, lineHeight, cursorStyle, cursorBlink, visible, paneId]);

  const theme = TERMINAL_THEMES[themeKey];

  return (
    <div
      className={cn(
        "group absolute inset-0 flex flex-col",
        visible ? "" : "pointer-events-none invisible",
        isSplit && isActive && !broadcasting && "z-10 ring-1 ring-inset ring-accent/50",
        broadcasting && "z-10 ring-1 ring-inset ring-warning/70"
      )}
      aria-hidden={!visible}
    >
      <div
        ref={hostRef}
        onMouseDown={() => {
          getPane(paneId)?.term.focus();
          noteTerminalFocus(paneId);
          setPaneActive(tab.id, paneId);
        }}
        className="h-full w-full flex-1 overflow-hidden"
        style={{ background: theme.background }}
      />
      {isSplit && (
        <button
          onClick={() => closePane(tab.id, paneId)}
          title="Close pane"
          className="absolute right-1.5 top-1.5 z-20 rounded p-0.5 text-text-dim opacity-0 hover:bg-bg-hover hover:text-danger group-hover:opacity-100"
        >
          <X size={12} />
        </button>
      )}
      {broadcasting && (
        <div
          data-term-broadcast
          className="pointer-events-none absolute bottom-1.5 right-2 z-20 flex items-center gap-1 rounded bg-warning/90 px-1.5 py-0.5 text-[10px] font-medium text-black"
        >
          <RadioTower size={10} />
          Broadcasting
        </div>
      )}
      {state.status === "opening" && (
        <div className="pointer-events-none absolute left-2 top-2 rounded bg-bg-panel/70 px-1.5 py-0.5 text-[10px] text-text-dim">
          opening…
        </div>
      )}
      {state.status === "exited" && (
        <button
          data-term-restart
          onClick={() => {
            // Detach, never end: a persistent shell may still be running.
            disposePane(paneId, { detach: true });
            setEpoch((e) => e + 1);
          }}
          className="absolute bottom-2 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-md border border-border bg-bg-panel px-2.5 py-1 text-xs text-text shadow-sm hover:bg-bg-hover"
        >
          <RotateCw size={12} />
          {persistName ? "Reattach" : "Restart shell"}
        </button>
      )}
      {state.error && (
        <div className="border-t border-border bg-danger-soft px-3 py-1 text-xs text-danger">
          {state.error}
        </div>
      )}
    </div>
  );
}

// Backwards-compatible re-export so any old import keeps working.
export const Terminal = TerminalDock;
