import { useConnections } from "@/stores/connectionsStore";
import { toast, type ToastAction } from "@/stores/toastStore";

/** Upload without a server: say what is missing and offer the way there. The
 *  selection is left alone, so the same files can be uploaded afterwards. */
export function explainNoServer(files: number): void {
  const profiles = useConnections.getState().profiles;
  const what = files === 1 ? "this item" : `these ${files} items`;
  const action: ToastAction = profiles.length === 1
    ? { label: `Connect to ${profiles[0].name}`, connect: { profileId: profiles[0].id } }
    : { label: profiles.length ? "Choose a server" : "New connection", chooseServer: true };
  toast.info("Not connected", `Connect to a server to upload ${what}. Your selection stays as it is.`, action, { id: "no-server", log: false });
}
