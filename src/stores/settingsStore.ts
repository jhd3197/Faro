import { create } from "zustand";
import { ipc } from "@/lib/ipc";
import type { UiLanguage } from "@/lib/i18n";
import type { RailSort } from "@/lib/railOps";
import { DEFAULT_HIGHLIGHT_RULES, type HighlightRule } from "@/lib/terminalHighlight";

export type OverwritePolicy = "overwrite" | "skip" | "rename";
export type SortField = "name" | "size" | "modified";
export type SortDirection = "asc" | "desc";
export type PaneViewMode = "list" | "details" | "grid";
export type PaneDensity = "comfortable" | "compact";
// Remote image previews are opt-in (default off) because a preview means a
// download; local previews are always on and unaffected by this. See Plan 13.
export type RemoteImagePreviews = "off" | "on";
// "single" = one server-focused pane (default); "dual" = local + remote panes.
export type BrowserLayout = "single" | "dual";
/** Title-bar window-control style: Windows (right, flush), macOS (traffic lights, left), Linux (right, rounded). */
export type FrameStyle = "windows" | "macos" | "linux";
export type AppTheme =
  | "dark"
  | "light"
  | "tokyo"
  | "nord"
  | "dracula"
  | "catppuccin"
  | "gruvbox"
  | "solarized"
  | "onedark"
  | "rosepine"
  | "everforest"
  | "github-light"
  | "monokai"
  | "ayu"
  | "palenight"
  | "github-dark";

// `neutral: true` marks the two plain light/dark palettes — they're surfaced as
// the Light/Dark "mode" toggle in Settings, not as named colors. `dark` drives
// which mode tile lights up. Everything else is a named color palette.
export interface ThemeMeta {
  value: AppTheme;
  label: string;
  swatch: string;
  dark: boolean;
  neutral?: boolean;
}

export const APP_THEMES: ThemeMeta[] = [
  { value: "dark", label: "Dark", swatch: "rgb(139 127 246)", dark: true, neutral: true },
  { value: "light", label: "Light", swatch: "rgb(99 88 220)", dark: false, neutral: true },
  { value: "tokyo", label: "Tokyo Night", swatch: "rgb(122 162 247)", dark: true },
  { value: "nord", label: "Nord", swatch: "rgb(136 192 208)", dark: true },
  { value: "dracula", label: "Dracula", swatch: "rgb(189 147 249)", dark: true },
  { value: "catppuccin", label: "Catppuccin", swatch: "rgb(203 166 247)", dark: true },
  { value: "gruvbox", label: "Gruvbox", swatch: "rgb(254 128 25)", dark: true },
  { value: "solarized", label: "Solarized", swatch: "rgb(38 139 210)", dark: true },
  { value: "onedark", label: "One Dark", swatch: "rgb(97 175 239)", dark: true },
  { value: "rosepine", label: "Rosé Pine", swatch: "rgb(196 167 231)", dark: true },
  { value: "everforest", label: "Everforest", swatch: "rgb(167 192 128)", dark: true },
  { value: "monokai", label: "Monokai", swatch: "rgb(249 38 114)", dark: true },
  { value: "ayu", label: "Ayu Mirage", swatch: "rgb(255 167 89)", dark: true },
  { value: "palenight", label: "Palenight", swatch: "rgb(130 170 255)", dark: true },
  { value: "github-dark", label: "GitHub Dark", swatch: "rgb(47 129 247)", dark: true },
  { value: "github-light", label: "GitHub Light", swatch: "rgb(9 105 218)", dark: false },
];

/** Named color palettes (everything except the plain Light/Dark neutrals). */
export const COLOR_THEMES = APP_THEMES.filter((t) => !t.neutral);
/** Themes offered for the light and dark slots of the appearance mode. */
export const LIGHT_THEMES = APP_THEMES.filter((t) => !t.dark);
export const DARK_THEMES = APP_THEMES.filter((t) => t.dark);

/** Light, dark, or follow the OS. Each side has its own theme pick. */
export type ThemeMode = "light" | "dark" | "system";

export function isAppTheme(v: unknown): v is AppTheme {
  return typeof v === "string" && APP_THEMES.some((t) => t.value === v);
}

export function themeIsDark(t: AppTheme): boolean {
  return APP_THEMES.find((m) => m.value === t)?.dark ?? true;
}

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Whether the OS asks for dark. Dark when it can't be read. */
export function systemPrefersDark(): boolean {
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia(DARK_QUERY).matches;
    }
  } catch {
    // ignore
  }
  return true;
}

