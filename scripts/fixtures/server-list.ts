// The mock app with the compact server list and a few nested folders. What the
// list saves is kept for the tab, so a reload shows what a restart would.
import { ipc } from "../../src/lib/ipc";
import type { FolderInfo } from "../../src/lib/serverTree";
import type { ConnectionProfile } from "../../src/lib/types";
import * as data from "../../src/mock/data";
import { useConnections } from "../../src/stores/connectionsStore";
import { useSettings } from "../../src/stores/settingsStore";

let place = 0;
const server = (id: string, group?: string, more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id,
  name: id,
  protocol: "sftp",
  host: `${id}.example.com`,
  port: 22,
  username: "deploy",
  auth: { kind: "agent" },
  group,
  sortOrder: place++,
  ...more,
});
const servers = [
  server("edge", undefined, { color: "#38bdf8", host: "198.51.100.7" }),
  server("scratch"),
  server("web-1", "Acme/Production", { color: "#f97316" }),
  server("web-2", "Acme/Production", { color: "#f97316" }),
  server("db-1", "Acme/Production", { color: "#f97316", username: "postgres" }),
  server("stage", "Acme/Staging", { color: "#4ade80" }),
  server("media", "Acme", { protocol: "s3", bucket: "acme-media", host: "s3.example.com", port: 443 }),
  server("api-1", "Northwind/Production", { color: "#8b7ff6" }),
  server("api-2", "Northwind/Production", { color: "#8b7ff6" }),
  server("legacy", "Northwind", { protocol: "ftp", port: 21, color: "#fbbf24" }),
  server("nas", "Homelab", { username: "" }),
];

interface Saved { profiles: ConnectionProfile[]; folders: Record<string, FolderInfo>; gateways: Record<string, string> }
const start: Saved = {
  profiles: servers,
  folders: { "Acme/Production": { production: true } },
  gateways: { Northwind: "edge" },
};
const { organizeProfiles, saveProfile, deleteProfile, connect } = ipc;
const kept = async (): Promise<Saved> => ({ profiles: data.profiles, folders: await ipc.profileFolders(), gateways: await ipc.groupGateways() });
const persist = async () => sessionStorage.setItem("server-list-test", JSON.stringify(await kept()));
/** Put these servers and folders in the mock backend, and nothing else. */
const put = async ({ profiles, folders, gateways }: Saved) => {
  const none = (all: object) => Object.fromEntries(Object.keys(all).map((path) => [path, null]));
  const old = await kept();
  data.setProfiles([]);
  await organizeProfiles({ profiles: [], gateways: none(old.gateways), folders: none(old.folders) });
  data.setProfiles(structuredClone(profiles));
  await organizeProfiles({ profiles: [], gateways, folders });
};
await put(JSON.parse(sessionStorage.getItem("server-list-test") ?? "null") ?? start);

const drawn = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const control = {
  /** The setting nobody has touched. */
  listByDefault: useSettings.getState().serverList,
  /** What each change asked the backend for. */
  saves: [] as Parameters<typeof ipc.organizeProfiles>[0][],
  failSave: false,
  /** The servers asked to connect, in order. */
  connects: [] as string[],
  /** Start over. Much faster than loading the page again. */
  async reset() {
    const store = useConnections.getState();
    for (const s of store.sessions) await store.disconnect(s.sessionId);
    await put(start);
    await persist();
    Object.assign(control, { saves: [], connects: [], failSave: false });
    useSettings.setState({ railCollapsedGroups: [], railSort: "custom", serverList: "compact", serverListHidden: false });
    useConnections.setState({ organizationHistory: [], connectFailures: {} });
    await store.loadProfiles();
  },
  /** What the list shows once the last change is saved and every row is where
   *  it belongs. All at once: the note in the bottom line goes away by itself. */
  async look() {
    do await drawn();
    while (useConnections.getState().reordering);
    const sliding = all("[role=treeitem]").flatMap((row) => row.getAnimations()).filter((a) => !(a instanceof CSSAnimation));
    await Promise.all(sliding.map((a) => a.finished.catch(() => {})));
    const rows = all("[role=treeitem]");
    const { sessions, organizationHistory } = useConnections.getState();
    const shown = {
      /** Two spaces per level, "-" before a closed folder. */
      tree: rows.map((r) => {
        const folder = r.dataset.row!.startsWith("/");
        const shut = folder && r.ariaExpanded === "false" ? "-" : "";
        return `${"  ".repeat(Number(r.ariaLevel) - 1)}${shut}${r.querySelector("[data-row-name]")?.textContent}${folder ? "/" : ""}`;
      }),
      rows: Object.fromEntries(rows.map((r) => {
        const { x, y, height } = r.getBoundingClientRect();
        return [r.dataset.row!, { x, y, height, text: r.innerText }];
      })),
      picked: rows.filter((r) => r.ariaSelected === "true").map((r) => r.dataset.row),
      cursor: document.getElementById(all("[role=tree]")[0]?.getAttribute("aria-activedescendant") ?? "")?.dataset.row,
      foot: all("[data-server-list-foot]")[0]?.textContent,
      /** The open servers, "*" after the one in front. */
      open: all("[data-open-row]").map((r) => `${r.dataset.openRow}${r.querySelector("[aria-current]") ? "*" : ""}`),
      /** What the label at the pointer says during a drag. */
      pill: all("[data-drag-pill] > *").map((e) => e.textContent).join(" "),
      connects: [...control.connects],
      saves: control.saves.length,
      sessions: sessions.length,
      undoable: organizationHistory.length,
    };
    const { profiles, ...groups } = await kept();
    return { ...shown, ...groups, group: Object.fromEntries(profiles.map((p) => [p.id, p.group])) };
  },
};
ipc.organizeProfiles = async (changes, expected) => {
  control.saves.push(structuredClone(changes));
  if (control.failSave) throw new Error("Test: cannot save");
  const change = await organizeProfiles(changes, expected);
  await persist();
  return change;
};
ipc.saveProfile = async (profile) => {
  await saveProfile(profile);
  await persist();
};
ipc.deleteProfile = async (id) => {
  await deleteProfile(id);
  await persist();
};
ipc.connect = async (id) => {
  control.connects.push(id);
  return connect(id);
};
Object.assign(window, { listTest: control });
useSettings.setState({ serverList: "compact", browserLayout: "single" });
await import("../../src/main");
