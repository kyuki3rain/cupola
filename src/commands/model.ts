import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { loadCatalog } from "../catalog.js";
import { checkModels, type Problem } from "../check.js";
import { loadConfig } from "../config.js";
import { git } from "../git.js";
import type { Io } from "../io.js";
import {
  firstLines,
  generateTraces,
  modelPath,
  parseModel,
  runModel,
  STATEFUL_NAMES,
  TRACES_ENV,
  tracesDir,
} from "../model.js";
import { repoRoot } from "../repo.js";
import { repoHere } from "./trace.js";

/**
 * `cupola model check [<area>…]`: what `cupola check` checks of the models, and then runs them: each
 * model's examples (`quint test`), and, for a model with state, its `properties` over random runs from
 * `init` by `step` (`quint run`, with a fixed seed). A model that fails says what it is, not the code.
 */
export async function modelCheck(io: Io, only: string[], opts: { json: boolean }): Promise<number> {
  const root = await repoRoot(io.cwd);
  const config = await loadConfig(root);
  const repo = await repoHere(io, root, config);
  const all = await loadCatalog(root, config, repo);
  const unknown = only.filter((name) => !all.some((a) => a.area === name));
  if (unknown.length > 0)
    throw new Error(
      `no area ${unknown.join(", ")} in this repository: a model is checked with its area file, <area>.md beside it`,
    );
  const areas = only.length > 0 ? all.filter((a) => only.includes(a.area)) : all;
  const problems: Problem[] = (await checkModels(root, areas, config, repo)).filter(
    (p) => !p.message.startsWith("no area "), // a stray model is the whole repository's, for `check`
  );
  const ran: {
    area: string;
    path: string;
    examples: "passed" | "failed";
    properties?: "held" | "violated";
  }[] = [];
  for (const a of areas) {
    const path = modelPath(a);
    if (a.entries.length === 0 || !existsSync(`${root}/${path}`)) continue;
    if (problems.some((p) => p.file === path)) continue;
    const parsed = await parseModel(root, path);
    const missing = STATEFUL_NAMES.filter((n) => !parsed.names.has(n));
    if (!parsed.stateful || missing.length > 0) {
      problems.push({
        file: path,
        message: `a model has state (a var) and declares ${STATEFUL_NAMES.join(", ")}, so that its traces can be replayed; ${parsed.stateful ? `missing ${missing.join(", ")}` : "it has no var"}`,
      });
      continue;
    }
    const r = await runModel(root, path, parsed);
    if (r.test.code !== 0)
      problems.push({ file: path, message: `an example fails: ${firstLines(r.test.out, 6)}` });
    if (r.run && r.run.code !== 0)
      problems.push({
        file: path,
        message: `a property is violated: ${firstLines(r.run.out, 12)}`,
      });
    ran.push({
      area: a.area,
      path,
      examples: r.test.code === 0 ? "passed" : "failed",
      ...(r.run ? { properties: r.run.code === 0 ? "held" : "violated" } : {}),
    });
  }
  const ok = problems.every((p) => p.severity === "warning");
  if (opts.json) io.out(JSON.stringify({ ok, models: ran, problems }));
  else {
    for (const m of ran)
      io.out(
        `${m.path}: examples ${m.examples}${m.properties ? `, properties ${m.properties}` : ""}`,
      );
    for (const p of problems) io.out(`${p.file}${p.line ? `:${p.line}` : ""}: ${p.message}`);
    if (ran.length === 0 && problems.length === 0) io.out("No models to check.");
  }
  return ok ? 0 : 1;
}

/**
 * The files outside the catalog that tag a conformance test of the area: `@model <area>`. Markdown is
 * never a test (a note that names the tag is not one), as with `@req`.
 */
async function conformanceTests(root: string, area: string, behavior: string): Promise<string[]> {
  const out = await git(root, [
    "grep",
    "--untracked",
    "-l",
    "-I",
    "-F",
    "-e",
    `@model ${area}`,
    "--",
    ".",
    ":!*.md",
  ]).catch(() => "");
  const word = new RegExp(`@model ${area.replace(/[-]/g, "\\-")}(?![A-Za-z0-9_-])`);
  const found: string[] = [];
  for (const file of out.split("\n").filter((f) => f !== "" && !f.startsWith(`${behavior}/`)))
    if (word.test(await readFile(join(root, file), "utf8"))) found.push(file);
  return found;
}

