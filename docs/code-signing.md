# Windows code signing (SignPath Foundation)

SignPath Foundation accepted Faro in December 2026. They hold the certificate
and sign our Windows files, so Windows shows **SignPath Foundation** as the
publisher. This is separate from the updater key
([updater-key-custody.md](updater-key-custody.md)), which stays as it is.

Status: **not live**. Releases are still unsigned. `windows-signing.yml`
rehearses signing with SignPath's test certificate and publishes nothing.

## Set up the rehearsal

SignPath created the `Faro` project, the `test-signing` and `release-signing`
policies, the CI user and the link to GitHub.com. These were added on
2026-12-25:

- In SignPath, two artifact configurations, using the XML in this repository:
  `binaries` (`.signpath/binaries.xml`) and `installers`
  (`.signpath/installers.xml`).
- In GitHub, the Actions variable `SIGNPATH_ORGANIZATION_ID`.

Still needed:

1. In GitHub, under **Settings > Secrets and variables > Actions**, the secret
   `SIGNPATH_API_TOKEN`: the API token of the "CI builds" user in SignPath.
2. Two-factor sign-in on both SignPath and GitHub. The Foundation requires it.
3. A passing run of **windows-signing**. Then tell SignPath the setup is ready.
   They review it and import the production certificate. Until then
   `release-signing` shows as invalid ("CSR pending").

SignPath keeps its own copy of the artifact configurations. After changing an
XML file here, paste it there too. On this plan SignPath writes the signature's
description itself, so the XML can't set one.

## Why it takes two rounds

The signed `faro.exe` goes inside the installers, and the installers are then
signed themselves. SignPath can open an `.msi` to sign its contents, but its
documentation lists no such support for our `setup.exe` (NSIS), so the programs
are signed first.

Tauri also normally edits `faro.exe` while packaging it, to record whether it
came from the `.exe` or the `.msi`. The updater needs that mark, but the edit
breaks an existing signature. `scripts/windows-signing.mjs` makes the marked
copies before signing, and `tauri bundle --no-binary-patching` packages them
unchanged. `scripts/check-windows-signatures.ps1` checks the result.

## Moving real releases over

Do this after the production certificate is in place:

- Build Windows in `release.yml` the way `windows-signing.yml` does, with the
  `release-signing` policy and no cargo cache.
- Create the updater signatures (`tauri signer sign`) **after** SignPath signs
  the installers, since signing changes the files. Then add the Windows entries
  to `latest.json`, which `tauri-action` writes today.
- Take the portable zip, `faro-cli` and `faro-agentd` from round 1.
- Raise `wait-for-completion-timeout-in-seconds`. The Foundation requires a
  person to approve every release, so each release waits for two approvals.
- Replace the SmartScreen note in the release text, and link the "Code signing
  policy" page there. A new certificate may still trigger SmartScreen at first.
