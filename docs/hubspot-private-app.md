# HubSpot private app: required scopes

Faro connects to a HubSpot portal with a **private-app access token**
(`pat-…`). The token alone is not enough — the private app must also be
granted the scopes for the surfaces you want to browse. Each scope unlocks
its roots in Faro; any single one is enough to connect, and roots without
their scope simply stay hidden.

A **personal access key** — the one `hs account auth` asks for — works too.
Get it at <https://app.hubspot.com/l/personal-access-key>, pick the same
scopes when you generate it, and paste it in the same field. It acts as your
HubSpot user. Faro doesn't read the HubSpot CLI's config, so signing in with
the CLI alone doesn't fill it in.

## Setup

1. In the HubSpot portal: **Settings → Integrations → Private Apps**.
2. Open the app (or create one) → **Scopes** tab.
3. Enable the scopes below, then **Save**. Scope changes take effect
   immediately — no reinstall, and the token does not change.

## Scopes

| Scope | Unlocks in Faro | Notes |
| --- | --- | --- |
| `content` | `design (draft)` + `design (published)` — Design Manager source files (templates, modules, CSS/JS, HubL) | Read/write. Writes to `design (published)` deploy instantly, like pressing Publish in the Design Manager. |
| `content` | `pages (draft)` + `pages (published)` — website and landing pages as `.json` files | Read/write content of existing pages. See below. |
| `files` | `files` — the File Manager asset library | Read/write (upload, rename, delete). |
| `hubdb` | `hubdb` + `hubdb (published)` — HubDB tables as `.csv` files | Read/write rows of existing tables. See below. |

`content`, `files`, and `hubdb` appear in the scope picker under their CMS /
files / HubDB groupings; searching the scope name in the picker's filter box
is the fastest way to find them.

Every pair of roots follows one rule: **saving under the draft root stays a
draft; saving under the `(published)` root goes live.** Copying a file from
the draft root to the published root is how you publish it.

## Editing HubDB tables

Each table is one `{table}.csv`: an `id` column, then the table's columns.
Open it, edit it, save it — or overwrite it from a script.

- A row keeps its `id`. Only the cells you changed are sent.
- A row with an empty `id` is added as a new row.
- A row you remove from the file is deleted from the table.
- Leave a column out of the header and Faro leaves it alone.
- Select, image and other structured cells are JSON; keep that shape.

The file is checked as a whole before anything is sent: an unknown column,
an unknown or repeated `id`, or a file with no rows at all (which would
empty the table) is refused and the table is not touched.

Saving under `hubdb` changes the table's draft. Saving under
`hubdb (published)` applies the same changes and then publishes the table,
which also publishes any other pending draft change on it. Tables and
columns are created, renamed and deleted in HubSpot.

## Editing pages

`pages (draft)` and `pages (published)` each hold a `site` and a `landing`
folder with one `{slug}.{id}.json` per page. The file is the page's full
JSON. The modules on the page, with their field values, sit under
`layoutSections` (drag-and-drop areas), `widgets` and `widgetContainers`.

To add a module to a page, add its entry to `layoutSections` and save. To
do that on many pages, run a script over the files: read each one, add the
entry, write it back.

- Only the top-level properties you changed are sent, each one whole.
  HubSpot replaces `layoutSections` as a unit, so keep the modules you are
  not changing in the file.
- Properties HubSpot owns (`id`, `url`, `createdAt`, `updatedAt`,
  `currentState` and similar) are never sent, so pasting one page's JSON
  over another copies its content, not its identity.
- Only the id in the file name matters; `123.json` reaches the same page.

Saving under `pages (draft)` updates the page's draft. Saving under
`pages (published)` updates the draft and pushes it live; HubSpot allows
that only for a page that is already published. Pages are created, renamed
and deleted in HubSpot.

Try a change on a sandbox or test portal before running it across a client
site.

## Troubleshooting

- **"HubSpot rejected the credential (401)"** — the pasted value is neither a
  valid private-app token (they start with `pat-`) nor a valid personal access
  key. Old HubSpot API keys (`hapikey`) were retired in November 2022 and no
  longer work.
- **A root is missing after connect, or entering it says it "needs the
  `…` scope"** — the app lacks that scope; enable it and reconnect.
- **"The credential is valid, but it has none of the scopes Faro uses"** — none of the three scopes above are enabled.
- **"… was not changed: …"** — a HubDB CSV or page JSON failed its check;
  the message names the row, column or property. Nothing was sent.
- **Design files show no size** — HubSpot reports none for them. Faro compares
  their content hash instead when it looks for changes.
