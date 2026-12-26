// The one-line rows of the compact server list. They take plain values and no
// callbacks (ServerList handles every click by `data-row` and `data-act`), so a
// row is only drawn again when something about it changed.
import { memo, type CSSProperties, type ReactNode } from "react";
import { Bot, ChevronRight, Folder, Plug, TriangleAlert, X } from "lucide-react";
import { BRAND_ICONS } from "@/lib/brandIconData";
import { BrandIcon, protocolIcon } from "@/lib/brandIcons";
import { cn } from "@/lib/cn";
import { matchRanges } from "@/lib/serverSearch";
import type { ConnectionProfile } from "@/lib/types";
import type { SiteShortcut } from "@/stores/sitesStore";

/** Row height and indent per level, in px. Drop targets are worked out from
 *  these, so every row has to be exactly this tall. */
export const ROW = 24;
export const INDENT = 14;

/** The element id of a row, for aria-activedescendant. */
export const rowId = (key: string) => `server-list-${encodeURIComponent(key)}`;

export type LinkState = "active" | "open" | "connecting" | "idle";

interface LineProps {
  row: string;
  depth: number;
  /** What a screen reader says for the row. */
  label: string;
  /** Has rows of its own: are they showing? */
  expanded?: boolean;
  selected: boolean;
  /** Where the keyboard is. */
  cursor: boolean;
  moving?: boolean;
  /** A drop here would go into this folder. */
  into?: boolean;
  flash?: boolean;
  className?: string;
  children: ReactNode;
}

function Line({ row, depth, label, expanded, selected, cursor, moving, into, flash, className, children }: LineProps) {
  return (
    <div
      id={rowId(row)}
      data-row={row}
      role="treeitem"
      aria-label={label}
      aria-level={depth + 1}
      aria-selected={selected}
      aria-expanded={expanded}
      className={cn(
        "group/row relative flex h-[24px] cursor-default items-center gap-[6px] pr-[9px]",
        selected ? "bg-bg-hover text-text" : "hover:bg-bg-subtle",
        cursor && "group-focus-visible/tree:rounded group-focus-visible/tree:ring-1 group-focus-visible/tree:ring-inset group-focus-visible/tree:ring-accent",
        moving && "opacity-40",
        into && "rounded bg-accent/[0.16] ring-1 ring-inset ring-accent/[0.65] hover:bg-accent/[0.16]",
        flash && "server-list-flash",
        className
      )}
      style={{ paddingLeft: 8 + depth * INDENT }}
    >
      {Array.from({ length: depth }, (_, i) => (
        <span key={i} aria-hidden className="absolute inset-y-0 w-px bg-border" style={{ left: 15 + i * INDENT }} />
      ))}
      {children}
    </div>
  );
}

