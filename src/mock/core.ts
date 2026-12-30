// Mock of @tauri-apps/api/core `invoke` for the demo build. Returns fictional
// data so the whole UI renders populated without the Rust backend. Unhandled
// commands resolve to null, which is harmless for the screens we capture.
import * as data from "./data";
import * as vfs from "./vfs";
import * as transfers from "./transfers";
import * as sysmon from "./sysmon";
import * as docker from "./docker";
import * as passwords from "./passwords";
import * as clis from "./clis";
import { emit } from "./event";
import { pathParts, type FolderMap } from "@/lib/serverTree";
import type { Arrangement, FileStamp, OrganizationChange, ProfileOrganization } from "@/lib/types";

type Args = Record<string, any>;

/** The demo's settings until a test sets its own: this version was seen, and
 *  the question about the compact server list was answered. */
const DEMO_SETTINGS = '{"discoverySeenVersion":"1.3.22","discoveryCompactAsked":"true"}';

// Each open_terminal call gets a distinct id so split panes each render their
// own transcript (Plan 11). The registry opens one PTY per pane.
let terminalCounter = 0;
const shells = new Map<string, { line: string; cwd: string }>();
/** Files the built-in editor has opened or saved, by path. */
const editorFiles = new Map<string, { text: string; stamp: FileStamp }>();
// Adjacent nanosecond timestamps would collide if converted to JS numbers.
let editorClock = 1_796_593_535_701_656_399n;
/** What a connection lacks: the backend's rules, without a keychain. A key
 *  path under /missing stands for a file that isn't on this computer. */
function mockNeeds(p: any): string[] {
  if (p.auth?.kind === "key" && (!p.auth.path?.trim() || p.auth.path.startsWith("/missing"))) return ["key"];
  if (["dropbox", "onedrive", "gdrive", "box"].includes(p.protocol) && !p.account) return ["sign-in"];
  return [];
}
function editorFile(path: string) {
  let file = editorFiles.get(path);
  if (!file) {
    const text = path.endsWith(".bin")
      ? "MZ\u0000\u0000binary"
      : `# ${path.split("/").pop()}\nlisten 80;\nserver_name example.com;\n`;
    file = { text, stamp: { size: text.length, modified: (++editorClock).toString(), etag: null } };
    editorFiles.set(path, file);
  }
  return file;
}
/** Change a file "on the server" (tests use this to force a save conflict). */
export function setEditorFile(path: string, text: string) {
  editorFiles.set(path, { text, stamp: { size: text.length, modified: (++editorClock).toString(), etag: null } });
}
/** Every save the built-in editor made. */
export const editorWrites: { path: string; text: string; force: boolean }[] = [];
/** Saved terminal workspaces (settings rows), kept for the page's lifetime. */
export const workspaceRows = new Map<string, string>();
/** tmux sessions "on the host", for the detached-sessions menu. */
let persistedSessions: { name: string; attached: number; lastActivity: number }[] = [];
export function setPersistedSessions(list: typeof persistedSessions) {
  persistedSessions = list;
}
/** Every terminal call the UI made, for tests: what was opened and written. */
export const terminalCalls: { cmd: string; args: Record<string, unknown> }[] = [];

// A tiny in-memory snippets store so the demo's Snippets panel / palette work
// (save/delete round-trip) without the Rust backend (Plan 11 Phase 4).
let snippets: any[] = [
  {
    id: "sn-tail",
    name: "Tail nginx errors",
    body: "sudo tail -n 100 -f /var/log/nginx/error.log",
    folder: "nginx",
    useCount: 6,
    createdMs: 0,
    updatedMs: 0,
  },
  {
    id: "sn-wp",
    name: "WP core update",
    body: "wp core update --path=/var/www/{{site}}",
    folder: "wordpress",
    useCount: 3,
    createdMs: 0,
    updatedMs: 0,
  },
  {
    id: "sn-restart",
    name: "Restart service",
    body: "sudo systemctl restart {{service}}",
    folder: null,
    useCount: 1,
    createdMs: 0,
    updatedMs: 0,
  },
];

// Mock PATH-integration state (Plan 16 Phase 4). `managed` flips on add/remove so
// the About tab's Add ⇄ Remove flow round-trips without the Rust backend.
let pathManaged = false;
function pathStatus() {
  return {
    binDir: "C:\\Users\\demo\\AppData\\Roaming\\com.juandenis.faro\\bin",
    binHasCli: true,
    onPath: pathManaged,
    cliLocation: pathManaged
      ? "C:\\Users\\demo\\AppData\\Roaming\\com.juandenis.faro\\bin\\faro-cli.exe"
      : null,
    managed: pathManaged,
    detail: null as string | null,
  };
}

// Groups and their gateways, by the same rules as ProfileStore (profiles/mod.rs):
// names nest with "/", and a gateway moves or goes away with its group.
let groupGateways: Record<string, string> = {};
let profileFolders: FolderMap = {};
const within = (name: string | undefined, group: string) => {
  const [names, groups] = [pathParts(name), pathParts(group)];
  return groups.length > 0 && groups.every((part, i) => part === names[i]);
};
/** Is the group there? A server is in it or below it, or it is an empty folder
 *  with a place in the list, or holds one. */
const exists = (profiles: typeof data.profiles, folders: FolderMap, group: string) =>
  profiles.some((p) => within(p.group, group)) ||
  Object.entries(folders).some(([path, f]) => f.order !== undefined && within(path, group));
