// The start options Settings › AI agents offers for each agent, so nobody has
// to remember a flag's spelling. Each entry was read from that agent's own
// `--help`; the page hides an entry the installed version no longer lists.
//
// Left out on purpose: options that stop the agent from working with Faro
// (print/headless modes, ones that turn MCP servers off or move the working
// folder) and options that need a value only the person knows (a path, a
// session id). Those can still be typed.

export interface AgentOption {
  /** The words added to the command: a flag, or a flag and its value. */
  args: string[];
  label: string;
  help: string;
  /** Set on options that replace each other (two permission modes, two
   *  models): they show as one dropdown. An option without it is a checkbox. */
  group?: string;
  /** Lets the agent act on this computer without asking. */
  risky?: boolean;
}

/** What each dropdown is called. */
export const AGENT_OPTION_GROUPS: Record<string, { label: string; help: string; none: string }> = {
  permissions: { none: "Ask (the default)", label: "Permission mode", help: "How the agent treats edits and commands on this computer." },
  approval: { none: "Default", label: "Approvals", help: "When the agent asks before it acts on this computer." },
  sandbox: { none: "Default", label: "Sandbox", help: "What the commands the agent runs on this computer can touch." },
  session: { none: "Start a new one", label: "Conversation", help: "Start fresh each time, or pick up an earlier conversation for the connection." },
  model: { none: "Default", label: "Model", help: "The model the agent starts with." },
  effort: { none: "Default", label: "Effort", help: "How hard the agent thinks before it answers." },
};

const pick = (group: string, args: string[], label: string, help: string, risky?: boolean): AgentOption => ({
  args,
  label,
  help,
  group,
  ...(risky ? { risky } : {}),
});

export const AGENT_OPTIONS: Record<string, AgentOption[]> = {
  claude: [
    {
      args: ["--dangerously-skip-permissions"],
      label: "Skip permission prompts",
      help: "Claude edits files and runs commands on this computer without asking.",
      risky: true,
    },
    pick("permissions", ["--permission-mode", "acceptEdits"], "Accept edits", "File edits go ahead without asking. Commands still ask."),
    pick("permissions", ["--permission-mode", "auto"], "Auto", "Claude goes ahead with actions it judges safe and asks about the rest."),
    pick("permissions", ["--permission-mode", "plan"], "Plan first", "Claude looks around and proposes a plan before it changes anything."),
    pick("session", ["--continue"], "Continue the last one", "Picks up the most recent conversation for this connection."),
    pick("session", ["--resume"], "Let me choose", "Shows this connection's earlier conversations to pick from."),
    pick("model", ["--model", "opus"], "Opus", "The latest Opus model."),
    pick("model", ["--model", "sonnet"], "Sonnet", "The latest Sonnet model."),
    pick("effort", ["--effort", "low"], "Low", ""),
    pick("effort", ["--effort", "medium"], "Medium", ""),
    pick("effort", ["--effort", "high"], "High", ""),
    pick("effort", ["--effort", "xhigh"], "Extra high", ""),
    pick("effort", ["--effort", "max"], "Max", ""),
    { args: ["--chrome"], label: "Claude in Chrome", help: "Turns on Claude in Chrome for the session." },
    { args: ["--ide"], label: "Connect to my IDE", help: "Connects to your IDE at start when exactly one is open." },
  ],
  codex: [
    {
      args: ["--dangerously-bypass-approvals-and-sandbox"],
      label: "Skip approvals and the sandbox",
      help: "Codex runs every command on this computer without asking and without its sandbox.",
      risky: true,
    },
    {
      args: ["--approve-for-me"],
      label: "Approve for me",
      help: "Approval requests go through Codex's automatic review, inside the workspace-write sandbox.",
    },
    pick("approval", ["--ask-for-approval", "untrusted"], "Ask unless the command is trusted", "Only well-known read-only commands (ls, cat, sed) run without asking."),
    pick("approval", ["--ask-for-approval", "on-request"], "Ask when Codex decides to", "The model decides when to ask for your approval."),
    pick("approval", ["--ask-for-approval", "never"], "Never ask", "Codex never asks. A command that fails goes straight back to the model.", true),
    pick("sandbox", ["--sandbox", "read-only"], "Read only", "Commands can read this computer's files but not change them."),
    pick("sandbox", ["--sandbox", "workspace-write"], "Working folder only", "Commands can write inside the working folder only."),
    pick("sandbox", ["--sandbox", "danger-full-access"], "Off (full access)", "Commands can change anything on this computer.", true),
    { args: ["--search"], label: "Web search", help: "Lets Codex search the web without asking each time." },
    {
      args: ["--no-alt-screen"],
      label: "Keep terminal scrollback",
      help: "Runs inline so the terminal keeps its scrollback history.",
    },
  ],
  gemini: [
    {
      args: ["--yolo"],
      label: "Accept every action",
      help: "Gemini runs every action on this computer without asking.",
      risky: true,
    },
    pick("approval", ["--approval-mode", "auto_edit"], "Accept edits", "Edit tools go ahead without asking. Everything else still asks."),
    pick("approval", ["--approval-mode", "plan"], "Plan (read only)", "Gemini reads and plans, and changes nothing."),
    {
      args: ["--skip-trust"],
      label: "Trust the working folder",
      help: "Trusts the folder Faro made for the connection, so Gemini doesn't ask at start.",
    },
    { args: ["--sandbox"], label: "Run tools in the sandbox", help: "Runs Gemini's tools in its sandbox." },
    {
      args: ["--resume", "latest"],
      label: "Resume the last session",
      help: "Picks up the most recent session for this connection.",
    },
  ],
  kimi: [
    pick("approval", ["--yolo"], "Ask when needed", "Routine edits and commands run on their own. Risky actions, questions and plans still ask."),
    pick("approval", ["--auto"], "Never ask", "Everything runs and is decided on its own. Only plans in plan mode wait for you.", true),
    { args: ["--plan"], label: "Start in plan mode", help: "Kimi plans first and waits for your review." },
    pick("session", ["--continue"], "Continue the last one", "Picks up the previous session for this connection."),
    pick("session", ["--session"], "Let me choose", "Shows earlier sessions to pick from."),
  ],
};

