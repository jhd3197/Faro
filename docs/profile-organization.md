# Profile organization

Connection editors include server notes for purpose, maintenance details and
runbook links. Notes travel with connection exports and backups. Keep credentials
in their credential fields instead of notes.

Group moves, group renames, ungrouping and drag ordering are saved atomically.
The rail's Undo organization button restores up to 20 actions from this app
session. It changes group membership, ordering and the group gateways an action
moved or removed. It refuses a stale undo when another change has modified those
same fields. Deleting connections is not part of this undo history.

For SSH connections, choose a Group gateway in the editor. It is saved immediately
for the group, independently of saving the connection. A group such as
`Production/Europe/Web` inherits its closest configured parent gateway. Spaces
around a slash don't count, so `Production / Europe` is that same group. Explicit
connection gateways, proxies and command routes take precedence. A gateway does
not inherit itself. Normal gateway cycle detection still applies.

Renaming a group in the rail also renames the groups nested in it, and their
gateways move along, so its servers keep connecting the same way. If the new name
already belongs to a group with its own gateway, that gateway is kept and the
renamed servers use it. A group without its own takes over the gateway of the
group renamed into it. Empty folders from Compact count as groups here. When a
group's last server is moved, ungrouped or deleted in the rail, the group's
gateway is removed too, so a new group with the same name starts without one. The
same goes for a gateway that an older version left under a name no group has.

Group gateways are stored in `profile-groups.json` and included in full backups.
Connection exports materialize inherited gateways and include their dependencies,
so the exported connections work without a separate group configuration file.

## Classic and Compact

Settings › Appearance › Server list picks how the connections are shown. Classic
is the rail, and stays the default. Compact shows one line per server, a filter
on top and the open servers above the list. Both read and write the same servers,
groups and order, so switching back and forth loses nothing.

![The same servers in both lists: Classic as a narrow column of icons, Compact as one line per server inside folders](images/server-lists.webp)

People who used Faro before Compact existed are asked once, in a card beside the
list, after their servers are back. Try Compact switches at once and leaves a way
back; until they answer, it asks again at the next launch. New installs, people
without servers and anyone who already chose in Settings are not asked. The
answer is the `discoveryCompactAsked` setting.

Compact shows a group such as `Production/Europe/Web` as folders inside folders.
You can drag a server, several selected ones or a whole folder: into a folder,
between two rows, or out to the top level. The pointer's distance from the left
edge picks the level when a line could belong to more than one. A folder takes
its group gateway and its settings along, and one that inherited a gateway from
the folder it was in keeps using it. Undo in the bottom line and Ctrl+Z take back
the same actions as the rail's button. While the list is sorted A to Z or Z to A,
dragging only files servers into folders and leaves your own order alone.

A folder has two settings of its own, stored in `profile-folders.json` and
included in full backups:

- **Production.** The folder shows "prod", and so do its open servers. The one in
  front also shows "Production" in the file pane and the status bar. Folders
  inside it follow, unless one is set to Not production. This is a label: it
  doesn't restrict anything.
- **Its place while it is empty.** In Compact a folder stays, with its gateway,
  when its last server leaves, until you remove it. Classic only shows groups that
  have servers.

Removing a folder keeps what was in it, one level up.

## Site folders and synchronized browsing

Each site shortcut remembers its own last local and remote folders. The server
view has a separate pair. Navigation updates these folders automatically, and
they survive layout changes, reconnects, and application restarts. A profile's
default local folder seeds a new pair; it does not replace a site's remembered
folder each time you return to it. Site home still opens the shortcut's saved
remote home.

Synchronized browsing is enabled independently for each pair. Turning it on uses
the two open folders as roots; the re-base button replaces those roots with the
current folders. The roots and enabled state are saved, not reset on reconnect.
Switching sites or connections cancels pending mirrored navigation. Missing or
unreadable counterparts leave the other pane in place. An unavailable remembered
local folder falls back to the local filesystem root and disables that pair's
synchronized browsing until you choose its folders again.

This only synchronizes navigation. It never uploads, downloads, overwrites, or
deletes files. Folder Sync and the Sync directory dialog remain separate,
explicit file-transfer features. Removing a shortcut removes its remembered
navigation and pairing settings, not any files.
