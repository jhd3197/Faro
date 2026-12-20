import { create } from "zustand";
import {
  ipc,
  onBridgeApproval,
  onBridgeActivity,
  onAgentExecStart,
  onAgentOutput,
} from "@/lib/ipc";
import { toast } from "./toastStore";
import { useConnections } from "./connectionsStore";
import type {
  BridgeStatus,
  BridgeActivity,
  BridgeApproval,
  ApprovalDecision,
  ApprovalPolicy,
  ProfileAccess,
  AgentConsoleEntry,
  SavedCommand,
} from "@/lib/types";

const MAX_CONSOLE = 200;
// Cap a single entry's streamed output so a runaway command can't bloat memory.
const MAX_ENTRY_OUTPUT = 256 * 1024;

const EMPTY: BridgeStatus = {
  running: false,
  enabled: false,
  url: null,
  port: null,
  configuredPort: 8724,
  portConflict: null,
  token: null,
  enabledSessions: [],
  policy: { allowAll: false, autoRead: false, autoSafeExec: false, allowSudo: false },
  enabledProfiles: [],
  profileAccess: {},
  directCli: false,
};

/** The configured port was taken or blocked, so this run listens elsewhere.
 *  The title is fixed text and the body matches a pattern in `i18n.ts`, so
 *  both translate. */
function warnPortFallback(status: BridgeStatus) {
  toast.warning(
    "Agent Bridge port unavailable",
    `Port ${status.portConflict} is taken or blocked, so the bridge is listening on ${status.port} for now.`
  );
}

interface BridgeStoreState {
  status: BridgeStatus;
  activity: BridgeActivity[];
  approvals: BridgeApproval[];
  console: AgentConsoleEntry[];
  savedCommands: SavedCommand[];
  loaded: boolean;

  init: () => Promise<() => void>;
  refresh: () => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  setEnabled: (enabled: boolean) => Promise<void>;
  setPort: (port: number) => Promise<void>;
  /** Mint a new token (saved agent configs must be registered again). */
  regenerateToken: () => Promise<void>;
  setSessionAccess: (sessionId: string, enabled: boolean) => Promise<void>;
  setPolicy: (policy: ApprovalPolicy) => Promise<void>;
  /** "Allow direct CLI access" (issue #81). */
  setDirectCli: (enabled: boolean) => Promise<void>;
  /** Set one server's levels (works offline; all-off revokes the grant). */
  setProfileAccess: (profileId: string, access: ProfileAccess) => Promise<void>;
  /** The same without the optimistic flip: resolves with what the bridge now
   *  has and rejects when it refused, for changes that report a result. */
  applyProfileAccess: (profileId: string, access: ProfileAccess) => Promise<BridgeStatus>;
  respond: (requestId: string, decision: ApprovalDecision) => Promise<void>;
  clearConsole: () => void;
  // History (in-memory activity log, last 200).
  refreshActivity: () => Promise<void>;
  clearActivity: () => Promise<void>;
  // Saved commands (pre-approved; managed only in the UI).
  loadCommands: () => Promise<void>;
  saveCommand: (command: SavedCommand) => Promise<void>;
  deleteCommand: (id: string) => Promise<void>;
}