/** The option of `group` that is on the line, if any. */
export function groupChoice(line: string, group: string, all: AgentOption[]): AgentOption | null {
  const tokens = splitArgs(line);
  return (
    all
      .filter((o) => o.group === group)
      .sort((a, b) => b.args.length - a.args.length)
      .find((o) => indexOfOption(tokens, o) >= 0) ?? null
  );
}

/** Put `option` on the line in place of whatever its group had there; null
 *  clears the group. */
export function setGroupChoice(line: string, group: string, option: AgentOption | null, all: AgentOption[]): string {
  const current = groupChoice(line, group, all);
  if (current === option) return line;
  if (option) return toggleOption(line, option, all);
  return current ? toggleOption(line, current, all) : line;
}

/** Split a line of options on spaces, with `"…"` and `'…'` keeping spaces
 *  together. The backend splits the saved line the same way
 *  (`local_agents::split_args`). */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let started = false;
  let quote: string | null = null;
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) {
        out.push(cur);
        cur = "";
        started = false;
      }
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

function quoteArg(arg: string): string {
  if (arg !== "" && !/[\s"']/.test(arg)) return arg;
  return arg.includes('"') ? `'${arg}'` : `"${arg}"`;
}

export function joinArgs(args: string[]): string {
  return args.map(quoteArg).join(" ");
}

/** Where `option` starts in `tokens`, or -1. */
function indexOfOption(tokens: string[], option: AgentOption): number {
  const n = option.args.length;
  for (let i = 0; i + n <= tokens.length; i++) {
    if (option.args.every((a, j) => tokens[i + j] === a)) return i;
  }
  return -1;
}

export function hasOption(line: string, option: AgentOption): boolean {
  return indexOfOption(splitArgs(line), option) >= 0;
}

function without(tokens: string[], option: AgentOption): string[] {
  const at = indexOfOption(tokens, option);
  return at < 0 ? tokens : [...tokens.slice(0, at), ...tokens.slice(at + option.args.length)];
}

/** Add `option` to the line, or take it out when it is already there. Adding
 *  one first removes the others of its group. Anything else typed on the line
 *  stays. */
export function toggleOption(line: string, option: AgentOption, all: AgentOption[]): string {
  let tokens = splitArgs(line);
  if (indexOfOption(tokens, option) >= 0) return joinArgs(without(tokens, option));
  if (option.group) {
    // Longer options first, so `--resume latest` goes before a bare `--resume`.
    const rivals = all
      .filter((o) => o !== option && o.group === option.group)
      .sort((a, b) => b.args.length - a.args.length);
    for (const o of rivals) tokens = without(tokens, o);
  }
  return joinArgs([...tokens, ...option.args]);
}

/** Whether the installed agent's `--help` lists the option's flag. Unknown
 *  help (not read yet, or the agent wouldn't say) counts as yes. */
export function optionSupported(option: AgentOption, help: string | null | undefined): boolean {
  if (!help || !help.trim()) return true;
  const flag = option.args[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${flag}(?![\\w-])`).test(help);
}
