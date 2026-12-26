import { useConnections } from "@/stores/connectionsStore";
import { useLayout } from "@/stores/layoutStore";
import { useSites, type SiteShortcut } from "@/stores/sitesStore";

// Rail, site shortcuts, deep links and the palette share the same file panes.
// A slower connection may finish, but only the latest choice can take focus.
let navigation = 0;
export function beginFileNavigation() {
  const intent = ++navigation;
  return () => navigation === intent;
}

export function browseLocalFiles() {
  const current = beginFileNavigation();
  useLayout.getState().setBrowseLocal(true);
  // Wait for the single pane to mount and Welcome to restore its old focus.
  requestAnimationFrame(() => {
    if (current() && !useLayout.getState().dialog) {
      document.querySelector<HTMLElement>('[data-file-pane="local"]')?.focus();
    }
  });
}

/** Where a deep link points inside a saved connection. JSON, so a toast can carry it. */
export interface LinkTarget {
  profileId: string;
  /** A saved site to open at its home folder. */
  siteId?: string;
  /** A folder to open when there is no site for it. */
  path?: string;
}

/**
 * Show a link's target in an already-open session: select the site (or the
 * server) and go to the folder. Returns false when the server isn't connected,
 * so nothing here ever opens a connection.
 */
export function showLinkTarget(t: LinkTarget): boolean {
  const session = useConnections.getState().sessions.find((s) => s.profileId === t.profileId);
  if (!session) return false;
  const sites = useSites.getState();
  const site = t.siteId ? sites.sites.find((s) => s.id === t.siteId && s.profileId === t.profileId) : undefined;
  beginFileNavigation();
  sites.select(t.profileId, site?.id);
  if (site) sites.navigate(t.profileId, site.path);
  else if (t.path) sites.navigateAt(t.profileId, undefined, t.path);
  useLayout.getState().setBrowseLocal(false);
  useConnections.getState().setActiveSession(session.sessionId);
  return true;
}

/** Select the server only after connecting. Preserve the current folder on failure. */
export async function connectForFiles(t: LinkTarget): Promise<void> {
  const current = beginFileNavigation();
  if (!useConnections.getState().sessions.some(s => s.profileId === t.profileId)) {
    await useConnections.getState().connect(t.profileId, { focus: false });
  }
  if (current()) showLinkTarget(t);
}

/** Connect if needed, then show a saved site: in the folder it was left on, or
 *  with `home` in its own. */
export async function openSite({ id, profileId, path }: SiteShortcut, home = false): Promise<void> {
  const current = beginFileNavigation();
  try {
    await useConnections.getState().connect(profileId, { focus: false });
  } catch {
    return; // The connection store reports authentication/network errors.
  }
  const sites = useSites.getState();
  const session = useConnections.getState().sessions.find((s) => s.profileId === profileId);
  if (!current() || !session || !sites.sites.some((s) => s.id === id)) return;
  sites.select(profileId, id);
  if (home) sites.navigate(profileId, path);
  useLayout.getState().setBrowseLocal(false);
  useConnections.getState().setActiveSession(session.sessionId);
}

/** The connection store already reports errors. Quick connect also needs
 *  the original rejection so it can remove a failed provisional profile. */
export function connectLinkTarget(t: LinkTarget): Promise<void> {
  return connectForFiles(t).catch(() => {});
}
