import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Bot, Laptop, Minus, Plus, Square, Copy as CopySquares, X, TerminalSquare } from "lucide-react";
import { AgentLaunchConfirm } from "./AgentLaunchConfirm";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { ipc, onTerminalData, onTerminalExit } from "@/lib/ipc";
import { localAgents, openAgentOnServer } from "@/lib/localAgents";
import { openExternal } from "@/lib/openExternal";
import { attachSuggestions } from "@/lib/termSuggest";
import { popoutBufferKey } from "@/lib/popout";
import { attachOsc52, terminalOptions } from "@/lib/terminalRegistry";
import { LOCAL_SESSION, type OpenSession } from "@/lib/types";
import { useSettings, TERMINAL_THEMES } from "@/stores/settingsStore";
import { cn } from "@/lib/cn";

/** One terminal in the window. */
interface WindowTab {
  key: string;
  title: string;
  /** The connection it runs on, or `local` for this computer. */
  sessionId: string;
  /** A local shell profile id (an AI agent: `agent:<agent>:<session>`). */
  shell: string | null;
  /** A PTY handed over by the main window instead of opening a new one. */
  handoffId: string | null;
  /** Key for the inline-suggestion history. */
  histKey: string | null;
}

const isAgent = (shell: string | null) => !!shell && shell.startsWith("agent:");

/// Standalone terminal window — the whole UI of a `?view=terminal` webview
/// (see main.tsx). Its first tab either attaches to a PTY handed off by the
/// main window (`?terminal=<id>`, scrollback passed via localStorage) or
/// opens a fresh terminal on the given session. More tabs come from its own
/// "+" menu: a shell or an AI agent on any connected server. Closing a tab
/// closes its PTY; closing the last one closes the window.
export function TerminalWindow() {
  const [first] = useState<WindowTab>(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      key: crypto.randomUUID(),
      title: params.get("title") || "Terminal",
      sessionId: params.get("session") ?? "",
      shell: params.get("shell"),
      handoffId: params.get("terminal"),
      histKey: params.get("histkey"),
    };
  });
  const [tabs, setTabs] = useState<WindowTab[]>([first]);
  const [activeKey, setActiveKey] = useState(first.key);
  const [ended, setEnded] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

  const addTab = useCallback((tab: Omit<WindowTab, "key" | "handoffId">) => {
    const key = crypto.randomUUID();
    setTabs((all) => [...all, { ...tab, key, handoffId: null }]);
    setActiveKey(key);
  }, []);

  const closeTab = (key: string) => {
    if (tabs.length <= 1) {
      void getCurrentWindow().close();
      return;
    }
    const at = tabs.findIndex((t) => t.key === key);
    const rest = tabs.filter((t) => t.key !== key);
    setTabs(rest);
    if (key === activeKey) setActiveKey(rest[Math.min(at, rest.length - 1)].key);
  };

  /** What "+" offers: a shell or an agent on each connected server, then a
   *  shell on this computer. */
  const openNewTabMenu = async (anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    const [open, agents, bridge] = await Promise.all([
      ipc.listOpenSessions().catch(() => [] as OpenSession[]),
      localAgents(true).then((all) => all.filter((a) => a.installed)),
      ipc.bridgeStatus().catch(() => null),
    ]);
    // One entry per saved connection. Should it have more than one session
    // open, take the one agents are already allowed on.
    const allowed = new Set(bridge?.enabledSessions ?? []);
    const byProfile = new Map<string, OpenSession>();
    for (const s of open) {
      const kept = byProfile.get(s.profileId);
      if (!kept || (allowed.has(s.sessionId) && !allowed.has(kept.sessionId))) byProfile.set(s.profileId, s);
    }
    const sessions = [...byProfile.values()];
    const forServer = (s: OpenSession, named: boolean): MenuItem[] => {
      const on = named ? ` on ${s.name}` : "";
      const items: MenuItem[] = [];
      if (s.protocol === "sftp") {
        items.push({
          label: `Shell${on}`,
          icon: <TerminalSquare size={12} />,
          onClick: () => addTab({ title: s.name, sessionId: s.sessionId, shell: null, histKey: s.profileId }),
        });
      }
      for (const agent of agents) {
        items.push({
          label: `${agent.name}${on}`,
          icon: <Bot size={12} />,
          onClick: () =>
            void openAgentOnServer(agent.id, s.sessionId, {
              connection: { id: s.profileId, name: s.name, protocol: s.protocol },
              open: (title, shell) => addTab({ title, sessionId: LOCAL_SESSION, shell, histKey: null }),
            }),
        });
      }
      return items;
    };
    const items: MenuItem[] = [];
    if (sessions.length === 0) {
      items.push({ label: "No server connected", icon: <TerminalSquare size={12} />, disabled: true, onClick: () => {} });
    } else if (sessions.length === 1) {
      items.push(...forServer(sessions[0], true));
    } else {
      for (const s of sessions) {
        const sub = forServer(s, false);
        if (sub.length > 0) items.push({ label: s.name, icon: <TerminalSquare size={12} />, submenu: sub });
      }
    }
    if (items.length > 0) items[items.length - 1].separatorAfter = true;
    items.push({
      label: "Shell on this computer",
      icon: <Laptop size={12} />,
      onClick: () => addTab({ title: "This computer", sessionId: LOCAL_SESSION, shell: null, histKey: null }),
    });
    setMenu({ x: rect.left, y: rect.bottom + 2, items });
  };

  return (
    <div className="flex h-screen w-screen flex-col bg-bg">
      <PopoutTitleBar
        tabs={tabs}
        activeKey={activeKey}
        ended={ended}
        onSelect={setActiveKey}
        onClose={closeTab}
        onNew={(el) => void openNewTabMenu(el)}
      />
      <div className="relative flex-1 overflow-hidden">
        {tabs.map((tab) => (
          <TerminalPane
            key={tab.key}
            tab={tab}
            active={tab.key === activeKey}
            onEnded={() => setEnded((e) => ({ ...e, [tab.key]: true }))}
          />
        ))}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      <AgentLaunchConfirm />
    </div>
  );
}

