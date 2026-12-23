export interface Trace {
  name: string;
  vars: string[];
  states: Record<string, unknown>[];
}
export function value(v: unknown): unknown;
export function traces(dir: string): Trace[];
/** `A`: the arguments of the operations, by the names the model gives them. */
export function play<A>(
  trace: Trace,
  operations: Record<string, (args: A) => unknown>,
): Promise<void>;
