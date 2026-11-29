import { ConfirmModal } from "./ConfirmModal";
import { cancelAgentLaunch, confirmAgentLaunch, useAgentLaunch } from "@/lib/localAgents";

/** Asks before an agent is opened on a connection that agents can't reach
 *  yet. Mounted once in the app shell. */
export function AgentLaunchConfirm() {
  const pending = useAgentLaunch((s) => s.pending);
  if (!pending) return null;
  const { agent, connection, startsBridge } = pending;
  return (
    <ConfirmModal
      title={`Open ${agent.name} on ${connection}?`}
      message={
        `${agent.name} runs on this computer and works on ${connection} through Faro. ` +
        `Nothing is installed on the server and the agent never sees its credentials.\n\n` +
        (startsBridge ? "This starts the Agent Bridge and " : "This ") +
        `allows agent access to ${connection}. Faro still asks you before the agent ` +
        `runs a command or changes a file, unless your Agent Bridge settings say otherwise.`
      }
      confirmLabel="Open agent"
      onClose={cancelAgentLaunch}
      onConfirm={() => void confirmAgentLaunch()}
    />
  );
}