function Name({ text, query }: { text: string; query?: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of query ? matchRanges(text, query) : []) {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(<mark key={start} className="rounded-sm bg-accent/25 text-inherit">{text.slice(start, end)}</mark>);
    at = end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <span data-row-name translate="no" className="min-w-0 truncate">{parts}</span>;
}

const Chevron = ({ open }: { open: boolean }) => (
  <ChevronRight
    size={14}
    aria-hidden
    className={cn("shrink-0 text-text-dim transition-transform duration-[120ms] ease-[var(--ease-out-quart)]", open && "rotate-90")}
  />
);

/** Requests an agent is waiting on. Red, the way the rail counts them. */
export function Waiting({ count }: { count: number }) {
  return (
    <span
      title={`${count} request${count === 1 ? "" : "s"} waiting for you`}
      className="flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-danger px-[4px] text-[10px] font-semibold leading-none text-bg"
    >
      {count}
    </span>
  );
}

const actClass =
  "hidden h-[18px] w-[18px] shrink-0 place-items-center rounded text-text-muted hover:bg-border hover:text-text focus-visible:grid group-hover/row:grid";

/** A connection's mark: its own icon if it was given one, else its type, in the
 *  color the user picked for it. */
export function ServerIcon({ profile: p }: { profile: ConnectionProfile }) {
  const custom = p.icon?.trim();
  const style: CSSProperties | undefined = p.color ? { color: p.color } : undefined;
  if (custom && !custom.includes(":")) {
    return <span aria-hidden style={style} className="max-w-[20px] shrink-0 overflow-hidden text-center text-[12px] leading-none">{custom}</span>;
  }
  return (
    <span aria-hidden style={style} className={cn("flex w-[14px] shrink-0 justify-center", !p.color && "text-text-muted")}>
      <BrandIcon icon={custom && BRAND_ICONS[custom] ? custom : protocolIcon(p.protocol)} size={14} />
    </span>
  );
}

export const FolderRow = memo(function FolderRow({
  name,
  open,
  count,
  production,
  waiting,
  query,
  rename,
  ...line
}: Omit<LineProps, "children" | "label" | "expanded" | "className"> & {
  name: string;
  open: boolean;
  /** Servers in it, or how many of them match the filter. */
  count: number;
  /** Set where the answer changes: the folder that starts production, or one
   *  inside it that isn't. */
  production: boolean | null;
  /** Agent requests waiting inside it, shown while it is closed. */
  waiting: number;
  query: string;
  rename?: ReactNode;
}) {
  const tag = production === null ? "" : production ? "prod" : "not prod";
  return (
    <Line
      {...line}
      label={[name, `${count} server${count === 1 ? "" : "s"}`, production && "production"].filter(Boolean).join(", ")}
      expanded={open}
      className="font-medium text-text"
    >
      <Chevron open={open} />
      {rename ?? <Name text={name} query={query} />}
      {tag && !rename && (
        <span className={cn("shrink-0 text-[10.5px]", production ? "server-list-production" : "font-normal text-text-dim")}>{tag}</span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-[6px] pl-[4px]">
        {waiting > 0 && <Waiting count={waiting} />}
        <span className="text-[11px] font-normal tabular-nums text-text-dim">{count}</span>
      </span>
    </Line>
  );
});

export const ServerRow = memo(function ServerRow({
  profile: p,
  state,
  enter,
  agent,
  waiting,
  notice,
  sites,
  query,
  rename,
  ...line
}: Omit<LineProps, "row" | "children" | "label" | "expanded" | "className" | "into"> & {
  profile: ConnectionProfile;
  state: LinkState;
  /** Enter in the filter connects this one. */
  enter: boolean;
  /** What the agent may do here; empty = no access. */
  agent: string;
  waiting: number;
  /** Why it can't connect as saved, or how the last try failed. */
  notice: string;
  /** It has saved sites: are they showing? */
  sites?: boolean;
  query: string;
  rename?: ReactNode;
}) {
  const open = state === "active" || state === "open";
  return (
    <Line
      {...line}
      row={p.id}
      label={[p.name, open ? "connected" : state === "connecting" ? "connecting" : notice].filter(Boolean).join(", ")}
      expanded={sites}
      className={cn(
        state === "active" ? "bg-bg-hover font-semibold text-text hover:bg-bg-hover" : open ? "text-text" : !line.selected && "text-text-muted",
        enter && "bg-bg-hover text-text hover:bg-bg-hover"
      )}
    >
      <ServerIcon profile={p} />
      {rename ?? <Name text={p.name} query={query} />}
      <span className="ml-auto flex shrink-0 items-center gap-[6px] pl-[4px]">
        {enter && <span className="text-[10.5px] font-normal text-text-dim">Enter</span>}
        {state === "idle" && !rename && (
          <button type="button" tabIndex={-1} data-act="connect" title="Connect" aria-label={`Connect to ${p.name}`} className={actClass}>
            <Plug size={12} />
          </button>
        )}
        {open && !rename && (
          <button type="button" tabIndex={-1} data-act="disconnect" title="Disconnect" aria-label={`Disconnect ${p.name}`} className={actClass}>
            <X size={12} />
          </button>
        )}
        {waiting > 0 && <Waiting count={waiting} />}
        {agent && (
          <span title={agent} className="flex text-text-dim">
            <Bot size={12} />
          </span>
        )}
        {notice && !open && state !== "connecting" && (
          <span title={notice} className="flex text-warning">
            <TriangleAlert size={12} />
          </span>
        )}
        {open && <span title="Connected" className="h-[7px] w-[7px] rounded-full bg-success" />}
        {state === "connecting" && <span title="Connecting" className="h-[7px] w-[7px] animate-[pulse_900ms_ease-in-out_infinite] rounded-full bg-warning" />}
        {sites !== undefined && (
          <button
            type="button"
            tabIndex={-1}
            data-act="sites"
            title={sites ? "Hide sites" : "Show sites"}
            aria-label={`${sites ? "Hide" : "Show"} the sites on ${p.name}`}
            className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded hover:bg-border"
          >
            <Chevron open={sites} />
          </button>
        )}
      </span>
    </Line>
  );
});

export const SiteRow = memo(function SiteRow({
  site,
  current,
  opening,
  rename,
  ...line
}: Omit<LineProps, "children" | "label" | "expanded" | "className" | "into" | "moving" | "flash"> & {
  site: SiteShortcut;
  /** The folder the file pane is on. */
  current: boolean;
  opening: boolean;
  rename?: ReactNode;
}) {
  return (
    <Line
      {...line}
      label={`${site.name}, site`}
      className={cn(current ? "bg-bg-hover font-semibold text-text hover:bg-bg-hover" : !line.selected && "text-text-muted")}
    >
      <Folder size={13} aria-hidden className="shrink-0 text-text-dim" />
      {rename ?? <Name text={site.name} />}
      {opening && <span className="ml-auto shrink-0 pl-[4px] text-[10.5px] font-normal text-text-dim">Opening…</span>}
    </Line>
  );
});
