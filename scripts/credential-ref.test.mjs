// What an incomplete password-manager reference is said to be missing:
// `node --test scripts/credential-ref.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = ts.transpileModule(readFileSync(new URL("../src/lib/credentialRef.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { credentialRefMissing: missing } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test("1Password references need a vault, an item and a field", () => {
  assert.equal(missing("1password", "op://Work/web-prod/password"), null);
  assert.equal(missing("1password", "op://Work/web-prod/login/password?attribute=otp"), null);
  assert.match(missing("1password", " "), /a 1Password reference$/);
  assert.match(missing("1password", "Work/web-prod/password"), /starts with op:/);
  assert.match(missing("1password", "op://"), /the vault/);
  assert.match(missing("1password", "op://Work"), /the item/);
  assert.match(missing("1password", "op://Work/web-prod"), /the field/);
  assert.match(missing("1password", "op://Work/web-prod/"), /the field/);
});

test("Bitwarden references need an item ID and a known field", () => {
  const id = "0f0a1b2c-1111-2222-3333-444455556666";
  assert.equal(missing("bitwarden", `${id}/password`), null);
  assert.equal(missing("bitwarden", `${id}/field:API key`), null);
  assert.match(missing("bitwarden", ""), /a Bitwarden reference/);
  assert.match(missing("bitwarden", "web-prod/password"), /item ID/);
  assert.match(missing("bitwarden", id), /the field after/);
  assert.match(missing("bitwarden", `${id}/secret`), /a Bitwarden field/);
});

test("other managers only need something that isn't an option", () => {
  assert.equal(missing("pass", "servers/web-prod"), null);
  assert.match(missing("pass", ""), /credential reference/);
  assert.match(missing("pass", "--help"), /dash/);
});