const organizationOf = ({ id, group, sortOrder }: ProfileOrganization): ProfileOrganization => ({ id, group, sortOrder });
function withChanges<T>(saved: Record<string, T>, changes: Record<string, T | null> = {}): Record<string, T> {
  const out = { ...saved };
  for (const [group, value] of Object.entries(changes)) {
    if (value === null) delete out[group];
    else out[group] = value;
  }
  return out;
}
/** The gateways on file, without one that a group that is gone left under a
 *  name this change uses again. */
const gatewaysFor = (next: typeof data.profiles, folders: FolderMap) =>
  Object.fromEntries(
    Object.entries(groupGateways).filter(([g]) => exists(data.profiles, profileFolders, g) || !exists(next, folders, g)));
function closestGateway(gateways: Record<string, string>, group: string): string | undefined {
  const around = Object.keys(gateways).filter((g) => within(group, g)).sort((a, b) => pathParts(b).length - pathParts(a).length);
  return gateways[group] ?? gateways[around[0]];
}
function saveOrganization(next: typeof data.profiles, gateways: Record<string, string>, folders: FolderMap) {
  const existed = (g: string) => exists(data.profiles, profileFolders, g);
  const all = folders;
  const stays = (g: string) => exists(next, all, g);
  gateways = Object.fromEntries(Object.entries(gateways).filter(([g]) => !existed(g) || stays(g)));
  folders = Object.fromEntries(Object.entries(folders).filter(([path]) => stays(path)));
  const before = { gateways: {} as Arrangement["gateways"], folders: {} as NonNullable<Arrangement["folders"]> };
  const after = { gateways: {} as Arrangement["gateways"], folders: {} as NonNullable<Arrangement["folders"]> };
  for (const g of new Set([...Object.keys(groupGateways), ...Object.keys(gateways)])) {
    if (groupGateways[g] === gateways[g]) continue;
    if (existed(g)) before.gateways[g] = groupGateways[g] ?? null;
    after.gateways[g] = gateways[g] ?? null;
  }
  for (const path of new Set([...Object.keys(profileFolders), ...Object.keys(folders)])) {
    if (JSON.stringify(profileFolders[path]) === JSON.stringify(folders[path])) continue;
    before.folders[path] = profileFolders[path] ?? null;
    after.folders[path] = folders[path] ?? null;
  }
  data.setProfiles(next);
  groupGateways = gateways;
  profileFolders = folders;
  return { before, after };
}
function organizeProfiles(changes: Arrangement, expected?: Arrangement): OrganizationChange {
  const find = (id: string) => data.profiles.find((p) => p.id === id);
  const before = changes.profiles.map((c) => {
    const p = find(c.id);
    if (!p) throw new Error("Profile was removed");
    return organizationOf(p);
  });
  const same =
    (expected?.profiles ?? []).every((old) => {
      const p = find(old.id);
      return !!p && (p.group ?? null) === (old.group ?? null) && (p.sortOrder ?? null) === (old.sortOrder ?? null);
    }) &&
    Object.entries(expected?.gateways ?? {}).every(([g, id]) => (groupGateways[g] ?? null) === id) &&
    Object.entries(expected?.folders ?? {}).every(([path, f]) => JSON.stringify(profileFolders[path] ?? null) === JSON.stringify(f));
  if (!same) throw new Error("Organization changed since this action");
  const next = data.profiles.map((p) => ({ ...p, ...changes.profiles.find((c) => c.id === p.id) }));
  const folders = withChanges(profileFolders, changes.folders);
  const saved = saveOrganization(next, withChanges(gatewaysFor(next, folders), changes.gateways), folders);
  return { before: { profiles: before, ...saved.before }, after: { profiles: changes.profiles, ...saved.after } };
}
function renameGroup(from: string, to: string): OrganizationChange {
  const intoItself = within(to, from);
  const renamed = (name?: string) => {
    const inside = pathParts(name).slice(pathParts(from).length);
    return within(name, from) && (!inside.length || !intoItself) ? [to, ...inside].join("/") : undefined;
  };
  const moved = data.profiles.filter((p) => renamed(p.group));
  if (!moved.length) throw new Error(`The group ${from} has no servers any more`);
  const next = data.profiles.map((p) => ({ ...p, group: renamed(p.group) ?? p.group }));
  const folders = intoItself
    ? profileFolders
    : {
        ...Object.fromEntries(Object.entries(profileFolders).flatMap(([path, f]) => (within(path, from) ? [[renamed(path)!, f]] : []))),
        ...Object.fromEntries(Object.entries(profileFolders).filter(([path]) => !within(path, from))),
      };
  const staying = data.profiles.some((p) => within(p.group, from) && !renamed(p.group)) || (intoItself && exists([], profileFolders, from));
  const gateways = Object.fromEntries(Object.entries(gatewaysFor(next, folders)).filter(([g]) => staying || !renamed(g)));
  for (const [g, id] of Object.entries(groupGateways)) {
    const name = exists(data.profiles, profileFolders, g) ? renamed(g) : undefined;
    if (name) gateways[name] ??= id;
  }
  const used = closestGateway(groupGateways, from);
  if (used && !closestGateway(gateways, to)) gateways[to] = used;
  const saved = saveOrganization(next, gateways, folders);
  return {
    before: { profiles: moved.map(organizationOf), ...saved.before },
    after: { profiles: moved.map((p) => ({ ...organizationOf(p), group: renamed(p.group) })), ...saved.after },
  };
}

