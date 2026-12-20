// What a password-manager reference still lacks, in words that fit "Needs …".
// The rules mirror `password_managers::validate` in the backend, which has the
// last word when a connection opens.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Null when `item` is a complete reference for `provider`. */
export function credentialRefMissing(provider: string, item: string): string | null {
  const ref = item.trim();
  if (provider === "1password") {
    if (!ref) return "a 1Password reference";
    if (!ref.startsWith("op://")) return "a 1Password reference that starts with op://";
    const parts = ref.slice("op://".length).split("?")[0].split("/");
    if (!parts[0]) return "the vault in the 1Password reference (op://vault/item/field)";
    if (!parts[1]) return "the item in the 1Password reference (op://vault/item/field)";
    if (parts.length < 3 || parts.some((p) => !p)) return "the field in the 1Password reference (op://vault/item/field)";
    return null;
  }
  if (provider === "bitwarden") {
    if (!ref) return "a Bitwarden reference";
    const slash = ref.indexOf("/");
    const id = slash < 0 ? ref : ref.slice(0, slash);
    const field = slash < 0 ? "" : ref.slice(slash + 1);
    if (!UUID.test(id)) return "a Bitwarden item ID (item id/password)";
    if (!field) return "the field after the Bitwarden item ID, like /password";
    if (!/^(password|username|totp|notes|field:.+)$/.test(field)) {
      return "a Bitwarden field: password, username, totp, notes or field:name";
    }
    return null;
  }
  if (!ref) return "a credential reference";
  return ref.startsWith("-") ? "a credential reference that doesn’t start with a dash" : null;
}
