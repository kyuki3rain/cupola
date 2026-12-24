import { t } from "../say.ts";
/** A flow through behaviors: each step is one example, run in order on one running component. */
export interface Scenario {
  number: number;
  name: string;
  steps: { behavior: string; example: string }[];
}

/**
 * Reads scenarios.md: a numbered line per scenario, then one indented line per step,
 * `- <entrance>/<behavior>: <example name>`. Every other line is prose and ignored.
 */
export function parseScenarios(source: string): Scenario[] {
  const out: Scenario[] = [];
  for (const line of source.split("\n")) {
    const head = /^(\d+)\.\s+(.+?)\s*$/.exec(line);
    if (head?.[1] && head[2]) {
      out.push({ number: Number(head[1]), name: head[2], steps: [] });
      continue;
    }
    const step = /^\s+[-*]\s+([^\s:]+\/[^\s:]+):\s*(.+?)\s*$/.exec(line);
    const current = out.at(-1);
    if (step?.[1] && step[2] && current)
      current.steps.push({ behavior: step[1], example: step[2] });
  }
  const numbers = out.map((s) => s.number);
  const twice = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (twice !== undefined)
    throw new Error(
      t(
        `scenarios.md: there are two scenarios ${twice}`,
        `scenarios.md: シナリオ ${twice} が二つあります`,
      ),
    );
  return out;
}
