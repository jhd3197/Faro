import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Loader2, LogIn, Pencil, Plug } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { messageOf } from "@/lib/errors";
import { BrandIcon, protocolIcon } from "@/lib/brandIcons";
import { useConnections } from "@/stores/connectionsStore";
import { ProfileEditor } from "./ProfileEditor";
import type { ImportNeed, ImportedConnection } from "@/lib/types";

/** What to do about each thing an import couldn't bring along. */
const TODO: Record<ImportNeed, string> = {
  key: "No key file on this computer",
  password: "Password missing",
  "sign-in": "Needs you to sign in",
  "token secret": "Access service token secret missing",
  token: "Access token missing",
  offline: "Offline when it was imported",
};

const button = "inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-bg-panel px-2.5 py-1 text-xs hover:bg-bg-hover disabled:opacity-50";

/** The connections an import just saved: what each one still lacks, with the
 *  way to finish it, and Connect for the ones that are ready. Stays open until
 *  the person closes it, so nothing has to be found again in the rail. */
export function ImportResults({ items, askPassword, onDone }: {
  items: ImportedConnection[];
  /** Ids whose password didn't come along and is asked for on connect. */
  askPassword: ReadonlySet<string>;
  onDone: () => void;
}) {
  const profiles = useConnections((s) => s.profiles);
  const sessions = useConnections((s) => s.sessions);
  const connect = useConnections((s) => s.connect);
  const [needs, setNeeds] = useState<Record<string, ImportNeed[]>>(() =>
    Object.fromEntries(items.map((i) => [i.id, i.needs]))
  );
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<Record<string, string>>({});

  const recheck = useCallback(async () => {
    try {
      const now = await ipc.connectionNeeds(items.map((i) => i.id));
      setNeeds((before) => ({ ...before, ...now }));
    } catch {
      // Keep the last known list; the editor still says what is missing.
    }
  }, [items]);
  // Any save (here, or from the rail underneath) can finish a connection.
  useEffect(() => {
    void recheck();
  }, [profiles, recheck]);

  // Unfinished first, in the order they were imported.
  const [order] = useState(() => [...items].sort((a, b) => Number(!a.needs.length) - Number(!b.needs.length)));
  const left = items.filter((i) => needs[i.id]?.length).length;

  const open = async (id: string) => {
    setBusy(id);
    setFailed(({ [id]: _, ...rest }) => rest);
    try {
      await connect(id);
    } catch (e) {
      setFailed((f) => ({ ...f, [id]: messageOf(e) }));
    } finally {
      setBusy(null);
    }
  };

  const edited = editing ? profiles.find((p) => p.id === editing) : undefined;
  return (
    <div data-import-results="" className="flex min-h-0 flex-1 flex-col">
      <div role="status" className="mb-2 flex items-start gap-2 rounded-md border border-accent/30 bg-accent-soft px-2.5 py-2 text-[11.5px]">
        <CheckCircle2 size={12} className="mt-0.5 shrink-0 text-accent" />
        <span>
          Imported {items.length} connection{items.length === 1 ? "" : "s"}.{" "}
          {left === 0
            ? "All of them are ready."
            : `${left} still need${left === 1 ? "s" : ""} something before ${left === 1 ? "it" : "they"} can connect.`}
        </span>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto rounded-md border border-border bg-bg-subtle">
        {order.map((item) => {
          const profile = profiles.find((p) => p.id === item.id);
          const missing = needs[item.id] ?? [];
          const connected = sessions.some((s) => s.profileId === item.id);
          const signIn = missing.length === 1 && missing[0] === "sign-in";
          return (
            <li key={item.id} data-import-result={item.id} data-ready={missing.length ? undefined : ""}
              className="flex items-center gap-2.5 border-b border-border-subtle px-3 py-2">
              {profile && <BrandIcon icon={protocolIcon(profile.protocol)} size={14} />}
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium">{profile?.name ?? item.name}</div>
                <div className={missing.length ? "text-[11px] text-warning" : "text-[11px] text-text-dim"}>
                  {!profile
                    ? "Deleted"
                    : missing.length
                      ? missing.map((n) => TODO[n]).join(" · ")
                      : connected
                        ? "Connected"
                        : askPassword.has(item.id)
                          ? "Ready. Faro asks for the password when it connects."
                          : "Ready"}
                </div>
                {failed[item.id] && <div role="alert" className="break-words text-[11px] text-danger">{failed[item.id]}</div>}
              </div>
              {profile && (missing.length > 0 || failed[item.id]) && (
                <button className={button} onClick={() => setEditing(item.id)}>
                  {signIn ? <LogIn size={12} /> : <Pencil size={12} />}
                  {signIn ? "Sign in" : "Edit"}
                </button>
              )}
              {profile && !missing.length && !connected && (
                <button className={button} disabled={busy !== null} onClick={() => void open(item.id)}>
                  {busy === item.id ? <Loader2 size={12} className="animate-spin" /> : <Plug size={12} />}
                  {failed[item.id] ? "Retry" : "Connect"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-3 flex items-center justify-end gap-2">
        {left > 0 && <span className="mr-auto text-[11px] text-text-dim">You can finish these later from the rail.</span>}
        <button onClick={onDone} className="btn-accent rounded-md px-3 py-1.5 text-xs font-medium text-white">Done</button>
      </div>
      {edited && <ProfileEditor profile={edited} onClose={() => { setEditing(null); void recheck(); }} />}
    </div>
  );
}
