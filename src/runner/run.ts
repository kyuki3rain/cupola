import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { BEHAVIORS, type Behavior, parseBehavior } from "../core/behavior.ts";
import type { Scenario } from "../core/scenario.ts";
import { run } from "../exec.ts";
import { t } from "../say.ts";
import { type Driver, SetupError } from "./driver.ts";
import { httpDriver } from "./http.ts";
import { stdioDriver } from "./stdio.ts";
import { webDriver } from "./web.ts";

export function driverFor(config: Config, cwd: string): Driver {
  if (config.driver === "http") return httpDriver(config.start, cwd);
  if (config.driver === "stdio") return stdioDriver(config.start, cwd);
  return webDriver(config.start, cwd);
}

/** Every behavior in a checkout, in path order. */
export async function loadBehaviors(cwd: string): Promise<Behavior[]> {
  const out: Behavior[] = [];
  const dir = join(cwd, BEHAVIORS);
  const entrances = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entrances
    .filter((x) => x.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const files = (await readdir(join(dir, e.name))).filter((f) => /\.ya?ml$/.test(f)).sort();
    for (const f of files) {
      const id = `${e.name}/${f.replace(/\.ya?ml$/, "")}`;
      out.push(parseBehavior(id, await readFile(join(dir, e.name, f), "utf8")));
    }
  }
  return out;
}

export interface Failure {
  /** The behavior, or the scenario's step. */
  where: string;
  why: string;
}

export interface Result {
  behaviors: { id: string; label: string; failures: Failure[] }[];
  scenarios: { number: number; name: string; failure?: Failure }[];
  /** The product's own tests, when the configuration names them. */
  product?: ProductResult;
}

export interface ProductResult {
  command: string;
  passed: boolean;
  output: string;
}

export const green = (r: Result) =>
  r.behaviors.every((b) => b.failures.length === 0) &&
  r.scenarios.every((s) => !s.failure) &&
  r.product?.passed !== false;

/** Runs the product's own tests in a checkout; only their exit code counts. */
export async function runProductTests(command: string, cwd: string): Promise<ProductResult> {
  const r = await run("sh", ["-c", command], { cwd, group: true });
  return { command, passed: r.code === 0, output: `${r.stdout}${r.stderr}` };
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Runs each behavior's examples, each on a fresh component, then each scenario on one component,
 * its steps taken from `steps`.
 */
export async function runAll(
  driver: Driver,
  behaviors: Behavior[],
  scenarios: Scenario[],
  steps: Behavior[] = behaviors,
): Promise<Result> {
  const result: Result = { behaviors: [], scenarios: [] };
  try {
    for (const b of behaviors) {
      const failures: Failure[] = [];
      for (const ex of b.examples) {
        const session = await driver.open().catch((e) => e as Error);
        if (session instanceof SetupError) throw session;
        if (session instanceof Error) {
          failures.push({ where: `${b.id}: ${ex.name}`, why: session.message });
          continue;
        }
        try {
          for (const input of ex.before) await session.send(input);
          const why = await session.check(ex.output, await session.send(ex.input));
          if (why) failures.push({ where: `${b.id}: ${ex.name}`, why });
        } catch (e) {
          failures.push({ where: `${b.id}: ${ex.name}`, why: reason(e) });
        } finally {
          await session.close();
        }
      }
      result.behaviors.push({ id: b.id, label: b.label, failures });
    }
    const byId = new Map(steps.map((b) => [b.id, b]));
    for (const s of scenarios) {
      result.scenarios.push({
        number: s.number,
        name: s.name,
        ...(await runScenario(driver, byId, s)),
      });
    }
  } finally {
    await driver.dispose();
  }
  return result;
}

async function runScenario(driver: Driver, byId: Map<string, Behavior>, s: Scenario) {
  const session = await driver.open().catch((e) => e as Error);
  if (session instanceof SetupError) throw session;
  if (session instanceof Error)
    return {
      failure: { where: t(`Scenario ${s.number}`, `シナリオ ${s.number}`), why: session.message },
    };
  try {
    for (const step of s.steps) {
      const where = `${step.behavior}: ${step.example}`;
      const ex = byId.get(step.behavior)?.examples.find((e) => e.name === step.example);
      if (!ex)
        return {
          failure: {
            where,
            why: t("there is no such behavior or example", "そのふるまいか例がありません"),
          },
        };
      const why = await session
        .send(ex.input)
        .then((out) => session.check(ex.output, out))
        .catch(reason);
      if (why) return { failure: { where, why } };
    }
    return {};
  } catch (e) {
    return {
      failure: { where: t(`Scenario ${s.number}`, `シナリオ ${s.number}`), why: reason(e) },
    };
  } finally {
    await session.close();
  }
}

export function describeResult(r: Result): string {
  const lines: string[] = [];
  for (const b of r.behaviors) {
    lines.push(`${b.failures.length === 0 ? "green" : "red  "} ${b.id}（${b.label}）`);
    for (const f of b.failures) lines.push(`        ${f.where}\n${indent(f.why, 10)}`);
  }
  for (const s of r.scenarios) {
    lines.push(
      `${s.failure ? "red  " : "green"} ${t("Scenario", "シナリオ")} ${s.number}. ${s.name}`,
    );
    if (s.failure) lines.push(`        ${s.failure.where}\n${indent(s.failure.why, 10)}`);
  }
  if (r.product) {
    lines.push(
      `${r.product.passed ? "green" : "red  "} ${t("The product's tests", "製品のテスト")} (${r.product.command})`,
    );
    if (!r.product.passed) {
      lines.push(indent(lastLines(r.product.output, 40), 10));
      if (r.product.output.trimEnd().split("\n").length > 40)
        lines.push(
          `        ${t(`(only the end; ${r.product.command} shows it all)`, `（終わりの部分だけです。全部見るには ${r.product.command}）`)}`,
        );
    }
  }
  if (lines.length === 0) lines.push(t("There is nothing to run yet", "流すものがまだありません"));
  return lines.join("\n");
}

/** The end of a long output, where test runners put what failed. */
export const lastLines = (text: string, n: number) =>
  text.trimEnd().split("\n").slice(-n).join("\n");

const indent = (text: string, n: number) =>
  text
    .split("\n")
    .map((l) => " ".repeat(n) + l)
    .join("\n");