// Settings › Storage demo sizes. Clearing zeroes one until the page reloads.
const mockCaches: Record<string, { bytes: number; items: number }> = {
  thumbnails: { bytes: 48_734_208, items: 1_204 },
  transferResume: { bytes: 734_003_200, items: 2 },
  editCopies: { bytes: 2_621_440, items: 3 },
};

// Demo Access forwards. postgres and admin start listening; redis reports a
// port conflict so the rail can show that state.
const cfForwardRunning = new Set<string>(["p-cf\0postgres", "p-cf\0admin"]);
const cfForwardErrors: Record<string, string> = {
  "p-cf\0redis": "local port 6379 is already in use",
};

function cfForwardRows() {
  const profile = data.profiles.find((p) => p.id === "p-cf");
  return (profile?.cfForwards ?? []).map((f) => {
    const key = `p-cf\0${f.name}`;
    return {
      profileId: "p-cf",
      profileName: profile?.name ?? "edge-access",
      name: f.name,
      hostname: f.hostname ?? "",
      localPort: f.localPort,
      web: !!f.web,
      running: cfForwardRunning.has(key),
      error: cfForwardErrors[key],
    };
  });
}

export async function invoke<T = unknown>(cmd: string, args: Args = {}): Promise<T> {
  const out = await dispatch(cmd, args);
  return out as T;
}