/** One tab's terminal. Stays mounted (and sized) while another tab shows, so
 *  its program keeps running and its screen is intact on return. */
function TerminalPane({
  tab,
  active,
  onEnded,
}: {
  tab: WindowTab;
  active: boolean;
  onEnded: () => void;
}) {
  const { sessionId, shell, handoffId, histKey } = tab;
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const terminalIdRef = useRef<string | null>(null);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  const [status, setStatus] = useState<"opening" | "ready" | "exited">(
    handoffId ? "ready" : "opening"
  );
  const [error, setError] = useState<string | null>(null);

  const themeKey = useSettings((s) => s.terminalTheme);
  const theme = TERMINAL_THEMES[themeKey];

  useEffect(() => {
    if (!containerRef.current) return;

    const settings = useSettings.getState();
    const term = new XTerm({
      ...terminalOptions(settings),
      scrollback: settings.terminalScrollback,
      allowProposedApi: true,
    });
    const osc52 = attachOsc52(term);
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_e, uri) => openExternal(uri)));
    term.open(containerRef.current);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    let unlistenData: (() => void) | null = null;
    let unlistenExit: (() => void) | null = null;
    let disposed = false;

    const dataDisposable = term.onData((data) => {
      const id = terminalIdRef.current;
      if (id) ipc.terminalWrite(id, data).catch(() => {});
    });
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      const id = terminalIdRef.current;
      if (id) ipc.terminalResize(id, cols, rows).catch(() => {});
    });
    const selectionDisposable = term.onSelectionChange(() => {
      if (!useSettings.getState().terminalCopyOnSelect) return;
      const text = term.getSelection();
      if (text) navigator.clipboard.writeText(text).catch(() => {});
    });

    // Command suggestions are for a shell prompt, not an agent's own screen.
    const suggest = isAgent(shell)
      ? null
      : attachSuggestions(term, {
          historyKey: histKey || sessionId || "default",
          send: (data) => {
            const id = terminalIdRef.current;
            if (id) ipc.terminalWrite(id, data).catch(() => {});
          },
        });

    const onWindowResize = () => {
      try {
        fit.fit();
      } catch {}
    };
    window.addEventListener("resize", onWindowResize);

    // The webview can be torn down without React unmounting (OS window close),
    // so the PTY close also rides on beforeunload — fire-and-forget is fine.
    const onBeforeUnload = () => {
      const id = terminalIdRef.current;
      if (id) ipc.closeTerminal(id).catch(() => {});
      terminalIdRef.current = null;
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    (async () => {
      try {
        unlistenData = await onTerminalData((e) => {
          if (e.terminalId === terminalIdRef.current) term.write(e.data);
        });
        unlistenExit = await onTerminalExit((e) => {
          if (e.terminalId === terminalIdRef.current) {
            setStatus("exited");
            onEndedRef.current();
            term.writeln(
              `\r\n\x1b[33m[session ended${
                e.code !== null ? ` (exit ${e.code})` : ""
              }]\x1b[0m`
            );
          }
        });
        if (handoffId) {
          // Adopt the PTY the main window handed us. Replay its scrollback
          // first so the terminal doesn't come up blank, then nudge the PTY
          // with our size so full-screen apps repaint.
          const key = popoutBufferKey(handoffId);
          const buffer = localStorage.getItem(key);
          localStorage.removeItem(key);
          if (buffer) term.write(buffer);
          terminalIdRef.current = handoffId;
          ipc.terminalResize(handoffId, term.cols, term.rows).catch(() => {});
          setStatus("ready");
        } else {
          if (!sessionId) throw new Error("No session for this terminal");
          const id = await ipc.openTerminal(
            sessionId,
            term.cols,
            term.rows,
            shell ? { shell } : undefined
          );
          terminalIdRef.current = id;
          if (disposed) {
            ipc.closeTerminal(id).catch(() => {});
            return;
          }
          setStatus("ready");
        }
        term.focus();
      } catch (e) {
        setError(String(e));
        setStatus("exited");
        onEndedRef.current();
      }
    })();

    return () => {
      disposed = true;
      window.removeEventListener("resize", onWindowResize);
      window.removeEventListener("beforeunload", onBeforeUnload);
      suggest?.dispose();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      osc52.dispose();
      selectionDisposable.dispose();
      if (unlistenData) unlistenData();
      if (unlistenExit) unlistenExit();
      const id = terminalIdRef.current;
      if (id) ipc.closeTerminal(id).catch(() => {});
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      terminalIdRef.current = null;
    };
    // Mount once — a tab's target never changes during its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Coming back to a tab: the window may have been resized meanwhile.
  useEffect(() => {
    if (!active) return;
    try {
      fitRef.current?.fit();
    } catch {}
    termRef.current?.focus();
  }, [active]);

  return (
    <div
      data-terminal-pane={tab.key}
      className="absolute inset-0"
      style={{ visibility: active ? "visible" : "hidden" }}
    >
      <div
        ref={containerRef}
        onMouseDown={() => termRef.current?.focus()}
        className="h-full w-full"
        style={{ background: theme.background }}
      />
      {status === "opening" && (
        <div className="pointer-events-none absolute right-2 top-2 rounded bg-bg-panel/70 px-1.5 py-0.5 text-[10px] text-text-dim">
          opening…
        </div>
      )}
      {error && (
        <div className="absolute inset-x-0 bottom-0 border-t border-border bg-danger-soft px-3 py-1 text-xs text-danger">
          {error}
        </div>
      )}
    </div>
  );
}