/** The theme actually painted for a mode and its two picks. */
export function resolveTheme(
  mode: ThemeMode,
  light: AppTheme,
  dark: AppTheme,
  systemDark: boolean = systemPrefersDark()
): AppTheme {
  if (mode === "light") return light;
  if (mode === "dark") return dark;
  return systemDark ? dark : light;
}

/** Fixed id so a theme fallback shows one toast, never a stack. */
export const THEME_FALLBACK_TOAST_ID = "settings-theme-fallback";
export type TerminalTheme =
  | "dark"
  | "light"
  | "dracula"
  | "solarized-dark"
  | "gruvbox-dark"
  | "onedark"
  | "rosepine"
  | "everforest";

/** Desktop-notification preference (Plan 16 Phase 3). OS toasts for a curated
 *  set of events, off-window by default so they don't duplicate in-app toasts. */
export interface NotificationSettings {
  enabled: boolean;
  /** Only notify when Faro isn't the focused window (the default). */
  unfocusedOnly: boolean;
}

interface SettingsState {
  // Appearance
  /** The theme painted right now, resolved from `themeMode` and the two
   *  picks. Persisted so the native pre-paint script can set it early. */
  appTheme: AppTheme;
  themeMode: ThemeMode;
  /** Theme used in light mode (and by System when the OS is light). */
  lightTheme: AppTheme;
  /** Theme used in dark mode (and by System when the OS is dark). */
  darkTheme: AppTheme;
  /** Window-control layout of the custom title bar. */
  frameStyle: FrameStyle;
  /** Optional accent override (hex). "" = use the theme's own accent. */
  accentColor: string;
  /** UI language. "system" follows the OS locale (Chinese only when it's zh). */
  uiLanguage: UiLanguage;
  /** Whole-UI zoom in percent (100 = actual size). Applied as native webview
   *  zoom so text, icons and layout scale together on high-DPI screens. */
  uiZoom: number;

  // Transfers
  overwritePolicy: OverwritePolicy;
  /** Show a per-file conflict prompt before overwriting. When false, apply
   *  `overwritePolicy` silently (the pre-prompt behaviour). */
  promptOnOverwrite: boolean;
  autoOpenTransferPanel: boolean;
  /** Max simultaneous transfers (1–32). Live-applied to the backend queue. */
  transferConcurrency: number;
  /** Global bandwidth cap in KiB/s (0 = unlimited). Live-applied. */
  transferThrottleKbps: number;
  /** Delta sync: send only changed blocks on re-transfers (Faro Agent
   *  connections, files ≥ 8 MB). Live-applied; `FARO_DELTA=0` overrides. */
  deltaSync: boolean;
  /** Max parallel ranges/parts per file (Plan 24). "auto" ramps up within
   *  each backend's ceiling; 1 turns segmentation off. Live-applied. */
  transferSegments: "auto" | number;
  /** Verify finished transfers with a checksum where the backend offers one
   *  (Plan 24). Live-applied. */
  transferVerify: boolean;
  /** Where downloads land. Blank = the OS Downloads folder. */
  defaultDownloadFolder: string;
  /** Command/path used to open files for edit-in-place. Blank = OS default app. */
  defaultEditor: string;

  // File panes
  showHiddenFiles: boolean;
  sortField: SortField;
  sortDirection: SortDirection;
  paneViewMode: PaneViewMode;
  paneDensity: PaneDensity;
  browserLayout: BrowserLayout;
  /** Remote image previews: `"off"` (default) or `"on"`. Local previews are
   *  always on; this only gates the network-fetching remote kind (Plan 13). */
  remoteImagePreviews: RemoteImagePreviews;
  /** Which server list the window uses: the rail, or one line per server with
   *  nested folders. Both read and write the same servers, groups and order. */
  serverList: "classic" | "compact";
  /** The compact list is hidden (Ctrl+\). */
  serverListHidden: boolean;
  /** Expand the connection rail into a labeled list (names + addresses) instead
   *  of the compact Discord-style bubble strip. */
  railExpanded: boolean;
  /** Folders the user has folded shut, by group name, in either server list. */
  railCollapsedGroups: string[];
  /** How the rail orders servers. A–Z / Z–A are a view: the drag-and-drop
   *  order (profile.sortOrder) is kept and comes back with "custom". */
  railSort: RailSort;
  /** Single-pane browser: show a text preview of the selected file. */
  filePreview: boolean;
  /** Ask before moving local files to the Recycle Bin / Trash (Plan 38).
   *  Off: Delete trashes at once and the toast offers Undo. */
  confirmTrash: boolean;

