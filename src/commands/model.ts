import { existsSync } from "node:fs";
import { loadCatalog } from "../catalog.js";
import { checkModels, type Problem } from "../check.js";
import { loadConfig } from "../config.js";
import type { Io } from "../io.js";
import { firstLines, modelPath, parseModel, runModel, STATEFUL_NAMES } from "../model.js";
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
  if (unknown.length > 0) throw new Error(`no area ${unknown.join(", ")} in this repository`);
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
    if (parsed.stateful) {
      const missing = STATEFUL_NAMES.filter((n) => !parsed.names.has(n));
      if (missing.length > 0) {
        problems.push({
          file: path,
          message: `has state, so it declares ${STATEFUL_NAMES.join(", ")}; missing ${missing.join(", ")}`,
        });
        continue;
      }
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
