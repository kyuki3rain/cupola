export interface Trace {
  name: string;
  vars: string[];
  states: Record<string, unknown>[];
}
export function value(v: unknown): unknown;
export function traces(dir: string): Trace[];
// biome-ignore lint/suspicious/noExplicitAny: the arguments are the product's own
export function play(
  trace: Trace,
  operations: Record<string, (args: any) => unknown>,
): Promise<void>;
