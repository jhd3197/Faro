import { useCallback, useEffect, useRef } from "react";
import { TerminalSquare } from "lucide-react";
import { cn } from "@/lib/cn";
import { ipc } from "@/lib/ipc";
import { directoryCommand, safeDirectory } from "@/lib/terminalDirectory";
import { getPane, usePaneDirectories } from "@/lib/terminalRegistry";
import { restoreWorkspace } from "@/lib/terminalWorkspace";
import { useConnections } from "@/stores/connectionsStore";
import { useLayout } from "@/stores/layoutStore";
import { useSites } from "@/stores/sitesStore";
import { useTerminals } from "@/stores/terminalsStore";
import { toast } from "@/stores/toastStore";

function activePane(s: ReturnType<typeof useTerminals.getState>, sessionId: string | null) {
  return s.tabs.find(t => t.id === s.activeId && t.sessionId === sessionId)?.activePaneId;
}

function hint(message: string) {
  toast.info("Follow terminal", message, undefined, { id: "terminal-follow", log: false });
}

/** Only explicit remote browser navigation sends a cd. A shell report uses
 * the underlying navigator directly, so history works without a feedback loop. */
export function useTerminalFollow(
  sessionId: string | null,
  path: string,
  navigate: (path: string) => void
) {
  const paneId = useTerminals(s => activePane(s, sessionId));
  const enabled = useTerminals(s => !!sessionId && s.following.includes(sessionId));
  const open = useLayout(s => s.terminalOpen);
  const linked = enabled && open ? paneId : undefined;
  const directory = usePaneDirectories(s => linked ? s[linked] : undefined);
  const browser = useRef({ path, navigate });
  browser.current = { path, navigate };
  const request = useRef(0);
  const echo = useRef<{ pane: string; path: string } | null>(null);

  useEffect(() => () => {
    ++request.current;
    echo.current = null;
  }, [sessionId, paneId, enabled, open]);

  useEffect(() => {
    if (!linked || !sessionId) return;
    if (!directory) {
      const timer = setTimeout(() => hint(
        "Waiting for the shell to report its folder. Faro recognizes OSC 7 and user@host:/path prompts."
      ), 4000);
      return () => clearTimeout(timer);
    }
    let cancelled = false;
    const version = ++request.current;
    const selection = useSites.getState().selectionVersion;
    const apply = (next: string) => {
      if (cancelled || request.current !== version || !safeDirectory(next) ||
          selection !== useSites.getState().selectionVersion ||
          useConnections.getState().activeSessionId !== sessionId ||
          activePane(useTerminals.getState(), sessionId) !== linked) return;
      const sent = echo.current;
      echo.current = null;
      if (sent?.pane === linked && sent.path === next) return;
      if (browser.current.path !== next) browser.current.navigate(next);
    };
    if (directory.startsWith("~")) {
      // The SFTP login folder can be anywhere, even for the root account.
      ipc.resolvePath(sessionId, ".").then(
        home => apply((home.replace(/\/$/, "") + directory.slice(1)) || "/"),
        () => { if (!cancelled) hint("Couldn't locate the server's home folder."); }
      );
    } else apply(directory);
    return () => { cancelled = true; };
  }, [linked, sessionId, directory]);

  const changeDirectory = useCallback(async (folder: string, once = true) => {
    if (!sessionId || !paneId) return;
    const entry = getPane(paneId);
    const selection = useSites.getState().selectionVersion;
    const version = ++request.current;
    // Relative SFTP paths are based on the login folder, not the shell's cwd.
    let absolute = folder;
    if (!folder.startsWith("/")) {
      try {
        absolute = await ipc.resolvePath(sessionId, folder);
      } catch {
        if (version === request.current) hint("Couldn't resolve the folder on this server.");
        return;
      }
    }
    const state = useTerminals.getState();
    if (request.current !== version || useSites.getState().selectionVersion !== selection ||
        useConnections.getState().activeSessionId !== sessionId ||
        activePane(state, sessionId) !== paneId ||
        (!once && (!state.following.includes(sessionId) || !useLayout.getState().terminalOpen))) return;
    if (once) useLayout.getState().setTerminalOpen(true);
    const command = directoryCommand(absolute);
    if (!command) {
      hint("The terminal needs an absolute path without control characters.");
      return;
    }
    if (!entry?.canChangeDirectory()) {
      hint("Terminal unchanged. Switch to an empty shell prompt and try again.");
      return;
    }
    if (!once) echo.current = { pane: paneId, path: absolute };
    entry.send(command);
    if (once) entry.term.focus();
  }, [sessionId, paneId]);

  const onNavigate = useCallback((next: string) => {
    navigate(next);
    if (linked && next !== path) void changeDirectory(next, false);
  }, [navigate, linked, path, changeDirectory]);

  const toggle = async () => {
    if (!sessionId) return;
    useTerminals.getState().toggleFollow(sessionId);
    echo.current = null;
    if (enabled) return;
    useLayout.getState().setTerminalOpen(true);
    if (paneId) return;
    await restoreWorkspace(sessionId);
    const state = useTerminals.getState();
    if (useConnections.getState().activeSessionId !== sessionId ||
        !state.following.includes(sessionId) || !useLayout.getState().terminalOpen) return;
    const tab = state.tabs.find(t => t.sessionId === sessionId);
    if (tab) state.setActive(tab.id);
    else state.openTab(sessionId);
  };

  const toolbar = sessionId && (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={enabled}
      aria-label="Follow terminal"
      title={enabled && !linked
        ? "Follow terminal paused — show an SSH shell on this server to resume"
        : enabled
          ? "Follow terminal is on — click to browse independently"
          : "Follow terminal — keep this folder and the active SSH shell in sync both ways"}
      className={cn("rounded p-1", enabled
        ? "bg-accent-soft text-accent" : "text-text-muted hover:bg-bg-hover hover:text-text")}
    >
      <TerminalSquare size={13} />
    </button>
  );
  return { toolbar, onNavigate, changeDirectory: paneId ? changeDirectory : undefined };
}