export const useBridge = create<BridgeStoreState>((set, get) => ({
  status: EMPTY,
  activity: [],
  approvals: [],
  console: [],
  savedCommands: [],
  loaded: false,

  init: async () => {
    if (!get().loaded) {
      set({ loaded: true });
      try {
        const [status, activity, savedCommands] = await Promise.all([
          ipc.bridgeStatus(),
          ipc.bridgeActivity(),
          ipc.bridgeListCommands(),
        ]);
        set({ status, activity: activity.slice().reverse(), savedCommands });
      } catch {
        // backend not ready yet — listeners below still attach
      }
    }
    const unApproval = await onBridgeApproval((a) => {
      set((s) => ({ approvals: [...s.approvals, a] }));
    });
    const unActivity = await onBridgeActivity((e) => {
      set((s) => {
        // Finalize a streamed exec entry (same id), or add a fresh done entry
        // for ops that don't stream (read/list/download/upload/search/denied).
        const idx = s.console.findIndex((c) => c.id === e.id);
        let console_: AgentConsoleEntry[];
        if (idx >= 0) {
          console_ = s.console.slice();
          console_[idx] = {
            ...console_[idx],
            status: "done" as const,
            ok: e.ok,
            kind: e.kind,
            command: console_[idx].command || e.detail,
          };
        } else {
          console_ = [
            ...s.console,
            {
              id: e.id,
              sessionId: e.sessionId,
              // Direct faro-cli calls have no session: name their server.
              sessionName: e.profileId
                ? `${useConnections.getState().profiles.find((p) => p.id === e.profileId)?.name ?? "server"} (cli)`
                : undefined,
              kind: e.kind,
              command: e.detail,
              output: "",
              status: "done" as const,
              ok: e.ok,
              at: e.at,
            },
          ].slice(-MAX_CONSOLE);
        }
        return { activity: [e, ...s.activity].slice(0, 200), console: console_ };
      });
    });
    const unExecStart = await onAgentExecStart((e) => {
      set((s) => ({
        console: [
          ...s.console,
          {
            id: e.opId,
            sessionId: e.sessionId,
            sessionName: e.sessionName,
            kind: "exec",
            command: e.command,
            output: "",
            status: "running" as const,
            at: Date.now(),
          },
        ].slice(-MAX_CONSOLE),
      }));
    });
    const unOutput = await onAgentOutput((e) => {
      set((s) => ({
        console: s.console.map((c) =>
          c.id === e.opId
            ? { ...c, output: (c.output + e.chunk).slice(-MAX_ENTRY_OUTPUT) }
            : c
        ),
      }));
    });
    return () => {
      unApproval();
      unActivity();
      unExecStart();
      unOutput();
    };
  },

  refresh: async () => {
    try {
      set({ status: await ipc.bridgeStatus() });
    } catch {
      // ignore
    }
  },

  start: async () => {
    try {
      const status = await ipc.bridgeStart();
      set({ status });
      if (status.portConflict !== null) {
        warnPortFallback(status);
      } else {
        toast.success("Agent Bridge started", status.url ?? undefined);
      }
    } catch (e) {
      toast.error("Couldn't start Agent Bridge", String(e));
    }
  },

  setPort: async (port) => {
    try {
      const status = await ipc.bridgeSetPort(port);
      set({ status });
      if (status.portConflict !== null) {
        warnPortFallback(status);
      } else {
        toast.success(
          status.running ? "Agent Bridge moved to the new port" : "Port saved",
          status.running ? status.url ?? undefined : undefined
        );
      }
    } catch (e) {
      toast.error("Couldn't change the Agent Bridge port", String(e));
      void get().refresh();
    }
  },

  regenerateToken: async () => {
    try {
      const status = await ipc.bridgeRegenerateToken();
      set({ status });
      toast.success(
        "New token generated",
        "Saved agent configs need the new token: register the MCP again."
      );
    } catch (e) {
      toast.error("Couldn't generate a new token", String(e));
    }
  },

  stop: async () => {
    try {
      const status = await ipc.bridgeStop();
      set({ status });
      toast.info("Agent Bridge stopped");
    } catch (e) {
      toast.error("Couldn't stop Agent Bridge", String(e));
    }
  },

  setEnabled: async (enabled) => {
    // Optimistic: reflect the master switch immediately.
    set((s) => ({ status: { ...s.status, enabled } }));
    try {
      const status = await ipc.bridgeSetEnabled(enabled);
      set({ status });
      if (enabled && status.portConflict !== null) {
        warnPortFallback(status);
      } else {
        toast.info(enabled ? "Agent Bridge enabled" : "Agent Bridge disabled");
      }
    } catch (e) {
      toast.error("Couldn't update Agent Bridge", String(e));
      // The bridge may have failed to bind a port; reconcile with the backend.
      void get().refresh();
    }
  },

  setSessionAccess: async (sessionId, enabled) => {
    try {
      const status = await ipc.bridgeSetSessionAccess(sessionId, enabled);
      set({ status });
    } catch (e) {
      toast.error("Couldn't update agent access", String(e));
    }
  },

  setPolicy: async (policy) => {
    // Optimistic: reflect the toggle immediately, reconcile with the backend.
    set((s) => ({ status: { ...s.status, policy } }));
    try {
      const status = await ipc.bridgeSetPolicy(policy);
      set({ status });
    } catch (e) {
      toast.error("Couldn't update auto-approve policy", String(e));
      void get().refresh();
    }
  },

  setDirectCli: async (directCli) => {
    set((s) => ({ status: { ...s.status, directCli } }));
    try {
      set({ status: await ipc.bridgeSetDirectCli(directCli) });
    } catch (e) {
      toast.error("Couldn't update direct CLI access", String(e));
      void get().refresh();
    }
  },

  setProfileAccess: async (profileId, access) => {
    // Optimistic, like setPolicy: the matrix cell flips immediately.
    set((s) => {
      const granted = [access.read, access.write, access.exec].some(
        (l) => l !== "off"
      );
      const profileAccess = { ...s.status.profileAccess };
      if (granted) profileAccess[profileId] = access;
      else delete profileAccess[profileId];
      const enabledProfiles = granted
        ? Array.from(new Set([...s.status.enabledProfiles, profileId]))
        : s.status.enabledProfiles.filter((id) => id !== profileId);
      return { status: { ...s.status, profileAccess, enabledProfiles } };
    });
    try {
      set({ status: await ipc.bridgeSetProfileAccess(profileId, access) });
    } catch (e) {
      toast.error("Couldn't update agent access", String(e));
      void get().refresh();
    }
  },

  applyProfileAccess: async (profileId, access) => {
    const status = await ipc.bridgeSetProfileAccess(profileId, access);
    set({ status });
    return status;
  },

  respond: async (requestId, decision) => {
    // Drop it from the local queue immediately for snappy UI.
    set((s) => ({
      approvals: s.approvals.filter((a) => a.requestId !== requestId),
    }));
    try {
      await ipc.respondToBridgeApproval(requestId, decision);
    } catch {
      // the request may have already timed out on the backend
    }
  },

  clearConsole: () => set({ console: [] }),

  refreshActivity: async () => {
    try {
      set({ activity: (await ipc.bridgeActivity()).slice().reverse() });
    } catch {
      // ignore
    }
  },

  clearActivity: async () => {
    set({ activity: [] });
    try {
      await ipc.bridgeClearActivity();
    } catch {
      // best effort — the view is already cleared
    }
  },

  loadCommands: async () => {
    try {
      set({ savedCommands: await ipc.bridgeListCommands() });
    } catch {
      // ignore
    }
  },

  saveCommand: async (command) => {
    try {
      set({ savedCommands: await ipc.bridgeSaveCommand(command) });
    } catch (e) {
      toast.error("Couldn't save command", String(e));
    }
  },

  deleteCommand: async (id) => {
    try {
      set({ savedCommands: await ipc.bridgeDeleteCommand(id) });
    } catch (e) {
      toast.error("Couldn't delete command", String(e));
    }
  },
}));