  // Terminal
  terminalFontSize: number;
  terminalFontFamily: string;
  terminalTheme: TerminalTheme;
  terminalScrollback: number;
  /** Copy the terminal selection to the clipboard as soon as it's made
   *  (PuTTY-style). On by default. */
  terminalCopyOnSelect: boolean;
  /** Inline ghost-text history suggestions while typing a command (fish/VS
   *  Code style, → to accept). On by default. */
  terminalSuggestions: boolean;
  /** Open an AI agent in its own window instead of a terminal tab. */
  agentOwnWindow: boolean;
  /** Extra start options per AI agent, by agent id, as typed
   *  (`{ claude: "--dangerously-skip-permissions" }`). The backend reads this
   *  when it starts the agent. */
  agentStartArgs: Record<string, string>;
  terminalCursorStyle: "block" | "bar" | "underline";
  terminalCursorBlink: boolean;
  /** Line height as a multiple of the font size (1 = tight). */
  terminalLineHeight: number;
  /** Pasting a clipboard image uploads it and types its path. */
  terminalPasteImages: boolean;
  /** Paste without bracketed-paste markers. */
  terminalPlainPaste: boolean;
  /** Let programs on the host set the local clipboard (OSC 52). */
  terminalOsc52: boolean;
  /** Colour words such as `error` and `ok` in command output. */
  terminalHighlight: boolean;
  terminalHighlightRules: HighlightRule[];
  /** Keep server shells running on the host (inside tmux) so they survive a
   *  disconnect or an app restart. */
  terminalPersist: "off" | "on";
  /** Per-connection choice, by profile id; wins over `terminalPersist`. */
  terminalPersistOverrides: Record<string, boolean>;
  /** Rebuild a connection's terminal tabs the next time it opens. */
  terminalRestoreWorkspace: boolean;
  /** Local terminal: the shell profile a new local tab starts ("" = the
   *  machine's default). */
  terminalLocalShell: string;

  // Plan 37
  /** How times are shown everywhere: follow the UI language, or force one. */
  timeFormat: "auto" | "12h" | "24h";
  /** "Edit" opens Faro's own editor, or the external one. */
  editorOpenWith: "builtin" | "external";
  /** The built-in editor saves by itself a moment after typing stops. */
  editorAutoSave: boolean;
  /** Send a folder of many small files over SSH as one tar stream. */
  transferTarFolders: "auto" | "off";

  // Connections
  defaultPort: number;
  /** Keep saved connection passwords in the OS keychain instead of profiles.json. */
  storePasswordsInKeychain: boolean;
  /** On launch, reconnect the server that was focused and connected at quit. */
  restoreLastSession: boolean;

  // Notifications (Plan 16 Phase 3)
  notifications: NotificationSettings;

  /** Pick a theme directly (palette, command palette). Switches the mode to
   *  the theme's side unless System already shows that side. */
  setAppTheme: (t: AppTheme) => void;
  setThemeMode: (m: ThemeMode) => void;
  setLightTheme: (t: AppTheme) => void;
  setDarkTheme: (t: AppTheme) => void;
  /** Flip between the light and dark picks (title bar, Ctrl+Shift+T). */
  toggleLightDark: () => void;
  /** Re-resolve System mode after the OS switched light/dark. */
  syncSystemTheme: () => void;
  setFrameStyle: (f: FrameStyle) => void;
  setAccentColor: (hex: string) => void;
  setUiLanguage: (lang: UiLanguage) => void;
  setUiZoom: (pct: number) => void;
  setOverwritePolicy: (p: OverwritePolicy) => void;
  setPromptOnOverwrite: (v: boolean) => void;
  setAutoOpenTransferPanel: (v: boolean) => void;
  setTransferConcurrency: (n: number) => void;
  setTransferThrottleKbps: (n: number) => void;
  setDeltaSync: (v: boolean) => void;
  setTransferSegments: (v: "auto" | number) => void;
  setTransferVerify: (v: boolean) => void;
  setDefaultDownloadFolder: (s: string) => void;
  setDefaultEditor: (s: string) => void;
  setShowHiddenFiles: (v: boolean) => void;
  setSortField: (f: SortField) => void;
  setSortDirection: (d: SortDirection) => void;
  setPaneViewMode: (m: PaneViewMode) => void;
  setPaneDensity: (d: PaneDensity) => void;
  setBrowserLayout: (l: BrowserLayout) => void;
  setRemoteImagePreviews: (v: RemoteImagePreviews) => void;
  setRailExpanded: (v: boolean) => void;
  toggleRailGroup: (name: string) => void;
  setRailSort: (v: RailSort) => void;
  setFilePreview: (v: boolean) => void;
  setConfirmTrash: (v: boolean) => void;
  setTerminalFontSize: (n: number) => void;
  setTerminalFontFamily: (s: string) => void;
  setTerminalTheme: (t: TerminalTheme) => void;
  setTerminalScrollback: (n: number) => void;
  setTerminalCopyOnSelect: (v: boolean) => void;
  setTerminalSuggestions: (v: boolean) => void;
  setAgentOwnWindow: (v: boolean) => void;
  setDefaultPort: (n: number) => void;
  /** Resolves once the passwords have moved; rejects (value unchanged) if the keychain refuses. */
  setStorePasswordsInKeychain: (v: boolean) => Promise<void>;
  setNotifications: (v: NotificationSettings) => void;
  setRestoreLastSession: (v: boolean) => void;
}

