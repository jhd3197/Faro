// AI agents installed on this computer (Claude Code, Codex, Gemini CLI, Kimi Code) and
// the one place that opens one against a connection. The agent runs in a
// local terminal (a tab, or its own window) and reaches the server through
// the Agent Bridge, so nothing is installed on the server.

import { useEffect, useState } from "react";
import { create } from "zustand";
import { accessCaps, defaultAccess } from "./agentAccess";
import { ipc } from "./ipc";
import { openTerminalWindow } from "./popout";
import {
  LOCAL_SESSION,
  type ConnectionProfile,
  type LocalAgent,
  type ProfileAccess,
  type SessionId,
} from "./types";
import { useBridge } from "@/stores/bridgeStore";
import { useConnections } from "@/stores/connectionsStore";
import { useLayout } from "@/stores/layoutStore";
import { useSettings } from "@/stores/settingsStore";
import { useTerminals } from "@/stores/terminalsStore";
import { toastError } from "./errors";
import { toast } from "@/stores/toastStore";

/** A terminal whose shell id starts with this runs an agent:
 *  `agent:<agent id>:<session id>`. */
export const AGENT_SHELL_PREFIX = "agent:";

export function isAgentShell(shell: string | undefined | null): boolean {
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

/** The agents Faro knows, for menus that are built while rendering. Empty
 *  until the first lookup answers. */
export function useLocalAgents(): LocalAgent[] {
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  useEffect(() => {
    let live = true;
    void localAgents().then((list) => {
      if (live) setAgents(list);
    });
    return () => {
      live = false;
    };
  }, []);
  return agents;
}

const helps = new Map<string, Promise<string | null>>();

/** An installed agent's `--help` text, read once per launch. Null when it
 *  couldn't be read. */
export function localAgentHelp(agentId: string): Promise<string | null> {
  let p = helps.get(agentId);
  if (!p) {
    p = ipc.localAgentHelp(agentId).catch(() => null);
    helps.set(agentId, p);
  }
  return p;
}

// ---- What the agent may do ----------------------------------------------

/** The choices the launch question offers. `keep` leaves the connection's
 *  levels as they are (only offered when it already has its own). */
export type AgentAccessChoice = "read" | "ask" | "auto" | "keep";

export const AGENT_ACCESS_CHOICES: {
  value: Exclude<AgentAccessChoice, "keep">;
  label: string;
  help: string;
  risky: boolean;
}[] = [
  {
    value: "read",
    label: "Look only",
    help: "Browse and read files. No changes, no commands.",
    risky: false,
  },
  {
    value: "ask",
    label: "Ask me first",
    help: "Reads freely. Faro asks you before each change or command.",
    risky: false,
  },
  {
    value: "auto",
    label: "Work without asking",
    help: "Changes files and runs commands with no questions.",
    risky: true,
  },
];

/** The access levels a choice stands for on this kind of connection. */
export function accessForChoice(
  choice: Exclude<AgentAccessChoice, "keep">,
  profile: Pick<ConnectionProfile, "protocol">,
  current: ProfileAccess
): ProfileAccess {
  const caps = accessCaps(profile.protocol);
  if (choice === "read") return { read: "auto", write: "off", exec: "off", sudo: "off" };
  const level = choice === "auto" ? "auto" : "ask";
  return {
    read: "auto",
    write: level,
    exec: caps.exec ? level : "off",
    // Sudo keeps whatever the connection already had: this question never
    // turns it on.
    sudo: caps.sudo ? current.sudo : "off",
  };
}

// ---- Opening --------------------------------------------------------------

/** What the launch needs to know about the connection. */
export type AgentConnection = Pick<ConnectionProfile, "id" | "name" | "protocol">;

/** Where the agent's terminal goes when the caller places it itself (a
 *  terminal window adding a tab), instead of the app's tab-or-window rule. */
export type AgentOpener = (title: string, shell: string) => void;

export interface PendingAgentLaunch {
  agent: LocalAgent;
  sessionId: SessionId;
  profile: AgentConnection | null;
  /** Set when the caller places the terminal itself. */
  open?: AgentOpener;
  /** The connection's name, for the question. */
  connection: string;
  /** The bridge is off and would be started. */
  startsBridge: boolean;
  /** The connection already has its own access levels (so "keep" is offered). */
  current: ProfileAccess | null;
}

/** The launch waiting on the person's answer (see `AgentLaunchConfirm`). */
export const useAgentLaunch = create<{ pending: PendingAgentLaunch | null }>(() => ({
  pending: null,
}));

function profileOf(sessionId: SessionId): ConnectionProfile | null {
  const c = useConnections.getState();
  const profileId = c.sessions.find((s) => s.sessionId === sessionId)?.profileId;
  return c.profiles.find((p) => p.id === profileId) ?? null;
}

async function openAgentTerminal(
  agent: LocalAgent,
  sessionId: SessionId,
  connection: string,
  open?: AgentOpener
) {
  const title = `${agent.name} · ${connection}`;
  const shell = `${AGENT_SHELL_PREFIX}${agent.id}:${sessionId}`;
  if (open) {
    open(title, shell);
    return;
  }
  if (useSettings.getState().agentOwnWindow) {
    try {
      await openTerminalWindow({ sessionId: LOCAL_SESSION, title, shell });
      return;
    } catch (e) {
      toastError(e, "Couldn't open a window; using a terminal tab instead");
    }
  }
  useLayout.getState().setTerminalOpen(true);
  useTerminals.getState().openTab(LOCAL_SESSION, undefined, { title, shell });
}

/** Open `agentId` for a connection. Asks first when that would start the
 *  Agent Bridge or turn on agent access for the connection. */
export async function openAgentOnServer(
  agentId: string,
  sessionId: SessionId,
  target?: { connection: AgentConnection | null; open: AgentOpener }
): Promise<void> {
  const agent = (await localAgents()).find((a) => a.id === agentId);
  if (!agent?.installed) {
    toast.error("That agent isn't installed on this computer");
    return;
  }
  const profile = target ? target.connection : profileOf(sessionId);
  await useBridge.getState().refresh();
  const status = useBridge.getState().status;
  if (status.running && status.enabledSessions.includes(sessionId)) {
    await openAgentTerminal(agent, sessionId, profile?.name ?? "this connection", target?.open);
    return;
  }
  useAgentLaunch.setState({
    pending: {
      agent,
      sessionId,
      profile,
      open: target?.open,
      connection: profile?.name ?? "this connection",
      startsBridge: !status.running,
      current: (profile && status.profileAccess[profile.id]) || null,
    },
  });
}

/** Open `agentId` for a saved connection, connecting it first if needed. */
export async function openAgentOnProfile(agentId: string, profileId: string): Promise<void> {
  const connections = useConnections.getState();
  try {
    await connections.connect(profileId);
  } catch {
    return; // The failed connect is shown on the connection itself.
  }
  const sessionId = useConnections
    .getState()
    .sessions.find((s) => s.profileId === profileId)?.sessionId;
  if (!sessionId) return;
  await openAgentOnServer(agentId, sessionId);
}

export function cancelAgentLaunch() {
  useAgentLaunch.setState({ pending: null });
}

/** The person answered: start the bridge if needed, allow the connection at
 *  the level they picked, then open the agent. */
export async function confirmAgentLaunch(choice: AgentAccessChoice = "keep"): Promise<void> {
  const pending = useAgentLaunch.getState().pending;
  if (!pending) return;
  useAgentLaunch.setState({ pending: null });
  const bridge = useBridge.getState();
  if (!bridge.status.running) await bridge.start();
  if (!useBridge.getState().status.enabledSessions.includes(pending.sessionId)) {
    await bridge.setSessionAccess(pending.sessionId, true);
  }
  if (choice !== "keep" && pending.profile) {
    const status = useBridge.getState().status;
    const current = status.profileAccess[pending.profile.id] ?? defaultAccess(status.policy);
    await bridge.setProfileAccess(pending.profile.id, accessForChoice(choice, pending.profile, current));
  }
  const status = useBridge.getState().status;
  if (!status.running || !status.enabledSessions.includes(pending.sessionId)) return;
  await openAgentTerminal(pending.agent, pending.sessionId, pending.connection, pending.open);
}
