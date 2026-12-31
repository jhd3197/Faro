import { create } from "zustand";
import { ipc } from "@/lib/ipc";

interface PasswordStorageState {
  /** Saved passwords go to the OS keychain. When false, they last until Faro closes. */
  keychain: boolean;
  /** Connections whose password an older version left readable in profiles.json. */
  exposed: string[];
  load: () => Promise<void>;
  /** Take those passwords out of the file. */
  removeExposed: () => Promise<void>;
}

export const usePasswordStorage = create<PasswordStorageState>((set, get) => ({
  // Until the backend answers: nothing to warn about.
  keychain: true,
  exposed: [],
  load: async () => set(await ipc.profilePasswordStorage()),
  removeExposed: async () => {
    await ipc.removeExposedPasswords();
    await get().load();
  },
}));
