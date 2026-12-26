import { useEffect } from "react";
import { useConnections } from "@/stores/connectionsStore";
import { useSites } from "@/stores/sitesStore";
import { toastError } from "@/lib/errors";

let started = false;

/** Once per launch: load the saved servers and their sites, then connect the
 *  ones marked "Connect on startup", in sequence so host-key prompts queue
 *  instead of racing. The app runs this, not a server list: a list goes away
 *  when the user switches to the other one or enters zen mode, and coming back
 *  must not reconnect what they disconnected. */
export function useServerStartup() {
  useEffect(() => {
    if (started) return;
    started = true;
    useSites.getState().load().catch((e) => toastError(e, "Couldn't load saved sites"));
    void (async () => {
      try {
        await useConnections.getState().loadProfiles();
      } catch (e) {
        toastError(e, "Couldn't load your connections");
        return;
      }
      for (const p of useConnections.getState().profiles) {
        if (!p.autoConnect) continue;
        const { sessions, connect } = useConnections.getState();
        if (sessions.some((s) => s.profileId === p.id)) continue;
        try {
          await connect(p.id);
        } catch {
          // connect() already surfaces failures as a toast.
        }
      }
    })();
  }, []);
}
