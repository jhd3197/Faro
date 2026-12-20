import { useEffect, useRef, useState } from "react";
import { createTransferReload } from "@/lib/transferReload";
import { useTransfers } from "@/stores/transfersStore";

/** A number that goes up when a finished transfer changed the folder a pane
 *  shows. `profileId` null means this computer; undefined means no listing. */
export function useTransferReload(folder: string, profileId: string | null | undefined): number {
  const [token, setToken] = useState(0);
  const shown = useRef({ folder, profileId });
  shown.current = { folder, profileId };
  useEffect(() => {
    const watch = createTransferReload(() => setToken((t) => t + 1));
    const look = () => {
      const { folder, profileId } = shown.current;
      if (profileId !== undefined) watch.update(Object.values(useTransfers.getState().byId), folder, profileId);
    };
    look();
    const unsubscribe = useTransfers.subscribe(look);
    return () => { unsubscribe(); watch.stop(); };
  }, []);
  return token;
}
