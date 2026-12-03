// The start options Settings › AI agents offers (src/lib/agentOptions.ts):
// `node --test scripts/agent-options.test.mjs`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function load(rel) {
  const source = ts.transpileModule(readFileSync(path.join(ROOT, rel), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}

const opts = await load("src/lib/agentOptions.ts");
const find = (agent, flag) => opts.AGENT_OPTIONS[agent].find((o) => o.args.join(" ") === flag);

test("every agent Faro starts has options, each one well formed", () => {
  const rust = readFileSync(path.join(ROOT, "src-tauri/src/local_agents.rs"), "utf8");
  const ids = [...rust.matchAll(/AgentSpec \{\s+id: "(\w+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 4, `parsed ${ids.length} agents`);
  assert.deepEqual(Object.keys(opts.AGENT_OPTIONS).sort(), [...ids].sort());
  for (const [agent, list] of Object.entries(opts.AGENT_OPTIONS)) {
    const seen = new Set();
    for (const o of list) {
      const flag = o.args.join(" ");
      assert.match(o.args[0], /^--[a-z][a-z-]+$/, `${agent}: ${flag}`);
      assert.ok(o.label, `${agent}: ${flag} needs a label`);
      assert.ok(o.group ? opts.AGENT_OPTION_GROUPS[o.group] : o.help, `${agent}: ${flag} needs help or a named group`);
      assert.ok(!seen.has(flag), `${agent}: ${flag} is listed twice`);
      seen.add(flag);
    }
  }
});

test("nothing offered stops the agent from working with Faro", () => {
  const banned = ["--print", "--prompt", "--safe-mode", "--bare", "--restricted", "--strict-mcp-config", "--cd", "--acp"];
  for (const [agent, list] of Object.entries(opts.AGENT_OPTIONS)) {
    for (const o of list) assert.ok(!banned.includes(o.args[0]), `${agent}: ${o.args[0]}`);
  }
});

test("lines split and join like the backend", () => {
  assert.deepEqual(opts.splitArgs("  --model opus  -c "), ["--model", "opus", "-c"]);
  assert.deepEqual(opts.splitArgs(`--add-dir "C:\\My Files\\x" 'a b'`), ["--add-dir", "C:\\My Files\\x", "a b"]);
  assert.deepEqual(opts.splitArgs(`--name="two words" ""`), ["--name=two words", ""]);
  assert.equal(opts.joinArgs(["--add-dir", "C:\\My Files", "", `say "hi"`]), `--add-dir "C:\\My Files" "" 'say "hi"'`);
});

test("an option is added, taken out, and replaces the others of its group", () => {
  const all = opts.AGENT_OPTIONS.claude;
  const skip = find("claude", "--permission-mode acceptEdits");
  const plan = find("claude", "--permission-mode plan");
  const high = find("claude", "--effort high");
  const max = find("claude", "--effort max");

  let line = opts.toggleOption("", skip, all);
  assert.equal(line, "--permission-mode acceptEdits");
  line = opts.toggleOption(line, high, all);
  assert.equal(line, "--permission-mode acceptEdits --effort high");
  assert.ok(opts.hasOption(line, skip) && opts.hasOption(line, high) && !opts.hasOption(line, max));

  // Same group: the new one takes the old one's place.
  line = opts.toggleOption(line, plan, all);
  assert.equal(line, "--effort high --permission-mode plan");
  line = opts.toggleOption(line, max, all);
  assert.equal(line, "--permission-mode plan --effort max");

  // What the person typed themselves is left alone.
  line = opts.toggleOption(`--add-dir "C:\\My Files" --effort max`, max, all);
  assert.equal(line, `--add-dir "C:\\My Files"`);
  assert.equal(opts.toggleOption("--effort high", high, all), "");
});

test("a flag with a value and the bare flag don't get mixed up", () => {
  const all = opts.AGENT_OPTIONS.claude;
  const high = find("claude", "--effort high");
  assert.equal(opts.hasOption("--effort max", high), false);
  assert.equal(opts.hasOption("--model --effort high", high), true);
});

test("a dropdown reads its choice from the line and writes it back", () => {
  const all = opts.AGENT_OPTIONS.claude;
  const high = find("claude", "--effort high");
  const max = find("claude", "--effort max");
  assert.equal(opts.groupChoice("--chrome --effort max", "effort", all), max);
  assert.equal(opts.groupChoice("--chrome", "effort", all), null);
  assert.equal(opts.setGroupChoice("--chrome --effort max", "effort", high, all), "--chrome --effort high");
  assert.equal(opts.setGroupChoice("--chrome --effort max", "effort", null, all), "--chrome");
  assert.equal(opts.setGroupChoice("--chrome", "effort", null, all), "--chrome");
  // `--resume latest` is Gemini's own checkbox.
  const gemini = opts.AGENT_OPTIONS.gemini;
  const latest = find("gemini", "--resume latest");
  assert.equal(opts.toggleOption("--yolo --resume latest", latest, gemini), "--yolo");
});

test("only options the installed version lists are offered", () => {
  const search = find("codex", "--search");
  const sandbox = find("codex", "--sandbox read-only");
  const help = "  -s, --sandbox <SANDBOX_MODE>\n      --search-everything\n";
  assert.equal(opts.optionSupported(sandbox, help), true);
  assert.equal(opts.optionSupported(search, help), false, "a longer flag is not a match");
  assert.equal(opts.optionSupported(search, "      --search\n"), true);
  assert.equal(opts.optionSupported(search, ""), true, "no help text: offer it");
  assert.equal(opts.optionSupported(search, null), true);
});