/**
 * `cupola model traces [<area>…] [--check]`: writes each model's traces beside it
 * (`<area>.traces/`), for its conformance test to replay against the code; with `--check`, writes
 * nothing and checks instead that the committed traces are what the model gives now and that a test
 * tagged `@model <area>` replays them.
 */
export async function modelTraces(
  io: Io,
  only: string[],
  opts: {
    json: boolean;
    check: boolean;
    /** Another model file to take the traces from (a mutant): one area only. */
    model?: string | undefined;
    /** Where to write them instead of beside the model. */
    out?: string | undefined;
  },
): Promise<number> {
  const root = await repoRoot(io.cwd);
  const config = await loadConfig(root);
  const repo = await repoHere(io, root, config);
  const all = await loadCatalog(root, config, repo);
  const unknown = only.filter((name) => !all.some((a) => a.area === name));
  if (unknown.length > 0)
    throw new Error(
      `no area ${unknown.join(", ")} in this repository: a model is checked with its area file, <area>.md beside it`,
    );
  if ((opts.model || opts.out) && only.length !== 1)
    throw new Error("--model and --out take traces of one area: name it");
  if ((opts.model || opts.out) && opts.check)
    throw new Error("--check reads the traces beside the model");
  const areas = (only.length > 0 ? all.filter((a) => only.includes(a.area)) : all).filter(
    (a) => a.entries.length > 0 && existsSync(join(root, modelPath(a))),
  );
  const problems: Problem[] = [];
  const written: { area: string; dir: string; traces: number; tests?: string[] }[] = [];
  for (const a of areas) {
    const path = opts.model ? relative(root, resolve(io.cwd, opts.model)) : modelPath(a);
    const dir = opts.out ? relative(root, resolve(io.cwd, opts.out)) : tracesDir(a);
    const parsed = await parseModel(root, path);
    if (parsed.errors.length > 0) {
      for (const message of parsed.errors) problems.push({ file: path, message });
      continue;
    }
    const { files, problems: failed } = await generateTraces(
      root,
      path,
      parsed,
      opts.model !== undefined,
    );
    for (const message of failed) problems.push({ file: path, message });
    if (failed.length > 0) continue;
    if (!opts.check) {
      await rm(join(root, dir), { recursive: true, force: true });
      await mkdir(join(root, dir), { recursive: true });
      for (const [name, text] of files) await writeFile(join(root, dir, name), text);
      written.push({ area: a.area, dir, traces: files.size });
      continue;
    }
    const committed = existsSync(join(root, dir))
      ? (await readdir(join(root, dir))).filter((f) => f.endsWith(".itf.json")).sort()
      : [];
    let stale = committed.length !== files.size;
    for (const name of committed) {
      if (stale) break;
      const want = files.get(name);
      stale = want === undefined || want !== (await readFile(join(root, dir, name), "utf8"));
    }
    if (stale)
      problems.push({
        file: dir,
        message: `${committed.length === 0 ? "no traces" : "the traces are not what the model gives now"}: run \`cupola model traces ${a.area}\``,
      });
    const tests = await conformanceTests(root, a.area, config.paths.behavior);
    if (tests.length === 0)
      problems.push({
        file: path,
        message: `no conformance test: tag a test that replays ${dir}/ against the code with @model ${a.area} (${TRACES_ENV} names another directory when set)`,
      });
    written.push({ area: a.area, dir, traces: files.size, tests });
  }
  const ok = problems.length === 0;
  if (opts.json) io.out(JSON.stringify({ ok, models: written, problems }));
  else {
    for (const w of written)
      io.out(
        opts.check
          ? `${w.dir}: ${w.traces} traces, replayed by ${w.tests?.join(", ") || "no test"}`
          : `${w.dir}: wrote ${w.traces} traces`,
      );
    for (const p of problems) io.out(`${p.file}${p.line ? `:${p.line}` : ""}: ${p.message}`);
    if (written.length === 0 && problems.length === 0) io.out("No models.");
  }
  return ok ? 0 : 1;
}