/** The UI zoom stops Zoom In / Zoom Out walk through (percent). */
export const UI_ZOOM_STEPS = [80, 90, 100, 110, 125, 140, 150, 175, 200];
const UI_ZOOM_MIN = UI_ZOOM_STEPS[0];
const UI_ZOOM_MAX = UI_ZOOM_STEPS[UI_ZOOM_STEPS.length - 1];

export function clampUiZoom(pct: number): number {
  if (!Number.isFinite(pct)) return 100;
  return Math.max(UI_ZOOM_MIN, Math.min(UI_ZOOM_MAX, Math.round(pct)));
}

/** The next zoom stop above (`dir` 1) or below (`dir` -1) `pct`. */
export function stepUiZoom(pct: number, dir: 1 | -1): number {
  if (dir > 0) return UI_ZOOM_STEPS.find((z) => z > pct) ?? UI_ZOOM_MAX;
  return [...UI_ZOOM_STEPS].reverse().find((z) => z < pct) ?? UI_ZOOM_MIN;
}

const STORAGE_KEY = "faro.settings.v1";

type Persisted = Omit<
  SettingsState,
  | "setAppTheme"
  | "setThemeMode"
  | "setLightTheme"
  | "setDarkTheme"
  | "toggleLightDark"
  | "syncSystemTheme"
  | "setFrameStyle"
  | "setAccentColor"
  | "setUiLanguage"
  | "setUiZoom"
  | "setOverwritePolicy"
  | "setPromptOnOverwrite"
  | "setAutoOpenTransferPanel"
  | "setTransferConcurrency"
  | "setTransferThrottleKbps"
  | "setDeltaSync"
  | "setTransferSegments"
  | "setTransferVerify"
  | "setDefaultDownloadFolder"
  | "setDefaultEditor"
  | "setShowHiddenFiles"
  | "setSortField"
  | "setSortDirection"
  | "setPaneViewMode"
  | "setPaneDensity"
  | "setBrowserLayout"
  | "setRemoteImagePreviews"
  | "setRailExpanded"
  | "toggleRailGroup"
  | "setRailSort"
  | "setFilePreview"
  | "setConfirmTrash"
  | "setTerminalFontSize"
  | "setTerminalFontFamily"
  | "setTerminalTheme"
  | "setTerminalScrollback"
  | "setTerminalCopyOnSelect"
  | "setTerminalSuggestions"
  | "setAgentOwnWindow"
  | "setDefaultPort"
  | "setStorePasswordsInKeychain"
  | "setNotifications"
  | "setRestoreLastSession"
>;