async function dispatch(cmd: string, a: Args): Promise<unknown> {
  // Server view (Plan 30) lives in its own module.
  if (cmd.startsWith("sysmon_")) return sysmon.handle(cmd, a) ?? null;
  // Docker manager and live logs (Plan 31) too.
  if (cmd.startsWith("docker_") || cmd === "follow_stop") return docker.handle(cmd, a) ?? null;
  // The CLIs page (Plan 35), and tool_* for the CLIs it adds.
  if (clis.COMMANDS.has(cmd) || (cmd.startsWith("tool_") && clis.ownsTool(a.id))) return clis.handle(cmd, a) ?? null;
  // Password managers and SSH agents (Plan 33).
  if (passwords.COMMANDS.has(cmd)) return passwords.handle(cmd, a) ?? null;
  switch (cmd) {
    case "app_release_notes_since": {
      // Plan 32: a JSON list in sessionStorage stands in for GitHub; none = offline.
      const list = sessionStorage.getItem("faro-mock-releases");
      if (!list) throw { message: "Couldn't reach GitHub.", detail: "mock offline" };
      return JSON.parse(list);
    }
    case "app_update_release": {
      const w = window as any;
      if (w.__mockReleaseError) throw w.__mockReleaseError;
      return w.__mockRelease ?? { version: "1.3.49", currentVersion: "1.3.43", notes: "Fixes and improvements.",
        newer: true, url: "https://github.com/jhd3197/Faro/releases/tag/v1.3.49" };
    }
    // ---- profiles ----
    case "folder_sync_conflicts": return [];
    case "folder_sync_resolve": return null;
    case "folder_sync_compare": return { local: "", remote: "" };
    case "credential_providers": return ["1password", "bitwarden"];
    case "group_gateways": return { ...groupGateways };
    case "profile_folders": return structuredClone(profileFolders);
    case "set_group_gateway": { if (a.gateway) groupGateways[a.group] = a.gateway; else delete groupGateways[a.group]; return null; }
    case "organize_profiles": return organizeProfiles(a.changes, a.expected);
    case "rename_group": return renameGroup(a.from, a.to.trim());
    case "list_profiles":
      // A fresh install (Plan 32 harness) has no saved connections yet.
      if (sessionStorage.getItem("faro-mock-fresh") === "1") return [];
      return data.profiles;
    case "save_profile": {
      const p = a.profile;
      const i = data.profiles.findIndex((x) => x.id === p.id);
      data.setProfiles(
        i >= 0
          ? data.profiles.map((x) => (x.id === p.id ? p : x))
          : [...data.profiles, p]
      );
      return null;
    }
    case "delete_profile":
      saveOrganization(data.profiles.filter((x) => x.id !== a.id), groupGateways, profileFolders);
      return null;
    case "reorder_profiles": {
      const order = a.ids as string[];
      data.setProfiles(
        data.profiles.map((p) => {
          const i = order.indexOf(p.id);
          return i >= 0 ? { ...p, sortOrder: i } : p;
        })
      );
      return null;
    }

    // ---- settings + credentials (Plan 12) ----
    case "settings_get_all":
      return JSON.parse(sessionStorage.getItem("faro-mock-discovery") ?? DEMO_SETTINGS);
    case "settings_get":
      return workspaceRows.get(String(a.key)) ?? null;
    case "terminal_persist_list":
      return persistedSessions;
    case "terminal_persist_kill":
      terminalCalls.push({ cmd, args: { ...a } });
      persistedSessions = persistedSessions.filter((s) => s.name !== a.name);
      return null;
    case "settings_set": {
      if (String(a.key).startsWith("terminalWorkspace:")) workspaceRows.set(String(a.key), String(a.value));
      // Rows the demo keeps across reloads (in this tab): discovery state and
      // the restored-session/window rows the restore test reads back.
      if (String(a.key).startsWith("discovery") || ["sessionSnapshot", "windowBackground", "palette.recent", "layout.panels"].includes(String(a.key))) {
        const settings = JSON.parse(sessionStorage.getItem("faro-mock-discovery") ?? DEMO_SETTINGS);
        settings[a.key] = a.value;
        sessionStorage.setItem("faro-mock-discovery", JSON.stringify(settings));
      }
      return null;
    }
    case "settings_delete":
      workspaceRows.delete(String(a.key));
      return null;
    case "settings_set_all":
    case "set_api_key":
      return null;
    // `faro-mock-passwords` plays a computer without a keychain.
    case "profile_password_storage":
      return JSON.parse(sessionStorage.getItem("faro-mock-passwords") ?? '{"keychain":true,"exposed":[]}');
    case "remove_exposed_passwords":
      sessionStorage.setItem("faro-mock-passwords", '{"keychain":false,"exposed":[]}');
      return null;
    case "profile_keychain_warnings":
      return [];
    case "api_key_status":
      return false;
    case "oauth_builtin_apps":
      return { dropbox: false, onedrive: false, gdrive: false, box: false };
    case "dropbox_authorize":
    case "onedrive_authorize":
    case "gdrive_authorize":
    case "box_authorize":
      if (!a.clientId) {
        throw "this Faro build has no built-in app for this provider";
      }
      return { accountLabel: "demo@example.com" };

    // ---- sessions ----
    case "connect":
      // Test hooks (Plan 12 Phase 3): sentinel ids reject like a migrated
      // command — a structured {kind, message} error, exactly as Tauri delivers
      // one. Drives scripts/verify-errors.mjs.
      // A host named for the failure, so quick connect (which mints its own
      // profile id) can be driven into it too.
      if (data.profiles.find((p) => p.id === a.profileId)?.host === "auth-fail.test")
        throw { kind: "auth", message: "Authentication failed: no key was accepted" };
      if (a.profileId === "__auth_fail__")
        throw { kind: "auth", message: "Authentication failed for user demo" };
      if (a.profileId === "__net_fail__")
        throw { kind: "network", message: "Connection refused (os error 111)" };
      if (a.profileId === "__str_fail__")
        throw "legacy string error: something broke"; // un-migrated command shape
      {
        // Issue #86 test hooks for Cloudflare profiles: `window.__cfConnect`
        // = "hostkey" asks about an unknown host key first; "refused" fails
        // the way ssh_cert words a certificate the server turned down.
        const w = window as unknown as { __cfConnect?: string; __hostAnswer?: (d: string) => void };
        const p = data.profiles.find((x) => x.id === a.profileId);
        if (p?.proxyCommand?.kind === "cloudflare" && w.__cfConnect) {
          await new Promise((r) => setTimeout(r, 400));
          if (w.__cfConnect === "hostkey") {
            const decision = await new Promise<string>((resolve) => {
              w.__hostAnswer = resolve;
              emit("host://prompt", {
                requestId: "mock-host",
                host: p.proxyCommand?.hostname || p.host,
                port: p.port,
                keyType: "ssh-ed25519",
                fingerprint: "SHA256:k3Vq0Yb1u9mN2xR7pLzW4eTjH8sQdFcA6oIvGy5BnKs",
                kind: "unknown",
              });
            });
            if (decision === "reject") throw { kind: "other", message: "Host key rejected" };
          }
          if (w.__cfConnect === "refused")
            throw {
              kind: "auth",
              message: `Cloudflare issued a certificate for \`jane.doe\`, but the server refused it for user \`${p.username}\`.`,
            };
        }
      }
      return data.openSession(a.profileId);
    case "disconnect":
      data.closeSession(a.sessionId);
      return null;
    case "respond_to_host_prompt":
      (window as unknown as { __hostAnswer?: (d: string) => void }).__hostAnswer?.(String(a.decision));
      return null;

    // ---- files ----
    case "list_directory":
      return vfs.list(a.sessionId, a.path);
    case "browse_directory":
      // window.__listDelay (ms) slows listings so the deferred skeleton shows.
      { const ms = Number((window as unknown as { __listDelay?: number }).__listDelay) || 0; if (ms) await new Promise((r) => setTimeout(r, ms)); }
      return { entries: vfs.list(a.sessionId, a.path), skippedEntries: 0 };
    case "resolve_path":
      // Mock paths are already absolute; a relative root resolves to "/".
      return "/";
    case "capabilities":
      return data.capabilities(a.sessionId);
    case "read_file_preview":
      throw new Error("no preview in demo mode");
    case "read_file_head":
      return btoa(
        Array.from({ length: 40 }, (_, i) =>
          `22:41:${String(i).padStart(2, "0")}  step ${i + 1} ok`
        ).join(String.fromCharCode(10))
      );
    case "preview_thumbnail":
      // A valid 8×8 RGBA PNG so the mock harness can exercise the remote-preview
      // UI (toggle → thumbnail render → downscale) without a real backend.
      return "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAANElEQVR42n3EQQEAEAAEwY0jhBDe3kIIIYQQQmjFJdjHDKXfZ6jJ0JJhJMNMhpUMOxlOMh/OWKPBK+ZUdQAAAABJRU5ErkJggg==";
    case "cache_usage":
      return Object.entries(mockCaches).map(([id, c]) => ({ id, ...c }));
    case "cache_clear": {
      const c = mockCaches[String(a.id)];
      if (!c) throw new Error(`unknown cache ${a.id}`);
      c.bytes = 0;
      c.items = 0;
      return { id: a.id, ...c };
    }
    case "rename_path":
      // The mock rename already refuses a taken name, so noReplace is the same.
      return vfs.rename(a.sessionId, a.from, a.to), null;
    case "delete_path":
      return vfs.remove(a.sessionId, a.path, a.recursive !== false), null;
    case "trash_paths":
      if (a.sessionId !== "local") throw { kind: "unsupported", message: "Only files on this computer can go to the trash" };
      return vfs.trash(a.sessionId, a.paths);
    case "restore_trashed":
      return vfs.restore(a.tokens);
    case "create_directory":
      return vfs.mkdir(a.sessionId, a.path), null;
    case "duplicate_path":
      return vfs.duplicate(a.sessionId, a.path);
    case "copy_path":
      return vfs.copy(a.sessionId, a.from, a.to), null;
    case "chmod_path":
      return null;
    case "start_archive_download":
      return "t-archive";

    // ---- terminal ----
    case "open_terminal": {
      const id = `term-${++terminalCounter}`;
      shells.set(id, { line: "", cwd: "/var/www/api" });
      terminalCalls.push({ cmd, args: { ...a, terminalId: id } });
      // Push the canned transcript once the xterm is listening.
      emit("terminal://data", { terminalId: id, data: data.TERMINAL_TRANSCRIPT });
      return id;
    }
    case "terminal_write": {
      terminalCalls.push({ cmd, args: { ...a } });
      // Echo keystrokes and redraw a realistic prompt for simple cd commands.
      const shell = shells.get(a.terminalId);
      if (!shell) return null;
      let out = "";
      for (const ch of String(a.data)) {
        if (ch === "\r" || ch === "\n") {
          const cd = /^cd (?:-- )?(.+)$/.exec(shell.line);
          if (cd) {
            const path = cd[1].replace(/^'|'$/g, "").replaceAll("'\\''", "'");
            const parts = path.startsWith("/") ? [] : shell.cwd.split("/").filter(Boolean);
            for (const segment of path.split("/")) {
              if (segment === "..") parts.pop();
              else if (segment && segment !== ".") parts.push(segment);
            }
            shell.cwd = "/" + parts.join("/");
          }
          shell.line = "";
          out += "\r\n" + data.terminalPrompt(shell.cwd);
        } else if (ch === "\x7f") {
          shell.line = shell.line.slice(0, -1);
          out += "\b \b";
        } else if (ch >= " " || ch === "\t") {
          shell.line += ch;
          out += ch;
        }
      }
      emit("terminal://data", { terminalId: a.terminalId, data: out });
      return null;
    }
    case "terminal_paste_image":
      terminalCalls.push({ cmd, args: { ...a, data: `${String(a.data).length} chars` } });
      return a.sessionId === "local"
        ? "C:\\Users\\demo\\AppData\\Local\\Temp\\faro-pastes\\paste 1.png"
        : `/home/deploy/.cache/faro/pastes/paste-1.${a.ext}`;
    case "editor_read": {
      const file = editorFile(String(a.path));
      if (file.text.includes("\u0000")) throw { kind: "unsupported", message: "This looks like a binary file, so it can't be edited as text." };
      return { text: file.text, stamp: { ...file.stamp } };
    }
    case "editor_write": {
      const file = editorFile(String(a.path));
      const exp = a.expected;
      if (!a.force && exp && (exp.size !== file.stamp.size || exp.modified !== file.stamp.modified)) {
        throw { kind: "conflict", message: "The file changed since you opened it." };
      }
      setEditorFile(String(a.path), String(a.text));
      editorWrites.push({ path: String(a.path), text: String(a.text), force: !!a.force });
      return { ...editorFile(String(a.path)).stamp };
    }
    case "read_image_file":
      // A 2×1 PNG: one red pixel, one blue.
      return "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8Dwn4GBgQEADQEB/4o5HXMAAAAASUVORK5CYII=";
    case "transfer_set_tar_folders":
    case "write_base64_file":
    case "write_text_file":
      return null;
    case "list_open_sessions":
      return [];
    case "list_local_agents":
      return [
        { id: "claude", name: "Claude Code", installed: true, path: "claude.exe", installUrl: "https://docs.claude.com/en/docs/claude-code/setup" },
        { id: "codex", name: "Codex CLI", installed: true, path: "codex.exe", installUrl: "https://developers.openai.com/codex/cli" },
        { id: "gemini", name: "Gemini CLI", installed: false, installUrl: "https://github.com/google-gemini/gemini-cli" },
        { id: "kimi", name: "Kimi Code", installed: false, installUrl: "https://moonshotai.github.io/kimi-code/" },
      ];
    case "local_agent_help":
      // Codex here is a version without web search, so its chip is hidden.
      return a.agent === "codex"
        ? "--dangerously-bypass-approvals-and-sandbox --approve-for-me --ask-for-approval --sandbox --no-alt-screen"
        : "";
    case "list_local_shells":
      return [
        { id: "pwsh", name: "PowerShell", program: "pwsh.exe", args: ["-NoLogo"] },
        { id: "cmd", name: "Command Prompt", program: "cmd.exe", args: [] },
        { id: "wsl:Ubuntu", name: "Ubuntu (WSL)", program: "wsl.exe", args: ["-d", "Ubuntu"] },
      ];
    case "terminal_resize":
      return null;
    case "close_terminal":
      shells.delete(a.terminalId);
      terminalCalls.push({ cmd, args: { ...a } });
      return null;

    // ---- snippets (Plan 11 Phase 4) ----
    case "snippet_list":
      return snippets;
    case "snippet_save": {
      const s = a.snippet;
      const i = snippets.findIndex((x) => x.id === s.id);
      snippets = i >= 0 ? snippets.map((x) => (x.id === s.id ? s : x)) : [...snippets, s];
      return snippets;
    }
    case "snippet_delete":
      snippets = snippets.filter((x) => x.id !== a.id);
      return snippets;
    case "snippet_run": {
      snippets = snippets.map((x) =>
        x.id === a.id ? { ...x, useCount: x.useCount + 1 } : x
      );
      return snippets;
    }

    // ---- transfers ----
    case "list_transfers":
      return transfers.listTransfers();
    case "transfer_forget_finished":
      return;
    case "start_download": {
      const dir = a.remotePath.replace(/\/[^/]*$/, "") || "/";
      const name = a.remotePath.split("/").pop();
      const size = data.listDir(a.sessionId, dir).find((e) => e.name === name)?.size;
      return transfers.start("download", a.remotePath, a.localDir, size, data.profileOf(a.sessionId), (p, n) => vfs.land("local", p, n));
    }
    case "start_upload":
      return transfers.start("upload", a.localPath, a.remoteDir, undefined, data.profileOf(a.sessionId), (p, n) => vfs.land(a.sessionId, p, n));
    case "inspect_upload_paths":
      // What an upload would send: one entry per picked path (a name with an
      // extension is a file, anything else a folder).
      return (a.paths as string[]).map((p) => {
        const dir = !/\.[^\\/.]+$/.test(p);
        return { path: p, kind: dir ? "directory" : "file", files: dir ? 0 : 1, directories: dir ? 1 : 0, directoryPaths: [], fingerprint: `mock:${p}`, size: dir ? 0 : transfers.sizeOf(p) };
      });
    case "start_archive":
      return "t-new";
    case "start_directory_download":
    case "start_directory_upload":
      return ["t-new"];
    case "cancel_transfer":
      return null;

    // ---- transfer queue (Plan 17) ----
    case "transfer_pause":
    case "transfer_resume":
    case "transfer_retry":
    case "transfer_move":
    case "transfer_pause_all":
    case "transfer_resume_all":
    case "transfer_set_concurrency":
    case "transfer_set_throttle":
    case "transfer_set_delta_sync":
    case "transfer_set_segments":
    case "transfer_set_verify":
      transfers.handle(cmd, a);
      return null;
    case "transfer_queue_state":
      return transfers.queueState();

    // ---- importers ----
    case "importer_default_paths":
      return sessionStorage.getItem("faro-mock-found") === "1"
        ? { openssh: "C:\\Users\\demo\\.ssh\\config", filezilla: "C:\\Users\\demo\\AppData\\Roaming\\FileZilla\\sitemanager.xml", putty: "HKCU\\Software\\SimonTatham\\PuTTY\\Sessions", opensshExists: true, filezillaExists: true }
        : { openssh: "~/.ssh/config", filezilla: null, putty: null, opensshExists: true, filezillaExists: false };
    case "import_openssh":
    case "import_filezilla":
    case "import_putty": {
      if (sessionStorage.getItem("faro-mock-found") !== "1") return [];
      const hosts: Record<string, string[]> = {
        import_openssh: ["web-1", "web-2", "db-primary", "bastion", "staging", "build-runner", "grafana", "backup-nas"],
        import_filezilla: ["shared-host", "client-ftp", "old-cpanel"],
        import_putty: [],
      };
      return hosts[cmd].map((name, i) => ({ previewId: `${cmd}-${i}`, name, protocol: cmd === "import_filezilla" ? "ftp" : "sftp",
        host: `${name}.example.net`, port: cmd === "import_filezilla" ? 21 : 22, username: "deploy" }));
    }
    case "save_imported_profiles": {
      // Previews that carry a whole connection (`.faro`, CLI discovery) are
      // stored, so the rail and the CLIs page show them; a Replace updates
      // the connection it points at. Others stay a no-op as before.
      const saved: { id: string; name: string; needs: string[] }[] = [];
      let next = [...data.profiles];
      for (const p of (a.previews ?? []) as any[]) {
        if (!p.profile) continue;
        if (p.conflict && p.resolution === "skip") continue;
        const replace = p.conflict && p.resolution === "replace";
        const id = replace ? p.conflict.id : `p-imp-${Date.now()}-${saved.length}`;
        const profile = { ...p.profile, id, name: p.name };
        next = replace ? next.map((x) => (x.id === id ? { ...x, host: profile.host, cliSource: profile.cliSource } : x)) : [...next, profile];
        saved.push({ id, name: p.name, needs: mockNeeds(profile) });
      }
      data.setProfiles(next);
      return saved;
    }
    case "connection_needs": {
      const ids = (a.ids ?? []) as string[];
      return Object.fromEntries(data.profiles.filter((p) => ids.includes(p.id)).map((p) => [p.id, mockNeeds(p)]));
    }
    case "cf_account_status":
      return { connected: false, choices: [], permissions: [] };
    case "cf_forwards_status":
      return cfForwardRows();
    case "cf_forward_start": {
      const row = cfForwardRows().find((r) => r.profileId === a.profileId && r.name === a.name);
      if (row?.name === "redis") {
        cfForwardErrors[`${a.profileId}\0${a.name}`] = "local port 6379 is already in use";
        throw new Error("local port 6379 is already in use");
      }
      if (row) cfForwardRunning.add(`${a.profileId}\0${a.name}`);
      delete cfForwardErrors[`${a.profileId}\0${a.name}`];
      return row ? { ...row, running: true, error: undefined } : null;
    }
    case "cf_forward_stop":
      cfForwardRunning.delete(`${a.profileId}\0${a.name}`);
      return null;
    case "cf_forward_open":
      (window as unknown as { __cfOpened?: string }).__cfOpened = `http://127.0.0.1:${
        cfForwardRows().find((r) => r.profileId === a.profileId && r.name === a.name)?.localPort ?? 0
      }/`;
      cfForwardRunning.add(`${a.profileId}\0${a.name}`);
      return null;
    case "cloudflared_status":
    case "cloudflared_check":
      return {
        source: "path",
        path: "/usr/bin/cloudflared",
        version: "2026.1.0",
        latest: "2026.1.0",
        updateAvailable: false,
      };
    case "agent_host_status":
    case "agent_host_set_enabled":
    case "agent_host_open_pairing":
    case "agent_host_close_pairing":
    case "agent_host_set_policy":
    case "agent_host_revoke_peer":
      return {
        enabled: true,
        running: true,
        port: 8722,
        hostname: "this-computer",
        os: "linux",
        fingerprint: "SHA256:demo",
        allowExec: false,
        allowWrite: false,
        peers: [],
        pairing: null,
      };
    case "cf_account_hostnames":
      return [
        {
          hostname: "ssh.edge.example.com",
          label: "tunnel edge",
          tunnelId: "tun_edge",
          tunnelStatus: "healthy",
          connectorLastSeen: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
          connectorVersion: "2026.8.2",
          appId: "app_edge",
        },
      ];
    case "cf_account_zones":
      return [];
    case "cf_access_login":
      // The browser round-trip: a moment, then signed in.
      await new Promise((r) => setTimeout(r, 1200));
      (window as unknown as { __cfAccess?: string }).__cfAccess = "loggedIn";
      return { hostname: a.hostname, state: "loggedIn", identity: "jane.doe@example.com", expiresAt: Math.floor(Date.now() / 1000) + 18 * 3600 };
    case "cf_access_status": {
      // `window.__cfAccess` picks the state for screenshots (default: signed in).
      const state = (window as unknown as { __cfAccess?: string }).__cfAccess ?? "loggedIn";
      return state === "loggedIn"
        ? { hostname: a.hostname, state, identity: "jane.doe@example.com", expiresAt: Math.floor(Date.now() / 1000) + 18 * 3600 }
        : { hostname: a.hostname, state };
    }
    case "import_faro_file":
      // A canned team file: one duplicate of a demo server, one that needs a key.
      return {
        encrypted: false,
        secrets: false,
        previews: [
          { previewId: "f1", name: "Bastion", protocol: "sftp", host: "bastion.demo.dev", port: 22, username: "ops", note: "group: Prod" },
          { previewId: "f2", name: "App server", protocol: "sftp", host: "app.internal", port: 22, username: "deploy", identityFile: "~/.ssh/team_ed25519", needs: ["key"], jumpPreviewId: "f1", jumpName: "Bastion", note: "group: Prod" },
        ],
      };
    case "export_connections":
      return { connections: (a.ids as string[] | undefined)?.length ?? 0, addedJumps: [], skipped: [] };

    // ---- access grants (faro://grant) ----
    // A canned two-server manifest so the consent dialog renders end-to-end
    // in the demo; accepting "imports" them into a rail group.
    case "fetch_grant_manifest":
      return {
        version: 1,
        issuer: "ServerKit · panel.demo.dev",
        name: "Client X — 2 servers",
        group: "Agency / Client X",
        expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
        auth: { type: "key-install" },
        connections: [
          {
            name: "web-1",
            protocol: "sftp",
            host: "10.0.0.11",
            port: 22,
            username: "deploy",
            path: "/var/www",
            jump: { host: "bastion.demo.dev", port: 22, username: "faro-grant" },
          },
          {
            name: "db-1",
            protocol: "sftp",
            host: "10.0.0.12",
            port: 22,
            username: "deploy",
          },
        ],
      };
    case "accept_grant": {
      const manifest = a.manifest;
      const imported = (manifest?.connections ?? []).map(
        (c: any, i: number) => ({
          id: `grant-${i}`,
          name: c.name || c.host,
          protocol: "sftp",
          host: c.host,
          port: c.port ?? 22,
          username: c.username,
          auth: { kind: "keyref", keyRef: `grant-key:grant-${i}` },
          defaultRemotePath: c.path,
          group: manifest?.group ?? manifest?.issuer,
          jumpHost: c.jump?.host,
          jumpPort: c.jump?.port,
          jumpUsername: c.jump?.username,
        })
      );
      data.setProfiles([...data.profiles, ...imported]);
      return {
        group: manifest?.group ?? "Grants",
        imported,
        failed: [],
        fingerprint: "SHA256:mockmockmockmockmockmockmockmockmockmockmo",
        pendingApproval: false,
      };
    }

    // ---- sync ----
    case "diagnose_connection": {
      // `window.__diag = "auth"` makes the check fail at sign-in (screenshots).
      const diag = (window as unknown as { __diag?: string }).__diag;
      await new Promise((r) => setTimeout(r, diag ? 900 : 0));
      // `"long"`: a multi-line failure, for the Show more toggle.
      if (diag === "long")
        return {
          ok: false,
          steps: [
            {
              label: "Destination connection and sign-in",
              ok: false,
              detail:
                "ssh: handshake failed: no matching host key type found. Their offer: ssh-rsa,ssh-dss\n" +
                "Tried: C:\\Users\\demo\\.ssh\\id_ed25519, C:\\Users\\demo\\.ssh\\id_rsa, agent (2 keys)\n" +
                "Server said: Permission denied (publickey,password).\n" +
                "The server only offers legacy host key types. Enable ssh-rsa for this host in the connection's Advanced settings, or update the server's sshd_config.",
              elapsedMs: 1412,
            },
          ],
        };
      if (diag === "auth")
        return {
          ok: false,
          steps: [
            { label: "Gateway configuration", ok: true, detail: "Passed", elapsedMs: 0 },
            { label: "First-hop DNS", ok: true, detail: "Passed", elapsedMs: 18 },
            { label: "First-hop TCP", ok: true, detail: "Passed", elapsedMs: 64 },
            {
              label: "Destination connection and sign-in",
              ok: false,
              detail: "Sign-in failed. Check the username, credential source, key, and any required second factor.",
              elapsedMs: 1412,
            },
          ],
        };
      return { ok: true, steps: [{ label: "Destination connection and sign-in", ok: true, detail: "Passed", elapsedMs: 120 }, { label: "Starting folder access", ok: true, detail: "Passed", elapsedMs: 40 }] };
    }
    case "sync_plan":
      return data.syncPlan(a.localPath, a.remotePath);
    case "sync_recovery_list":
      return [];
    case "sync_recovery_restore":
      return `${a.root}/${a.entry.relative}`;
    case "sync_execute":
      return ["t-sync"];

    // ---- continuous folder sync ----
    // The backend returns the full pair list from every mutation; mirror that
    // with an empty list so the status-bar pill and Sync settings render. (An
    // unhandled command would resolve to null and crash StatusBar's `.filter`.)
    case "foldersync_list":
    case "foldersync_upsert":
    case "foldersync_remove":
    case "foldersync_set_enabled":
    case "foldersync_sync_now":
      return [];

    // ---- disk usage ----
    // The scan finishes instantly with a canned tree: diskScanStart returns an
    // id, and the store immediately reads diskScanTree, which reports "done".
    case "diskscan_start":
      return "scan-1";
    case "diskscan_tree":
      return data.diskScanSnapshot;
    case "diskscan_cancel":
    case "diskscan_forget":
      return null;

    // ---- edit-in-place ----
    case "start_edit":
      return {
        editId: "e1",
        sessionId: a.sessionId,
        remotePath: a.remotePath,
        localTempPath: "C:\\Users\\demo\\AppData\\Local\\Temp\\faro-edits\\server.js",
      };
    case "retry_edit":
    case "stop_edit":
      return null;

    // ---- agent bridge ----
    case "bridge_status":
    case "bridge_start":
    case "bridge_stop":
    case "bridge_set_enabled":
    case "bridge_set_policy":
    case "bridge_register_mcp":
      return data.bridgeStatus;
    case "bridge_set_port": {
      const st = data.bridgeStatus;
      st.configuredPort = a.port as number;
      // Running bridge picks the new port up immediately (a real restart).
      if (st.running) {
        st.port = a.port as number;
        st.url = `http://127.0.0.1:${a.port}`;
      }
      return { ...st };
    }
    case "bridge_regenerate_token": {
      const st = data.bridgeStatus;
      st.token = `demo-${Math.random().toString(16).slice(2, 10)}`;
      return { ...st };
    }
    case "bridge_set_session_access": {
      const st = data.bridgeStatus;
      const rest = st.enabledSessions.filter((s) => s !== a.sessionId);
      st.enabledSessions = a.enabled ? [...rest, a.sessionId] : rest;
      return { ...st };
    }
    case "bridge_set_profile_access": {
      const st = data.bridgeStatus;
      const acc = a.access as import("@/lib/types").ProfileAccess;
      const on = [acc.read, acc.write, acc.exec].some((l) => l !== "off");
      if (on) st.profileAccess[a.profileId] = acc;
      else delete st.profileAccess[a.profileId];
      st.enabledProfiles = on
        ? Array.from(new Set([...st.enabledProfiles, a.profileId]))
        : st.enabledProfiles.filter((id) => id !== a.profileId);
      return { ...st };
    }
    case "bridge_activity":
      return data.bridgeActivity;
    case "bridge_clear_activity":
      return null;
    case "bridge_list_commands":
    case "bridge_save_command":
    case "bridge_delete_command":
      return data.savedCommands;
    case "bridge_set_active_session":
      return null;
    case "export_agent_log":
      return "C:\\Users\\demo\\Downloads\\faro-agent-console.txt";


    // ---- one-click PATH install (Plan 16 Phase 4) ----
    case "path_status":
      return pathStatus();
    case "path_add":
      pathManaged = true;
      return { ...pathStatus(), detail: "Added to your account's PATH." };
    case "path_remove":
      pathManaged = false;
      return { ...pathStatus(), detail: "Removed from your account's PATH." };

    // Plan 34 — Copy to…, index/tags, rules, mounts. Lists start empty; the
    // mock build has no on-demand provider, so mounts stay unsupported.
    case "copyto_jobs":
    case "index_roots":
    case "index_search":
    case "rules_list":
    case "rules_save":
    case "rules_delete":
    case "rules_test":
    case "rules_plan_in_place":
    case "virtualfs_mounts":
    case "virtualfs_mount_save":
    case "virtualfs_mount_remove":
    case "virtualfs_mount_set_enabled":
    case "virtualfs_status":
    case "tags_get":
      return [];
    case "virtualfs_supported":
      return false;
    case "index_facets":
      return { cameras: [], tags: [], files: 0 };
    case "rules_views":
      return {};

    default:
      return null;
  }
}
