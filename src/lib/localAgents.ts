// AI agents installed on this computer (Claude Code, Codex, Gemini CLI) and
// the one place that opens one against a connection. The agent runs in a
// local terminal tab and reaches the server through the Agent Bridge, so
// nothing is installed on the server.

import { create } from "zustand";
import { ipc } from "./ipc";
import { LOCAL_SESSION, type LocalAgent, type SessionId } from "./types";
import { useBridge } from "@/stores/bridgeStore";
import { useConnections } from "@/stores/connectionsStore";
import { useLayout } from "@/stores/layoutStore";
import { useTerminals } from "@/stores/terminalsStore";
import { toast } from "@/stores/toastStore";

/** A terminal tab whose shell id starts with this runs an agent:
 *  `agent:<agent id>:<session id>`. */
export const AGENT_SHELL_PREFIX = "agent:";

export function isAgentShell(shell: string | undefined): boolean {
  return !!shell && shell.startsWith(AGENT_SHELL_PREFIX);
}

let cached: Promise<LocalAgent[]> | null = null;

/** Agents Faro knows, installed or not. Looked up once per launch; `refresh`
 *  asks again (one installed since). */
export function localAgents(refresh = false): Promise<LocalAgent[]> {
  if (!cached || refresh) {
    cached = ipc.listLocalAgents().catch(() => {
      cached = null;
      return [] as LocalAgent[];
    });
  }
  return cached;
}

export interface PendingAgentLaunch {
  agent: LocalAgent;
  sessionId: SessionId;
  /** The connection's name, for the question. */
  connection: string;
  /** The bridge is off and would be started. */
  startsBridge: boolean;
}

/** The launch waiting on the person's yes (see `AgentLaunchConfirm`). */
export const useAgentLaunch = create<{ pending: PendingAgentLaunch | null }>(() => ({
  pending: null,
}));

function connectionName(sessionId: SessionId): string {
  const c = useConnections.getState();
  const profileId = c.sessions.find((s) => s.sessionId === sessionId)?.profileId;
  return c.profiles.find((p) => p.id === profileId)?.name ?? "this connection";
}

function openAgentTab(agent: LocalAgent, sessionId: SessionId) {
  useLayout.getState().setTerminalOpen(true);
  useTerminals.getState().openTab(LOCAL_SESSION, undefined, {
    title: `${agent.name} · ${connectionName(sessionId)}`,
    shell: `${AGENT_SHELL_PREFIX}${agent.id}:${sessionId}`,
  });
}

/** Open `agentId` for a connection. Asks first when that would start the
 *  Agent Bridge or turn on agent access for the connection. */
export async function openAgentOnServer(agentId: string, sessionId: SessionId): Promise<void> {
  const agent = (await localAgents()).find((a) => a.id === agentId);
  if (!agent?.installed) {
    toast.error("That agent isn't installed on this computer");
    return;
  }
  await useBridge.getState().refresh();
  const status = useBridge.getState().status;
  if (status.running && status.enabledSessions.includes(sessionId)) {
    openAgentTab(agent, sessionId);
    return;
  }
  useAgentLaunch.setState({
    pending: {
      agent,
      sessionId,
      connection: connectionName(sessionId),
      startsBridge: !status.running,
    },
  });
}

export function cancelAgentLaunch() {
  useAgentLaunch.setState({ pending: null });
}

/** The person said yes: start the bridge if needed, allow the connection,
 *  then open the tab. */
export async function confirmAgentLaunch(): Promise<void> {
  const pending = useAgentLaunch.getState().pending;
  if (!pending) return;
  useAgentLaunch.setState({ pending: null });
  const bridge = useBridge.getState();
  if (!bridge.status.running) await bridge.start();
  if (!useBridge.getState().status.enabledSessions.includes(pending.sessionId)) {
    await bridge.setSessionAccess(pending.sessionId, true);
  }
  const status = useBridge.getState().status;
  if (!status.running || !status.enabledSessions.includes(pending.sessionId)) return;
  openAgentTab(pending.agent, pending.sessionId);
}