const DEFAULTS: Persisted = {
  appTheme: "dark",
  // A fresh database gets "system" from the native side. An install without
  // the row derives its mode from the theme it already had.
  themeMode: "dark",
  lightTheme: "light",
  darkTheme: "dark",
  frameStyle: "windows",
  accentColor: "",
  uiLanguage: "system",
  uiZoom: 100,
  overwritePolicy: "overwrite",
  promptOnOverwrite: true,
  autoOpenTransferPanel: true,
  transferConcurrency: 3,
  transferThrottleKbps: 0,
  deltaSync: true,
  transferSegments: "auto",
  transferVerify: false,
  defaultDownloadFolder: "",
  defaultEditor: "",
  // On by default: Faro's work is server admin, where the interesting files are
  // dotfiles (.htaccess, .env, .ssh/, .git/). Hiding them by default made them
  // look absent rather than filtered.
  showHiddenFiles: true,
  sortField: "name",
  sortDirection: "asc",
  paneViewMode: "details",
  paneDensity: "comfortable",
  browserLayout: "single",
  remoteImagePreviews: "off",
  serverList: "classic",
  serverListHidden: false,
  railExpanded: false,
  railCollapsedGroups: [],
  railSort: "custom",
  filePreview: true,
  confirmTrash: false,
  terminalFontSize: 13,
  terminalFontFamily:
    '"JetBrains Mono", "Fira Code", "Cascadia Code", Consolas, monospace',
  terminalTheme: "dark",
  terminalScrollback: 5000,
  terminalCopyOnSelect: true,
  terminalSuggestions: true,
  agentOwnWindow: false,
  agentStartArgs: {},
  terminalCursorStyle: "block",
  terminalCursorBlink: true,
  terminalLineHeight: 1,
  terminalPasteImages: true,
  terminalPlainPaste: false,
  terminalOsc52: true,
  terminalHighlight: true,
  terminalHighlightRules: DEFAULT_HIGHLIGHT_RULES,
  terminalPersist: "off",
  terminalPersistOverrides: {},
  terminalRestoreWorkspace: true,
  terminalLocalShell: "",
  timeFormat: "auto",
  editorOpenWith: "builtin",
  editorAutoSave: false,
  transferTarFolders: "auto",
  defaultPort: 22,
  storePasswordsInKeychain: false,
  restoreLastSession: true,
  notifications: { enabled: true, unfocusedOnly: true },
};

/** Factory value of every persisted setting (the Settings nav dots). */
export const SETTINGS_DEFAULTS: Readonly<Persisted> = DEFAULTS;
export type PersistedSettings = Persisted;

// The persisted setting keys, in one place — also the authoritative allow-list
// the localStorage→faro.db migration filters against.
export const SETTINGS_KEYS = Object.keys(DEFAULTS) as (keyof Persisted)[];

/** Read the pre-paint snapshot Rust injected on `window.__FARO_SETTINGS__`
 *  (Plan 12 Phase 2) — present in the main window, absent in JS-spawned
 *  popouts and mock builds. */
function readInjected(): Partial<Persisted> | null {
  try {
    const inj = (globalThis as { __FARO_SETTINGS__?: unknown }).__FARO_SETTINGS__;
    if (inj && typeof inj === "object") return inj as Partial<Persisted>;
  } catch {
    // ignore
  }
  return null;
}

