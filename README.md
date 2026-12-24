<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/readme/hero-banner.jpg" />
    <img src="docs/images/readme/hero-banner.gif" width="100%" alt="Faro — Your files, wherever you work. Browse files over SFTP, run commands over SSH, and upload files to S3." />
  </picture>
</p>

<h1 align="center">Faro</h1>

<p align="center"><strong>File &amp; Agent Remote Operations</strong></p>

<p align="center"><strong>A modern desktop client for SFTP, FTP, SSH, S3-compatible storage, WebDAV, and cloud storage.</strong></p>

<p align="center">
  <a href="https://github.com/jhd3197/faro/releases/latest"><img src="https://img.shields.io/badge/version-1.4.34-f0a63c?style=flat-square&amp;labelColor=111317" alt="Latest release" /></a>
  <a href="https://github.com/jhd3197/faro/releases"><img src="https://img.shields.io/github/downloads/jhd3197/faro/total?style=flat-square&amp;color=f0a63c&amp;labelColor=111317" alt="Downloads" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f0a63c?style=flat-square&amp;labelColor=111317" alt="MIT license" /></a>
  <a href="https://discord.gg/ZKk6tkCQfG"><img src="https://img.shields.io/badge/Discord-join_the_community-f0a63c?style=flat-square&amp;labelColor=111317" alt="Join the Faro Discord" /></a>
</p>

<p align="center">
  <strong><a href="https://github.com/jhd3197/faro/releases/latest">Download Faro</a></strong> ·
  <a href="https://www.youtube.com/watch?v=nL9r3c9-5Kc">Watch the demo</a> ·
  <a href="#screenshots">Take a tour</a> ·
  <a href="#mount-a-server-as-a-folder">Mount as a folder</a> ·
  <a href="#transfers">Transfers</a> ·
  <a href="#agent-bridge">Agent Bridge</a> ·
  <a href="#develop">Build from source</a> ·
  <a href="#sponsors">Sponsors</a>
</p>

<p align="center">
  English · <a href="docs/README.es.md">Español</a> · <a href="docs/README.zh-CN.md">中文版</a> · <a href="docs/README.pt.md">Português</a>
</p>

**Faro is a desktop file client for Windows, macOS, and Linux.** Connect to a server or cloud account, browse files side by side, and transfer folders between them. Open an SSH terminal in the same workspace, edit remote files with your own editor, or give a local AI agent access through the Agent Bridge.

<a name="-mount"></a>
## Mount a server as a folder

On Windows, right-click a connection or a remote folder, choose **Mount as folder…**, and pick an empty local folder. The server's files appear in Explorer right away and download only when you open them.

<p align="center">
  <img src="docs/images/readme/mount-demo.gif" width="100%" alt="Demo with fictional data: mounting an SFTP server as a folder, browsing its files in Windows Explorer, and opening a photo to download it" />
</p>

- Placeholders use the Windows Cloud Files API, the same mechanism OneDrive uses. **Free up space** in Settings › Sync turns downloaded files back into placeholders.
- Uploads are opt-in: with **Upload files I save here**, saved edits go back to the server. If the server copy changed meanwhile, your edit is kept as a conflict copy. Deletes and renames reach the server only if you also allow them.
- Run several mounts side by side and manage them in Settings › Sync. Other platforms don't offer mounts.

<a name="-quick-start"></a>
## Quick start

