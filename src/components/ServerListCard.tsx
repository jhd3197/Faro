import { useEffect, useId, type KeyboardEvent, type MouseEvent } from "react";
import { cn } from "@/lib/cn";
import { SERVER_LIST_VOTE_URL } from "@/lib/feedback";
import { openExternal } from "@/lib/openExternal";
import { useDiscovery } from "@/stores/discoveryStore";
import { setSetting, useSettings } from "@/stores/settingsStore";

type Style = "classic" | "compact";

/** Asks people who knew Faro before Compact came, once, which server list
 *  they want. Trying it switches at once, so they judge it on their own
 *  servers, and the card stays to offer the way back. It sits beside the list,
 *  covers no dialog and never takes the focus. */
export function ServerListCard() {
  const card = useDiscovery((s) => s.compactCard);
  const answer = useDiscovery((s) => s.answerCompact);
  const list = useSettings((s) => s.serverList);
  const title = useId();
  // Someone who chose in Settings has answered, too.
  const settled = (card === "offer" && list === "compact") || (card === "trial" && list === "classic");
  useEffect(() => {
    if (settled) answer();
  }, [settled, answer]);
  if (!card || settled) return null;

  const offer = card === "offer";
  const choose = (style: Style) => (e: MouseEvent) => {
    // The second click of a double isn't an answer to what the first one opened.
    if (e.detail > 1) return;
    answer(offer && style === "compact" ? "trial" : undefined);
    if (style !== list) setSetting("serverList", style);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    answer();
  };

  return (
    // Above the panes, below the rail when it opens over them. The box measures
    // the work area: a short one leaves out the pictures.
    <div className="pointer-events-none absolute inset-0 z-raised [container-type:size]">
      <section
        data-server-list-card={card}
        aria-labelledby={title}
        onKeyDown={onKeyDown}
        className="anim-slide-up pointer-events-auto absolute bottom-[34px] left-3 flex max-h-[calc(100%-46px)] w-[300px] max-w-[calc(100%-1.5rem)] flex-col rounded-md border border-border bg-bg-panel text-xs text-text-muted shadow-elev-2"
      >
        <div className="min-h-0 space-y-1.5 overflow-y-auto px-3 pb-1 pt-3">
          <div role="status" className="space-y-1.5">
            <h2 id={title} className="text-sm font-semibold text-text">
              {offer ? "There's a new server list" : "You're using Compact"}
            </h2>
            <p>
              {offer
                ? "Compact fits more servers on the screen: one line each, folders inside folders, and a filter on top."
                : "Double-click a server to connect. Right-click a server or a folder for everything else."}
            </p>
            <p>{"Both lists show the same servers. Switch at any time in Settings\u00a0›\u00a0Appearance."}</p>
          </div>
          {!offer && (
            <p>
              Which list do you prefer?{" "}
              <button type="button" onClick={() => openExternal(SERVER_LIST_VOTE_URL)} className="rounded font-medium text-accent hover:underline">
                Vote on GitHub
              </button>
            </p>
          )}
        </div>
        <div className="grid shrink-0 grid-cols-2 gap-2 px-3 pb-3 pt-2">
          <Choice style="classic" current={offer} onClick={choose("classic")}>
            {offer ? "Keep Classic" : "Back to Classic"}
          </Choice>
          <Choice style="compact" current={!offer} onClick={choose("compact")}>
            {offer ? "Try Compact" : "Keep Compact"}
          </Choice>
        </div>
      </section>
    </div>
  );
}

function Choice({ style, current, onClick, children }: {
  style: Style;
  current: boolean;
  onClick: (e: MouseEvent) => void;
  children: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex min-w-0 flex-col rounded border p-1 font-medium text-text transition-colors hover:bg-bg-hover",
        current ? "border-text-muted" : "border-border hover:border-text-dim",
      )}
    >
      <Picture style={style} />
      <span className="flex min-h-[24px] items-center justify-center">{children}</span>
    </button>
  );
}

/** Compact's rows: how far in, how long, and whether it's a folder. */
const ROWS: [number, number, boolean?][] = [[0, 26, true], [1, 30], [1, 22], [1, 24, true], [2, 20], [2, 26], [0, 32, true]];

/** A small Faro window with that list on its left. */
function Picture({ style }: { style: Style }) {
  return (
    <span aria-hidden className="flex h-[66px] overflow-hidden rounded-sm border border-border bg-bg-panel [@container(max-height:250px)]:hidden">
      {style === "classic" ? (
        <span className="flex w-[22px] shrink-0 flex-col items-center gap-[4px] border-r border-border-subtle bg-bg-subtle pt-[5px]">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className={cn("h-[12px] w-[12px] shrink-0 rounded-[3px]", i ? "bg-text-dim/50" : "bg-accent")} />
          ))}
        </span>
      ) : (
        <span className="flex w-[66px] shrink-0 flex-col gap-[4px] border-r border-border-subtle bg-bg-subtle px-[5px] pt-[5px]">
          <span className="h-[7px] shrink-0 rounded-[2px] border border-text-dim/50" />
          {ROWS.map(([level, width, folder], i) => (
            <span
              key={i}
              style={{ marginLeft: level * 6, width }}
              className={cn("h-[3px] shrink-0 rounded-[1px]", folder ? "bg-text-muted" : i === 1 ? "bg-accent" : "bg-text-dim/60")}
            />
          ))}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-[6px] p-[7px]">
        {[80, 60, 72, 48, 66].map((w) => (
          <span key={w} style={{ width: `${w}%` }} className="h-[3px] shrink-0 rounded-[1px] bg-text-dim/30" />
        ))}
      </span>
    </span>
  );
}
