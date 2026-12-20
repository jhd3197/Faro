import { useEffect, useState } from "react";
import { ipc } from "@/lib/ipc";
import { LOCAL_SESSION, type SessionId } from "@/lib/types";

/** Whether this connection can only be read (a plain web server). The same
 *  backend capability the file pane uses, for the parts of the app around it:
 *  tips, drops and folder sync. False until the connection answers. */
export function useReadOnly(sessionId: SessionId | null | undefined): boolean {
  const [known, setKnown] = useState<{ sessionId: SessionId; readOnly: boolean } | null>(null);
  useEffect(() => {
    if (!sessionId || sessionId === LOCAL_SESSION) return;
    let current = true;
    ipc.capabilities(sessionId).then(
      (caps) => { if (current) setKnown({ sessionId, readOnly: !!caps.readOnly }); },
      () => {}
    );
    return () => { current = false; };
  }, [sessionId]);
  return !!sessionId && known?.sessionId === sessionId && known.readOnly;
}
