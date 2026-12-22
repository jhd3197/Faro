import type { Terminal } from "@xterm/xterm";

// Paths sent as keystrokes must fit on one line. Even inside shell quotes the
// PTY would interpret control bytes as editing keys, Enter, interrupts, etc.
const controlCharacters = /[\x00-\x1f\x7f-\x9f]/;

export function safeDirectory(path: string): boolean {
  return path.startsWith("/") && !controlCharacters.test(path);
}

export function directoryCommand(path: string, freshShell = false): string | null {
  // Only a new shell shares SFTP's starting point for relative paths.
  if (!path || controlCharacters.test(path) || (!freshShell && !path.startsWith("/"))) return null;
  return `cd -- '${path.replace(/'/g, "'\\''")}'\r`;
}

// OSC 7 is a file URI. The authority is the shell's hostname, which needn't
// match the connection alias. Never open a URL or select another connection.
export function oscDirectory(data: string): string | null {
  const match = /^file:\/\/[^/\s?#]*(\/[^?#]*)$/.exec(data);
  if (!match) return null;
  try {
    const path = decodeURIComponent(match[1]);
    return safeDirectory(path) ? path : null;
  } catch {
    return null;
  }
}

// Read the rendered prompt, after xterm handled colours and packet boundaries.
// Only inspect the logical line at the cursor, never command history or output
// from a previous line. The cursor must be at the end, with no text after it.
function promptLine(term: Terminal): string | null {
  const buf = term.buffer.active;
  if (buf.type !== "normal") return null;
  let row = buf.baseY + buf.cursorY;
  let line = buf.getLine(row);
  if (!line || line.translateToString(true, buf.cursorX)) return null;
  let text = line.translateToString(false, 0, buf.cursorX);
  while (line.isWrapped && row > 0 && text.length < 8192) {
    line = buf.getLine(--row);
    if (!line) return null;
    text = line.translateToString(false) + text;
  }
  return text;
}

/** Observe an SSH shell without installing a hook or probing it with commands.
 * A directory report can move the browser. Sending input in the other direction
 * additionally requires an empty prompt and no intervening keystrokes. */
export function watchDirectory(term: Terminal, report: (path: string) => void) {
  let typing = false;
  let idleLine: string | null = null;
  let reported: string | null = null;
  let marker: string | undefined;
  let identity: string | undefined;

  const handlers = [
    term.parser.registerOscHandler(7, data => {
      const path = oscDirectory(data);
      if (path && term.buffer.active.type === "normal") {
        reported = path;
        report(path);
      }
      return true;
    }),
    // OSC 133 B marks the end of a prompt. A, C and D indicate that a
    // prompt or command is in progress, never a place to type.
    term.parser.registerOscHandler(133, data => {
      const kind = data.split(";", 1)[0];
      if (["A", "B", "C", "D"].includes(kind)) {
        marker = kind;
        idleLine = null;
      }
      return false;
    }),
    term.onWriteParsed(() => {
      if (typing || (marker && marker !== "B")) return;
      const line = promptLine(term);
      if (line === idleLine) return;
      idleLine = null;
      if (line === null) return;
      // Default Debian/Ubuntu prompt. Refuse abbreviated paths and a
      // different user@host (e.g. a nested SSH connection).
      const bash = /^([\w.-]+@[\w.-]+):(~(?:\/.*)?|\/.*)[$#] $/.exec(line);
      if (bash) {
        identity ??= bash[1];
        if (identity !== bash[1]) return;
      }
      if (!bash && marker !== "B" && !(reported && /[$#%❯] $/.test(line))) return;
      if (!reported && bash) report(bash[2]);
      idleLine = line;
      marker = undefined;
    }),
  ];
  return {
    // Called on *every* input path, including snippets and broadcast.
    input(data: string) {
      idleLine = null;
      reported = null;
      marker = undefined;
      typing = !/[\r\n\x03\x04]$/.test(data);
    },
    canChange() {
      return idleLine !== null && idleLine === promptLine(term);
    },
    dispose() {
      for (const h of handlers) h.dispose();
    },
  };
}