function PopoutTitleBar({
  tabs,
  activeKey,
  ended,
  onSelect,
  onClose,
  onNew,
}: {
  tabs: WindowTab[];
  activeKey: string;
  ended: Record<string, boolean>;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onNew: (anchor: HTMLElement) => void;
}) {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    win.isMaximized().then(setMaximized).catch(() => {});
    const unlisten = win.onResized(() => {
      win.isMaximized().then(setMaximized).catch(() => {});
    });
    return () => {
      unlisten.then((u) => u()).catch(() => {});
    };
  }, []);

  const win = getCurrentWindow();
  return (
    <div
      data-tauri-drag-region
      className="flex h-8 shrink-0 select-none items-center gap-1 border-b border-border bg-bg-panel pl-1.5"
    >
      <div role="tablist" aria-label="Terminals" className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {tabs.map((tab) => {
          const active = tab.key === activeKey;
          return (
            <div
              key={tab.key}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              data-window-tab={tab.key}
              onClick={() => onSelect(tab.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onSelect(tab.key);
              }}
              onAuxClick={(e) => {
                if (e.button === 1) onClose(tab.key);
              }}
              title={tab.title}
              className={cn(
                "group flex h-6 min-w-0 max-w-[15rem] shrink-0 cursor-default items-center gap-1.5 rounded-md border px-2 text-[12px]",
                active
                  ? "border-accent/60 bg-bg text-text"
                  : "border-transparent text-text-muted hover:bg-bg-hover hover:text-text"
              )}
            >
              {isAgent(tab.shell) ? (
                <Bot size={12} className={cn("shrink-0", active && "text-accent")} />
              ) : (
                <TerminalSquare size={12} className={cn("shrink-0", active && "text-accent")} />
              )}
              <span className="min-w-0 truncate font-medium tracking-tight">{tab.title}</span>
              {ended[tab.key] && (
                <span className="shrink-0 rounded-full bg-bg-hover px-1.5 text-[10px] text-text-dim">ended</span>
              )}
              <button
                type="button"
                aria-label={`Close ${tab.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.key);
                }}
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded text-text-dim hover:bg-bg-hover hover:text-text",
                  !active && "opacity-0 group-hover:opacity-100"
                )}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        data-window-new-tab
        title="New tab"
        aria-label="New tab"
        onClick={(e) => onNew(e.currentTarget)}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text"
      >
        <Plus size={13} />
      </button>
      <div className="h-full min-w-4 flex-1" data-tauri-drag-region />
      <div className="flex h-8 items-stretch">
        <PopoutWindowButton onClick={() => void win.minimize()} title="Minimize">
          <Minus size={12} />
        </PopoutWindowButton>
        <PopoutWindowButton
          onClick={() => void win.toggleMaximize()}
          title={maximized ? "Restore" : "Maximize"}
        >
          {maximized ? <CopySquares size={11} /> : <Square size={11} />}
        </PopoutWindowButton>
        <PopoutWindowButton onClick={() => void win.close()} title="Close" danger>
          <X size={13} />
        </PopoutWindowButton>
      </div>
    </div>
  );
}

function PopoutWindowButton({
  onClick,
  title,
  danger,
  children,
}: {
  onClick: () => void;
  title: string;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cn(
        "flex h-8 w-11 items-center justify-center text-text-muted transition-colors",
        danger
          ? "hover:bg-danger hover:text-white"
          : "hover:bg-bg-hover hover:text-text"
      )}
    >
      {children}
    </button>
  );
}
