import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { Dialog } from "@/components/ui/Dialog";
import { accessSummary } from "@/lib/agentAccess";
import { cn } from "@/lib/cn";
import {
  AGENT_ACCESS_CHOICES,
  cancelAgentLaunch,
  confirmAgentLaunch,
  useAgentLaunch,
  type AgentAccessChoice,
} from "@/lib/localAgents";
import { useSettings } from "@/stores/settingsStore";

/** Asks before an agent is opened on a connection that agents can't reach
 *  yet: what it may do there, and where it opens. Mounted once in the app
 *  shell. */
export function AgentLaunchConfirm() {
  const pending = useAgentLaunch((s) => s.pending);
  const ownWindow = useSettings((s) => s.agentOwnWindow);
  const setOwnWindow = useSettings((s) => s.setAgentOwnWindow);
  const [choice, setChoice] = useState<AgentAccessChoice>("ask");

  // Each question starts from the connection's own levels when it has some,
  // else from "ask me first".
  const hasCurrent = !!pending?.current;
  useEffect(() => {
    if (pending) setChoice(hasCurrent ? "keep" : "ask");
  }, [pending, hasCurrent]);

  if (!pending) return null;
  const { agent, connection, startsBridge, current } = pending;
  const placed = !!pending.open;

  const options: { value: AgentAccessChoice; label: string; help: string; risky: boolean }[] = [
    ...(current
      ? [
          {
            value: "keep" as const,
            label: "Keep this connection's settings",
            help: accessSummary(current),
            risky: false,
          },
        ]
      : []),
    ...AGENT_ACCESS_CHOICES,
  ];

  return (
    <Dialog
      title={`Open ${agent.name} on ${connection}?`}
      icon={<Bot size={14} />}
      size="sm"
      confirmLabel="Open agent"
      onConfirm={() => void confirmAgentLaunch(choice)}
      onClose={cancelAgentLaunch}
      data-testid="confirm-dialog"
    >
      <p className="text-text-muted">
        {agent.name} runs on this computer and works on {connection} through Faro. Nothing is
        installed on the server and the agent never sees its credentials.
        {startsBridge ? " This starts the Agent Bridge." : ""}
      </p>

      <div role="radiogroup" aria-label={`What ${agent.name} may do on ${connection}`} className="mt-3 space-y-1.5">
        <div className="text-[11px] font-medium uppercase tracking-wider text-text-dim">
          What it may do on this server
        </div>
        {options.map((o) => {
          const picked = choice === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={picked}
              data-agent-access={o.value}
              onClick={() => setChoice(o.value)}
              className={cn(
                "flex w-full items-start gap-2 rounded-md border px-2.5 py-1.5 text-left",
                picked
                  ? o.risky
                    ? "border-danger/60 bg-danger/10"
                    : "border-accent/60 bg-accent-soft"
                  : "border-border hover:border-text-dim/50"
              )}
            >
              <span
                className={cn(
                  "mt-1 h-2.5 w-2.5 shrink-0 rounded-full border",
                  picked ? (o.risky ? "border-danger bg-danger" : "border-accent bg-accent") : "border-text-dim"
                )}
              />
              <span className="min-w-0">
                <span className="block text-[13px] text-text">{o.label}</span>
                <span className={cn("block text-[12px]", o.risky && picked ? "text-danger" : "text-text-dim")}>
                  {o.help}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {!placed && (
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-[12px] text-text-muted">
          <input
            type="checkbox"
            data-agent-own-window
            checked={ownWindow}
            onChange={(e) => setOwnWindow(e.target.checked)}
          />
          Open in its own window
        </label>
      )}
      <p className="mt-2 text-[11px] text-text-dim">
        Change this later for any connection in Agent Bridge.
      </p>
    </Dialog>
  );
}