/** Keep only recognised setting keys from an arbitrary object. */
function pickKnown(obj: Partial<Persisted>): Partial<Persisted> {
  const out: Partial<Persisted> = {};
  for (const k of SETTINGS_KEYS) {
    const v = (obj as Record<string, unknown>)[k];
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

type ThemePicks = Pick<Persisted, "themeMode" | "lightTheme" | "darkTheme">;

/**
 * Check stored theme ids and fill in the appearance mode. An unknown id (a
 * theme removed in an update, a hand-edited database) falls back to the
 * plain Light/Dark theme. An install from before modes existed gets its
 * mode from the one theme it had, so nobody's look changes on upgrade.
 * Returns the corrected values and the ids that were dropped.
 */
export function normalizeThemes(
  stored: Partial<Persisted>,
  base: ThemePicks
): { patch: Partial<Persisted>; unknown: string[]; migrated: boolean } {
  const unknown: string[] = [];
  const check = (v: unknown): AppTheme | undefined => {
    if (v === undefined) return undefined;
    if (isAppTheme(v)) return v;
    unknown.push(String(v));
    return undefined;
  };
  const app = check(stored.appTheme);
  let light = check(stored.lightTheme);
  let dark = check(stored.darkTheme);
  // A pick on the wrong side is ignored rather than reported.
  if (light && themeIsDark(light)) light = undefined;
  if (dark && !themeIsDark(dark)) dark = undefined;

  let mode: ThemeMode | undefined =
    stored.themeMode === "light" || stored.themeMode === "dark" || stored.themeMode === "system"
      ? stored.themeMode
      : undefined;
  let migrated = false;
  if (!mode && app && stored.lightTheme === undefined && stored.darkTheme === undefined) {
    // Before modes: the single theme picks the side and fills that slot.
    mode = themeIsDark(app) ? "dark" : "light";
    if (mode === "dark") dark = app;
    else light = app;
    migrated = true;
  }
  const touched =
    mode !== undefined || light !== undefined || dark !== undefined || stored.appTheme !== undefined;
  if (!touched) return { patch: {}, unknown, migrated };
  const m = mode ?? base.themeMode;
  const l = light ?? base.lightTheme;
  const d = dark ?? base.darkTheme;
  return {
    patch: { themeMode: m, lightTheme: l, darkTheme: d, appTheme: resolveTheme(m, l, d) },
    unknown,
    migrated,
  };
}

/** Tell the user once that a saved theme is gone. The dynamic import keeps
 *  the toast store out of this module's load order. */
function reportThemeFallback(unknown: string[], fallback: AppTheme) {
  if (!unknown.length) return;
  const label = APP_THEMES.find((t) => t.value === fallback)?.label ?? fallback;
  void import("@/stores/toastStore").then(({ useToasts }) =>
    useToasts.getState().push({
      id: THEME_FALLBACK_TOAST_ID,
      variant: "warning",
      title: "Theme not found",
      message: `“${unknown[0]}” isn't available, so Faro switched to ${label}.`,
    })
  );
}

/** Write back what normalizing fixed or migrated, so it sticks. */
function persistThemePatch(patch: Partial<Persisted>, unknown: string[], migrated: boolean) {
  if (!unknown.length && !migrated) return;
  for (const k of ["themeMode", "lightTheme", "darkTheme", "appTheme"] as const) {
    const v = patch[k];
    if (v !== undefined) persistKey(k, v);
  }
}

let loadFallback: { unknown: string[]; theme: AppTheme } | null = null;

function load(): Persisted {
  // No injection (popout / mock / first paint before the script ran) — start
  // from defaults; `hydrateFromDb()` below reconciles from faro.db async.
  const injected = readInjected();
  const known = injected ? pickKnown(injected) : {};
  const { patch, unknown, migrated } = normalizeThemes(known, DEFAULTS);
  const out: Persisted = { ...DEFAULTS, ...known, ...patch };
  if (!patch.appTheme) out.appTheme = resolveTheme(out.themeMode, out.lightTheme, out.darkTheme);
  persistThemePatch(patch, unknown, migrated);
  if (unknown.length) loadFallback = { unknown, theme: out.appTheme };
  return out;
}

/** Persist one setting to faro.db — the single source of truth (Plan 12 Phase
 *  2). Fire-and-forget: a missing backend (mock) just skips the write, the
 *  in-memory value still applies for the session. */
function persistKey<K extends keyof Persisted>(key: K, value: Persisted[K]) {
  ipc.settingsSet(String(key), JSON.stringify(value)).catch(() => {
    // no backend — ignore
  });
}

const initial = load();

function mutate<K extends keyof Persisted>(
  set: (fn: (s: SettingsState) => Partial<SettingsState>) => void,
  _get: () => SettingsState,
  key: K,
  value: Persisted[K]
) {
  set(() => ({ [key]: value }) as Partial<SettingsState>);
  persistKey(key, value);
}

/** Set several settings at once, persisting each. */
function mutateMany(
  set: (fn: (s: SettingsState) => Partial<SettingsState>) => void,
  patch: Partial<Persisted>
) {
  set(() => patch as Partial<SettingsState>);
  for (const [k, v] of Object.entries(patch)) {
    persistKey(k as keyof Persisted, v as Persisted[keyof Persisted]);
  }
}

/** Apply new appearance picks plus the theme they resolve to. */
function applyThemePicks(
  set: (fn: (s: SettingsState) => Partial<SettingsState>) => void,
  get: () => SettingsState,
  picks: Partial<ThemePicks>
) {
  const cur = get();
  const appTheme = resolveTheme(
    picks.themeMode ?? cur.themeMode,
    picks.lightTheme ?? cur.lightTheme,
    picks.darkTheme ?? cur.darkTheme
  );
  mutateMany(set, { ...picks, ...(appTheme !== cur.appTheme ? { appTheme } : {}) });
}

export const useSettings = create<SettingsState>((set, get) => ({
  ...initial,

  setAppTheme: (t) => {
    if (!isAppTheme(t)) return;
    const dark = themeIsDark(t);
    const slot = dark ? { darkTheme: t } : { lightTheme: t };
    // System keeps following the OS when it already shows this side.
    const keepSystem = get().themeMode === "system" && systemPrefersDark() === dark;
    applyThemePicks(set, get, keepSystem ? slot : { ...slot, themeMode: dark ? "dark" : "light" });
  },
  setThemeMode: (m) => applyThemePicks(set, get, { themeMode: m }),
  setLightTheme: (t) => {
    if (isAppTheme(t) && !themeIsDark(t)) applyThemePicks(set, get, { lightTheme: t });
  },
  setDarkTheme: (t) => {
    if (isAppTheme(t) && themeIsDark(t)) applyThemePicks(set, get, { darkTheme: t });
  },
  toggleLightDark: () =>
    applyThemePicks(set, get, { themeMode: themeIsDark(get().appTheme) ? "light" : "dark" }),
  syncSystemTheme: () => {
    const s = get();
    if (s.themeMode !== "system") return;
    const next = resolveTheme("system", s.lightTheme, s.darkTheme);
    if (next !== s.appTheme) mutate(set, get, "appTheme", next);
  },
  setFrameStyle: (f) => mutate(set, get, "frameStyle", f),
  setAccentColor: (hex) => mutate(set, get, "accentColor", hex),
  setUiLanguage: (lang) => mutate(set, get, "uiLanguage", lang),
  setUiZoom: (pct) => mutate(set, get, "uiZoom", clampUiZoom(pct)),
  setOverwritePolicy: (p) => mutate(set, get, "overwritePolicy", p),
  setPromptOnOverwrite: (v) => mutate(set, get, "promptOnOverwrite", v),
  setAutoOpenTransferPanel: (v) =>
    mutate(set, get, "autoOpenTransferPanel", v),
  setTransferConcurrency: (n) => {
    mutate(set, get, "transferConcurrency", n);
    // Live-apply to the running queue; the persisted value covers next launch.
    ipc.transferSetConcurrency(n).catch(() => {});
  },
  setTransferThrottleKbps: (n) => {
    mutate(set, get, "transferThrottleKbps", n);
    ipc.transferSetThrottle(n).catch(() => {});
  },
  setDeltaSync: (v) => {
    mutate(set, get, "deltaSync", v);
    // Live-apply to the transfer engine; the persisted value covers next launch.
    ipc.transferSetDeltaSync(v).catch(() => {});
  },
  setTransferSegments: (v) => {
    mutate(set, get, "transferSegments", v);
    ipc.transferSetSegments(v === "auto" ? 0 : v).catch(() => {});
  },
  setTransferVerify: (v) => {
    mutate(set, get, "transferVerify", v);
    ipc.transferSetVerify(v).catch(() => {});
  },
  setDefaultDownloadFolder: (s) =>
    mutate(set, get, "defaultDownloadFolder", s),
  setDefaultEditor: (s) => mutate(set, get, "defaultEditor", s),
  setShowHiddenFiles: (v) => mutate(set, get, "showHiddenFiles", v),
  setSortField: (f) => mutate(set, get, "sortField", f),
  setSortDirection: (d) => mutate(set, get, "sortDirection", d),
  setPaneViewMode: (m) => mutate(set, get, "paneViewMode", m),
  setPaneDensity: (d) => mutate(set, get, "paneDensity", d),
  setBrowserLayout: (l) => mutate(set, get, "browserLayout", l),
  setRemoteImagePreviews: (v) => mutate(set, get, "remoteImagePreviews", v),
  setRailExpanded: (v) => mutate(set, get, "railExpanded", v),
  setFilePreview: (v) => mutate(set, get, "filePreview", v),
  setConfirmTrash: (v) => mutate(set, get, "confirmTrash", v),
  setRailSort: (v) => mutate(set, get, "railSort", v),
  toggleRailGroup: (name) => {
    const cur = get().railCollapsedGroups;
    mutate(
      set,
      get,
      "railCollapsedGroups",
      cur.includes(name) ? cur.filter((g) => g !== name) : [...cur, name]
    );
  },
  setTerminalFontSize: (n) => mutate(set, get, "terminalFontSize", n),
  setTerminalFontFamily: (s) => mutate(set, get, "terminalFontFamily", s),
  setTerminalTheme: (t) => mutate(set, get, "terminalTheme", t),
  setTerminalScrollback: (n) => mutate(set, get, "terminalScrollback", n),
  setTerminalCopyOnSelect: (v) =>
    mutate(set, get, "terminalCopyOnSelect", v),
  setTerminalSuggestions: (v) =>
    mutate(set, get, "terminalSuggestions", v),
  setAgentOwnWindow: (v) => mutate(set, get, "agentOwnWindow", v),
  setDefaultPort: (n) => mutate(set, get, "defaultPort", n),
  setStorePasswordsInKeychain: async (v) => {
    await ipc.setProfilePasswordKeychain(v);
    mutate(set, get, "storePasswordsInKeychain", v);
  },
  setNotifications: (v) => mutate(set, get, "notifications", v),
  setRestoreLastSession: (v) => mutate(set, get, "restoreLastSession", v),
}));

/** Set one persisted setting. For settings that need no logic of their own,
 *  so adding one means a field and a default, not a setter. */
export function setSetting<K extends keyof Persisted>(key: K, value: Persisted[K]) {
  useSettings.setState({ [key]: value } as Partial<SettingsState>);
  persistKey(key, value);
}

/** Set a setting through its own setter when it has one (`setThemeMode`,
 *  `setTransferConcurrency`, …), so side effects still happen, and plainly
 *  otherwise. For code that only knows a setting by its key: the Changed
 *  view and the command palette. */
export function applySetting<K extends keyof Persisted>(key: K, value: Persisted[K]): void | Promise<void> {
  const name = `set${String(key)[0].toUpperCase()}${String(key).slice(1)}`;
  const setter = (useSettings.getState() as unknown as Record<string, unknown>)[name];
  if (typeof setter === "function") {
    return (setter as (v: Persisted[K]) => void | Promise<void>)(value);
  }
  setSetting(key, value);
}

/** Reload settings from faro.db and merge them into the live store. Used by
 *  windows that didn't get the pre-paint injection (popouts) and to reflect a
 *  freshly-completed localStorage→faro.db migration in the current session. */
export async function hydrateFromDb(): Promise<void> {
  try {
    const raw = await ipc.settingsGetAll();
    const parsed: Partial<Persisted> = {};
    for (const k of SETTINGS_KEYS) {
      const v = raw[k as string];
      if (v !== undefined) {
        try {
          (parsed as Record<string, unknown>)[k] = JSON.parse(v);
        } catch {
          // skip a corrupt row
        }
      }
    }
    const known = pickKnown(parsed);
    const { patch, unknown, migrated } = normalizeThemes(known, useSettings.getState());
    Object.assign(known, patch);
    if (Object.keys(known).length) {
      useSettings.setState(known as Partial<SettingsState>);
    }
    persistThemePatch(patch, unknown, migrated);
    reportThemeFallback(unknown, useSettings.getState().appTheme);
  } catch {
    // no backend — ignore
  }
}

// Popped-out terminal windows and mock builds never receive the Rust pre-paint
// injection, so seed them from faro.db right after boot.
if (!readInjected()) {
  void hydrateFromDb();
}

// (Set inside load(); the cast stops TS narrowing it to its initial null.)
const fallback = loadFallback as { unknown: string[]; theme: AppTheme } | null;
if (fallback) reportThemeFallback(fallback.unknown, fallback.theme);

// System mode follows the OS switching light/dark while Faro is open.
try {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    window
      .matchMedia(DARK_QUERY)
      .addEventListener("change", () => useSettings.getState().syncSystemTheme());
  }
} catch {
  // ignore
}

export const TERMINAL_THEMES: Record<
  TerminalTheme,
  { background: string; foreground: string; cursor: string }
> = {
  dark: { background: "#0b0d10", foreground: "#e5e7eb", cursor: "#3b82f6" },
  light: { background: "#fafafa", foreground: "#1f2937", cursor: "#3b82f6" },
  dracula: {
    background: "#282a36",
    foreground: "#f8f8f2",
    cursor: "#ff79c6",
  },
  "solarized-dark": {
    background: "#002b36",
    foreground: "#839496",
    cursor: "#93a1a1",
  },
  "gruvbox-dark": {
    background: "#282828",
    foreground: "#ebdbb2",
    cursor: "#fe8019",
  },
  onedark: {
    background: "#282c34",
    foreground: "#abb2bf",
    cursor: "#61afef",
  },
  rosepine: {
    background: "#191724",
    foreground: "#e0def4",
    cursor: "#c4a7e7",
  },
  everforest: {
    background: "#2d353b",
    foreground: "#d3c6aa",
    cursor: "#a7c080",
  },
};
