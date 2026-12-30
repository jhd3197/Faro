# Where Faro keeps saved passwords

Faro keeps the passwords you save in your system's keychain: Windows Credential
Manager, macOS Keychain, or Secret Service (GNOME Keyring, KWallet) on Linux.
This covers connection passwords, SSH key passphrases, proxy passwords and
Cloudflare Access token secrets. The rest of a connection is in `profiles.json`,
in Faro's data folder.

## Updating from a version that used a file

Older versions could keep these secrets as plain text in `profiles.json`. The
first time a newer version starts (the app or `faro-cli`), it copies each one to
the keychain, reads it back, and only then takes it out of the file.

## Computers without a keychain

Some Linux setups have no keychain. There, Faro doesn't save passwords: what you
type is kept in memory until you close Faro, and you type it again next time.

If an older version left passwords in `profiles.json` on such a computer, the app
lists them when it starts and asks you to remove them. It doesn't remove them by
itself, because the file may hold the only copy. You can make an encrypted backup
first in **Settings**, then **Backup**. Until you remove them, `faro-cli` prints
a warning each time it runs.

## Cloud sign-ins without a keychain

Sign-in tokens for Dropbox, OneDrive, Google Drive, Box and Dynamics also go to the
keychain. On a computer without one, Faro keeps them in the `oauth-tokens` folder
inside its data folder, in files only your user account can read. They are not
encrypted. Deleting the connection in Faro deletes them.
