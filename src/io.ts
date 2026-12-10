import type { Processes } from "./core/holders.js";
import type { Adapter } from "./core/sync.js";
import type { EngineGenerator } from "./engine/cc-sdd.js";
import type { CodeHost } from "./host/host.js";
import type { Tracker } from "./tracker/tracker.js";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Current time, injectable for tests. */
  now?: () => Date;
  /** What is piped in, injectable for tests. */
  stdin?: () => Promise<string>;
  /** Waits, injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** The code host adapter for a repository, injectable for tests. */
  host?: (root: string) => CodeHost;
  /** The tracker adapter for the hub, injectable for tests. */
  tracker?: (root: string) => Tracker;
  /** The adapters of the project at a root, injectable for tests (the real ones come from its configuration). */
  adapters?: (root: string, say?: (line: string) => void) => Promise<Adapter[]>;
  /** The machine's processes, for telling a lock holder that is gone from one that is quiet; injectable for tests. */
  processes?: Processes;
  /** Produces the spec engine's files, injectable for tests (the real one runs npx). */
  engine?: EngineGenerator;
}

/**
 * Text made safe for a terminal: escape sequences and control characters
 * other than tab and newline are dropped, so text from others (a comment, a
 * title, git's messages) cannot move the cursor, recolor, or rewrite what is
 * shown.
 */
export function printable(text: string): string {
  const ESC = 0x1b;
  const BEL = 0x07;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === ESC) {
      const next = text[i + 1];
      if (next === "[") {
        // A control sequence: parameters and intermediates, up to a final byte.
        i += 2;
        while (i < text.length && !(text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e)) i++;
      } else if (next === "]") {
        // An operating system command: up to BEL or ESC \.
        i += 2;
        while (i < text.length && text.charCodeAt(i) !== BEL) {
          if (text.charCodeAt(i) === ESC && text[i + 1] === "\\") {
            i++;
            break;
          }
          i++;
        }
      } else {
        i++; // ESC and the one character it introduces
      }
      continue;
    }
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f)) continue;
    out += text[i];
  }
  return out;
}

/** Io for a person at a terminal: what is printed is made printable; machine output is not. */
export function terminalIo(io: Io): Io {
  return { ...io, out: (l) => io.out(printable(l)), err: (l) => io.err(printable(l)) };
}
