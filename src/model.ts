import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Area } from "./catalog.js";

/**
 * The behavior model of a catalog area (docs/guide.md, "Behavior models"): `<area>.qnt`, in Quint,
 * beside `<area>.md`. The area tells people what the component does; its model says it precisely
 * enough to run. Every entry names what in the model states it (`model: <name>`), or says which kind
 * of behavior a model cannot hold (`model: none: <kind>: <why>`).
 */

/** The kinds of behavior no model holds: how it looks, what another system does, and how long it takes. */
export const NONE_KINDS = ["appearance", "external", "timing"] as const;

/** `<name>[, <name>…]` or `none: <kind>: <why>`. */
export type ModelRef = { names: string[] } | { none: string; why: string };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** An entry's `model:` value, or a message saying what is wrong with it. */
export function parseModelRef(value: string): ModelRef | string {
  const none = /^none:\s*([a-z-]+)\s*:\s*(.*)$/.exec(value);
  if (none) {
    const kind = none[1] ?? "";
    const why = (none[2] ?? "").trim();
    if (!(NONE_KINDS as readonly string[]).includes(kind))
      return `model: none takes one of ${NONE_KINDS.join(", ")}, not ${kind}`;
    if (why === "") return "model: none needs a reason after the kind";
    return { none: kind, why };
  }
  if (value.startsWith("none"))
    return `model: none is written none: <${NONE_KINDS.join("|")}>: <why>`;
  const names = value.split(",").map((n) => n.trim());
  const bad = names.find((n) => !NAME.test(n));
  if (bad !== undefined) return `model: "${bad}" is not a name in the model`;
  return { names };
}

/** The model file of an area. */
export function modelPath(area: Pick<Area, "dir" | "area">): string {
  return `${area.dir}/${area.area}.qnt`;
}

/** The Quint command line, as installed with Cupola. */
function quintMain(): string {
  const require = createRequire(import.meta.url);
  const pkg = require.resolve("@informalsystems/quint/package.json");
  const bin = (
    JSON.parse(require("node:fs").readFileSync(pkg, "utf8")) as {
      bin: Record<string, string> | string;
    }
  ).bin;
  const rel = typeof bin === "string" ? bin : (bin.quint ?? Object.values(bin)[0] ?? "");
  return join(dirname(pkg), rel);
}

export interface QuintResult {
  code: number;
  out: string;
}

/** Runs Quint with these arguments in `cwd`; never throws on a failing check. */
export function quint(cwd: string, args: string[], timeoutMs = 300_000): Promise<QuintResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [quintMain(), ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, out: `${stdout}${stderr}`.trim() });
      },
    );
  });
}

export interface ParsedModel {
  /** The module of the file: a model holds exactly one. */
  module?: string;
  /** Every name the module declares. */
  names: Set<string>;
  /** Whether it has state (`var`): then it has `init`, `step`, and `properties` to check. */
  stateful: boolean;
  /** What Quint could not parse, one line each. */
  errors: string[];
}

/** The names a model declares, from Quint's own parser. */
export async function parseModel(root: string, path: string): Promise<ParsedModel> {
  const dir = await mkdtemp(join(tmpdir(), "cupola-model-"));
  try {
    const out = join(dir, "parsed.json");
    const r = await quint(root, ["parse", path, "--out", out]);
    if (existsSync(out)) {
      const failed = (
        JSON.parse(await readFile(out, "utf8")) as {
          errors?: { explanation: string; locs?: { start?: { line?: number } }[] }[];
        }
      ).errors;
      if (failed && failed.length > 0)
        return {
          names: new Set(),
          stateful: false,
          errors: failed.map((e) => {
            const line = e.locs?.[0]?.start?.line;
            // Quint counts lines from 0.
            return `${line === undefined ? "" : `line ${line + 1}: `}${e.explanation}`;
          }),
        };
    }
    if (r.code !== 0 || !existsSync(out))
      return {
        names: new Set(),
        stateful: false,
        errors: [firstLines(r.out) || "quint could not parse it"],
      };
    const ir = JSON.parse(await readFile(out, "utf8")) as {
      modules: { name: string; declarations: { name?: string; kind?: string }[] }[];
    };
    if (ir.modules.length !== 1)
      return {
        names: new Set(),
        stateful: false,
        errors: [`a model holds one module; this one has ${ir.modules.length}`],
      };
    const m = ir.modules[0] as (typeof ir.modules)[number];
    return {
      module: m.name,
      names: new Set(m.declarations.flatMap((d) => (d.name ? [d.name] : []))),
      stateful: m.declarations.some((d) => d.kind === "var"),
      errors: [],
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The first lines of Quint's output, for a problem's message. */
export function firstLines(text: string, n = 3): string {
  return text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "")
    .slice(0, n)
    .join(" | ");
}

/** What a stateful model declares, so that it can be run. */
export const STATEFUL_NAMES = ["init", "step", "properties"] as const;

/** How hard `cupola model check` tries: fixed, so that a check gives the same answer each time. */
export const RUN = { samples: 500, steps: 20, seed: "0x5eed" } as const;

export interface ModelCheck {
  path: string;
  /** `quint test`: the examples in the model (`run <name>Test`). */
  test: QuintResult;
  /** `quint run` of `properties` from `init` by `step`; absent for a model with no state. */
  run?: QuintResult;
}

/** Runs a model: its examples, and its properties over random runs when it has state. */
export async function runModel(
  root: string,
  path: string,
  parsed: ParsedModel,
): Promise<ModelCheck> {
  const test = await quint(root, ["test", path, "--seed", RUN.seed]);
  if (!parsed.stateful) return { path, test };
  const run = await quint(root, [
    "run",
    path,
    "--backend",
    "typescript",
    "--init",
    "init",
    "--step",
    "step",
    "--invariant",
    "properties",
    "--max-samples",
    String(RUN.samples),
    "--max-steps",
    String(RUN.steps),
    "--seed",
    RUN.seed,
  ]);
  return { path, test, run };
}
