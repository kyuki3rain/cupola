/** A running component that takes inputs one after another, as the examples give them. */
export interface Session {
  /** Gives one input; returns what came out. */
  send(input: unknown): Promise<unknown>;
  /** Why the output differs from what is expected, or undefined when it matches. */
  check(expected: unknown, actual: unknown): Promise<string | undefined>;
  close(): Promise<void>;
}

export interface Driver {
  open(): Promise<Session>;
  /** Called once when a run ends. */
  dispose(): Promise<void>;
}

/** The machine cannot run the tests at all (a missing browser, say): not red, an error. */
export class SetupError extends Error {}
