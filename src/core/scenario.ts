import { t } from "../say.ts";

/** What a person does and gets, from end to end. What is written beneath it is for people and the AI. */
export interface Scenario {
  number: number;
  name: string;
}

/** Reads scenarios.md: a numbered line that is not indented is a scenario. */
export function parseScenarios(source: string): Scenario[] {
  const out = source.split("\n").flatMap((line) => {
    const m = /^(\d+)\.\s+(.+?)\s*$/.exec(line);
    return m?.[1] && m[2] ? [{ number: Number(m[1]), name: m[2] }] : [];
  });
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