Choose an installer from the [latest release](https://github.com/jhd3197/faro/releases/latest).

| Platform | Downloads |
|---|---|
| **Windows · x64** | `.exe` installer, `.msi`, or portable `.zip` |
| **macOS · Intel + Apple Silicon** | Universal `.dmg` |
| **Linux · x64** | `.AppImage`, `.deb`, or `.rpm` |

Open **New Connection**, choose your backend, and enter its connection details. You can also import profiles from `~/.ssh/config`, FileZilla, or PuTTY.

<details>
<summary><strong>First launch: unsigned builds on Windows and macOS</strong></summary>

Faro's desktop builds do not yet have an Apple notarization or Windows code-signing certificate.

- **Windows:** on the “Windows protected your PC” prompt, select **More info → Run anyway**.
- **macOS:** drag Faro to Applications, then run the following once if macOS reports it as damaged:

  ```bash
  xattr -cr /Applications/Faro.app
  ```

- **Linux AppImage:** make the downloaded file executable with `chmod +x <filename>.AppImage`.

</details>

<!-- FARO:SHOTS:START -->
<a name="-screenshots"></a>
## Screenshots

### Your local files and remote files, side by side

Keep servers in the connection rail, drag files between panes, and save frequently used folders as site shortcuts.

<a href="docs/screenshots/overview.png"><img src="docs/images/readme/frames/overview.webp" alt="Faro dual-pane file browser with a local folder and an SFTP server" /></a>

<sub>App screenshots use fictional demo data, including hostnames, paths, and transfer speeds. [Reproduce the screenshots](docs/screenshots/CAPTURE.md).</sub>

| Open a terminal where you work | See what is taking up space |
|---|---|
| <a href="docs/screenshots/terminal.png"><img src="docs/images/readme/frames/terminal.webp" alt="SSH terminal in Faro" /></a> | <a href="docs/screenshots/disk-usage.png"><img src="docs/images/readme/frames/disk-usage.webp" alt="Disk Usage Explorer with a treemap and size-ranked folders" /></a> |
| Use an SSH shell alongside the file browser. | Explore a folder with a treemap and size-ranked tree. |

<details>
<summary><strong>More views: transfers, sync, cloud storage, and settings</strong></summary>

| Transfer queue | Directory sync |
|---|---|
| <a href="docs/screenshots/transfers.png"><img src="docs/images/readme/frames/transfers.webp" alt="Transfer progress and queue" /></a> | <a href="docs/screenshots/sync.png"><img src="docs/images/readme/frames/sync.webp" alt="Preview of a directory sync plan" /></a> |

| Object storage | Connection rail |
|---|---|
| <a href="docs/screenshots/object-storage.png"><img src="docs/images/readme/frames/object-storage.webp" alt="S3 bucket browser" /></a> | <a href="docs/screenshots/server-rail.png"><img src="docs/images/readme/frames/server-rail.webp" alt="Expanded connection rail" /></a> |

| Agent Bridge | Command approval |
|---|---|
| <a href="docs/screenshots/agent-bridge.png"><img src="docs/images/readme/frames/agent-bridge.webp" alt="Agent Bridge sessions and tools" /></a> | <a href="docs/screenshots/agent-bridge-approve.png"><img src="docs/images/readme/frames/agent-bridge-approve.webp" alt="Agent command awaiting approval" /></a> |

| New connection | Settings |
|---|---|
| <a href="docs/screenshots/new-connection.png"><img src="docs/images/readme/frames/new-connection.webp" alt="Connection editor" /></a> | <a href="docs/screenshots/settings.png"><img src="docs/images/readme/frames/settings.webp" alt="Faro settings" /></a> |

<a href="docs/screenshots/context-menu.png"><img src="docs/images/readme/frames/context-menu.webp" alt="File actions context menu" /></a>

</details>
<!-- FARO:SHOTS:END -->

<a name="-features"></a>
## Features

| Files and connections | Tools for daily work |
|---|---|
| **Browse and transfer.** Dual panes, drag and drop, recursive folders, and overwrite, skip, or rename choices. | **Edit in place.** Open a remote file in your local editor and upload changes on save. |
| **Sync folders.** Preview an additive or mirror plan between two locations. Set up continuous local-to-remote sync with exclusions. | **Compare and search.** Diff directories across servers, compare file hashes, or search by name and content. |
| **Save your locations.** Group connections and bookmark folders as sites, using the parent connection's credentials and permissions. | **Work from the keyboard.** Use the command palette, breadcrumbs, filters, and sortable columns. |
| **Connect across services.** Use SSH servers, object storage, cloud drives, and CMS APIs from one connection list. | **Automate your fleet.** Run saved shell workflows across servers with Fleet Skills, the CLI, or MCP tools. |

Deleted and replaced sync files are kept in `.faro-sync-recovery`. Use **Sync → Recover files** to restore a version without replacing the current file. See [sync recovery](docs/sync-recovery.md).

### Follow the SSH terminal

On an SFTP connection, turn on **Follow terminal** in the remote toolbar. Run `cd` in the active shell to open that folder in Faro. Opening a folder in Faro or using Back and Forward also moves the shell when its prompt is empty. Following starts off for each connection and pauses while the SSH terminal is hidden.

For a single change, right-click a folder or empty space and choose **Change terminal to this folder**. **Open terminal here** starts a new tab. Faro recognizes standard `user@host:/path$` prompts and OSC 7 directory reports. Custom prompts may need OSC 133 prompt markers for navigation from Faro to the shell.

## Transfers

Queue uploads and downloads, pause work, retry failures, and set bandwidth limits. Faro uses pipelined SFTP reads and parallel download ranges on supported sources.

<p align="center">
  <img src="docs/images/readme/pipeline.svg" width="400" alt="SFTP downloads: up to 32 read requests in flight per range; starts at 16 when server limits are unknown. This is a concurrency limit, not a speed benchmark." />
  <img src="docs/images/readme/resume.svg" width="400" alt="Resumable downloads keep completed ranges and retry missing bytes. Support depends on the source." />
</p>

| During a transfer | What Faro does |
|---|---|
| **Large downloads** | Splits supported sources into ranges and adjusts concurrency as the transfer runs. |
| **Interrupted downloads** | Keeps partial data and resume metadata. Sources that cannot seek restart from the beginning. |
| **Folder uploads** | Inventories files and directories before queuing, checks remote file sizes, and reports partial failures. |
| **Verification** | Offers checksum verification where supported, in addition to upload size checks. |

The cards describe transfer-engine behavior, not measured speed. This repository does not yet publish a reproducible comparison against other clients. The [live transfer tests](src-tauri/src/transfer/live_tests.rs) cover throughput and integrity against configured test servers; [the pipeline source](src-tauri/src/transfer/sources.rs) defines the SFTP limits.

## Backends

Use the same file browser across **17 connection types**. Available actions depend on each backend: a bucket has no shell, HTTP is read-only, and CMS connections expose their supported resources.

| Connect to | Supported services |
|---|---|
| **Servers** | SFTP, FTP, and explicit FTPS |
| **Object storage** | S3-compatible storage, Azure Blob, Google Cloud Storage |
| **Web storage** | WebDAV, including Nextcloud and ownCloud; read-only HTTP(S) indexes and direct URLs |
| **Cloud drives** | Dropbox, OneDrive, Google Drive, Box |
| **Storefronts and CMS** | Shopify themes; HubSpot Design Manager, assets, editable HubDB tables, and page content; Dynamics 365 / Dataverse web resources; WordPress media and REST resources |
| **Remote machines** | Faro Agent on Windows, macOS, and Linux |

S3 presets include AWS, Cloudflare R2, Backblaze B2, Wasabi, DigitalOcean Spaces, MinIO, Storj, Hetzner, Scaleway, Oracle OCI, IBM COS, and Supabase, plus generic S3 endpoints. Cloud drives use browser OAuth sign-in with refresh tokens stored in your OS keychain.

<a name="-agent-bridge"></a>
## Agent Bridge

**Let a local AI agent use the server sessions you already opened in Faro.** Connect Claude Code or another MCP client through a localhost endpoint. Choose which sessions it can access and review commands in Faro, without handing the agent your server credentials.

<picture>
  <source media="(max-width: 600px)" srcset="docs/images/readme/bridge-mobile.svg" />
  <img src="docs/images/readme/bridge.svg" width="100%" alt="Local AI agent → MCP over localhost → Faro and your approval policy → authenticated server session" />
</picture>

1. Connect to a server. Open **Agent Bridge** and turn on the **Bridge** switch.
2. On the **Access** tab, choose **Off**, **Ask** or **Auto** for each server: **Read**, **Write**, **Commands** and **Sudo** are set separately. Ask means you approve each request; Auto runs without asking.
3. Select **Copy MCP command** and run it once. For Claude Code, it looks like this:

   ```bash
   claude mcp add --transport http faro http://127.0.0.1:<port>/mcp \
     --header "Authorization: Bearer <token>"
   ```

4. Ask the agent to inspect the server. Faro exposes tools for sessions, commands, files, search, and workflows; requests waiting for you and recent activity appear on the Agent Bridge page.

The switch, the access levels, the port and the token are all saved, so a registered agent keeps working after you restart Faro. Register it again (step 3) if you select **Generate a new token** under **Setup & commands**, if you change the port there, or if Faro warns that the port was taken and it is listening on another one for now. `faro-cli` reads the current address and token by itself.

The bridge binds to `127.0.0.1`, requires its bearer token on every request, and reaches only the servers you gave access to. Commands require approval by default. A local caller can see which approvals are waiting and deny one (`GET /approvals`, `POST /approvals/deny`) — but never approve: that always happens in Faro itself. Faro records commands, approvals, and denials, and exports a `SKILL.md` for agents using the HTTP API.

<a name="-faro-agent--control-another-machine"></a>
## Faro Agent

Browse files and run native commands on another Windows, macOS, or Linux machine without setting up SSH. On the machine you want to control, open **Settings → Remote control**, enable it, and show the pairing code. Add a **Faro Agent** connection on your other machine and enter the six-digit code.

For a headless Linux or macOS machine, use the agent installer:

```bash
curl -fsSL https://github.com/jhd3197/Faro/releases/latest/download/install-agentd.sh | sh
```

<details>
<summary><strong>Daemon commands and connection security</strong></summary>

```bash
faro-agentd pair                 # serve and open a pairing window
faro-agentd run                  # serve paired controllers
faro-agentd install              # install as a service
faro-agentd install --read-only  # restrict the service to read operations
faro-agentd info                 # show identity and paired controllers
```

The agent uses a Noise handshake with X25519 and ChaCha20-Poly1305, code-based pairing, and pinned peer keys. The controlled machine enforces its own access policy and audit log. Discovery uses mDNS on the local network; internet rendezvous and relay support remain planned. See the [remote agent guide](docs/remote-agent.md).

</details>

## CLI

Use the same saved profiles from your terminal. Download `faro-cli` from the [release page](https://github.com/jhd3197/faro/releases/latest).

```bash
faro-cli profiles list
faro-cli ls prod:/var/log
faro-cli cp ./report.pdf prod:/var/www/uploads
faro-cli sync ./site prod:/var/www/site --mirror --dry-run
faro-cli diff prod:/etc staging:/etc --hash
faro-cli search prod:/var/log "OutOfMemory" --content --regex
faro-cli agent exec prod 'journalctl -u api -n 100'
```

Use `name:/path` for a saved connection and a plain path for a local file. The CLI also supports file operations, shell commands, Bridge jobs, Fleet Skills, authenticated HTTP fetches, and self-updates. See [more examples and build instructions](docs/development.md#cli).

## Develop

Install Node 20+, Rust 1.88+, and the platform dependencies listed in the [development guide](docs/development.md), then run:

```bash
npm install
npm run tauri dev
```

<a name="-architecture"></a>
<a name="architecture"></a>
<a name="layout"></a>
<a name="windows-path-gotcha"></a>
<a name="icons"></a>
<a name="-tech-stack"></a>
Faro uses **Tauri 2, Rust, React, and TypeScript**. The desktop app and CLI share the Rust core and `RemoteFs` interface. Read the [architecture, project layout, and Windows build notes](docs/development.md).

<a name="-documentation"></a>
## Documentation

| Guide | Covers |
|---|---|
| [Development](docs/development.md) | Architecture, builds, CLI examples, and README artwork |
| [Remote Agent](docs/remote-agent.md) | Pairing, protocol, and security |
| [Deep Links](docs/deep-links.md) | `faro://` connection links |
| [HubSpot setup](docs/hubspot-private-app.md) | Private app configuration |
| [Screenshots](docs/screenshots/CAPTURE.md) | Mock-data capture and reproduction |
| [Updater key custody](docs/updater-key-custody.md) | Updater signing-key handling |

<a name="-roadmap"></a>
## Roadmap

Planned work includes SMB/CIFS support, bidirectional sync with conflict resolution, on-demand virtual folders, Faro Agent internet reach, and desktop code signing. See [releases](https://github.com/jhd3197/faro/releases) for shipped changes and [issues](https://github.com/jhd3197/faro/issues) for discussion.

<a name="-contributing"></a>
## Contributing

Contributions to backends, transfer reliability, UI, tests, and documentation are welcome. [Open an issue](https://github.com/jhd3197/faro/issues) to discuss a larger change, or submit a pull request with a description and verification steps.

## Sponsors

<p align="center">Thanks to everyone who helps keep Faro free and open source.</p>

<!-- sponsors:start -->
<p align="center">
  <a href="https://github.com/PechkinWork"><img src="docs/images/sponsors/PechkinWork.svg" alt="@PechkinWork" /></a>
</p>
<!-- sponsors:end -->

<a name="-support-faro"></a>
### Support Faro

**Want your name here?** Give **US$10 in total** and I’ll add your GitHub name and avatar to all four READMEs. At **US$5 a month or more**, you get a larger avatar for as long as you sponsor.

<p align="center">
  <a href="https://github.com/sponsors/jhd3197?frequency=one-time"><img src="docs/images/sponsors/once-en.svg" alt="Make a one-time donation on GitHub Sponsors" /></a>
  <a href="https://github.com/sponsors/jhd3197?frequency=recurring"><img src="docs/images/sponsors/monthly-en.svg" alt="Sponsor Faro monthly on GitHub Sponsors" /></a>
</p>

To be listed, choose public visibility on GitHub Sponsors or include your GitHub username in a public [Buy Me a Coffee](https://buymeacoffee.com/jhd3197) message. Private donations stay private. You can also [star Faro](https://github.com/jhd3197/faro).

<details>
<summary><strong>Cryptocurrency donations</strong></summary>

| | Asset | Network | Address |
|:---:|---|---|---|
| <img src="docs/images/funding/usdt-trc20.png" width="110" alt="QR code for the USDT TRC-20 donation address" /> | **USDT** | **TRC-20** · Tron | `TTiCtqLauF1iSW2YGB3b78KmRxRqoLCgeL` |
| <img src="docs/images/funding/usdt-erc20.png" width="110" alt="QR code for the USDT and ETH ERC-20 donation address" /> | **USDT / ETH** | **ERC-20** · Ethereum | `0xD13D5355Fa214e8317fea2ff192a065BaeC13527` |
| <img src="docs/images/funding/btc.png" width="110" alt="QR code for the Bitcoin donation address" /> | **BTC** | **Bitcoin** | `bc1qatx67n3qxdvuv3arc9j8aytk34f22g02k9c7vr` |
| <img src="docs/images/funding/sol.png" width="110" alt="QR code for the Solana donation address" /> | **SOL** | **Solana** | `AWXzqtBEgUfteHPQtDegsZ6D5y57M3GGdKPD8rR7h6xu` |

</details>

<a name="-related-projects"></a>
## Related projects

- **[ServerKit](https://github.com/jhd3197/ServerKit):** manage web apps, databases, Docker containers, and server security from a browser.
- **[LocalKit](https://github.com/jhd3197/LocalKit):** run local WordPress sites with Docker Compose and connect them to ServerKit.
- **[DeviceKit](https://github.com/jhd3197/DeviceKit):** manage Android devices, run automations, and test apps across a fleet.

<a name="-community"></a>
## Community

Join [Faro on Discord](https://discord.gg/ZKk6tkCQfG) for setup help, feedback, and discussion. Report bugs and request features in [GitHub issues](https://github.com/jhd3197/faro/issues).

<a name="-license"></a>
## License

[MIT](LICENSE). Created by [Juan Denis](https://juandenis.com).
