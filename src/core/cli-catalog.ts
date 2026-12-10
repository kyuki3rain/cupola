import { readFileSync } from "node:fs";
import type { Io } from "../io.js";
import { catalogNew, catalogTemplate, decisionsTemplate } from "./catalog.js";
import { type Host, urlSuffix, urlsOf, withUrls } from "./cli-host.js";
import { input, runCommand, seconds, show, type WorkOptions } from "./cli-work.js";
import { appendEvent, openCtx } from "./ctx.js";
import { configuredComponents } from "./epic.js";
import { runNextCatalog, runRecordCatalog } from "./run-catalog.js";
import { loadState } from "./state.js";

/** `cupola catalog ...`, and the runs of a catalog (`run next|record <catalog>`). */

/** The cases a work serves are linked once it exists, as `epic new --serves` does. */
async function serve(io: Io, opts: WorkOptions, work: string, cases: string[]) {
  const ctx = await openCtx(io, opts.session);
  for (const c of cases) await appendEvent(ctx, "case.linked", { kind: "case", id: c }, { work });
}

export async function catalogCommand(
  io: Io,
  sub: string | undefined,
  rest: string[],
  opts: WorkOptions & { serves?: string[] | undefined },
): Promise<number> {
  switch (sub) {
    case "template":
      io.out(catalogTemplate().trimEnd());
      return 0;
    case "decisions":
      io.out(decisionsTemplate().trimEnd());
      return 0;
    case "new": {
      const component = rest[0];
      if (!component) throw new Error("catalog new takes <component> [--decisions <file>]");
      const ctx = await openCtx(io, opts.session);
      if (opts.serves && opts.serves.length > 0) {
        const st = await loadState(ctx, { ingest: false });
        for (const c of opts.serves) {
          const found = st.derived.cases[c];
          if (!found) throw new Error(`no case ${c} in the log`);
          if (found.state === "resolved") throw new Error(`case ${c} is resolved already`);
        }
      }
      const r = await catalogNew(ctx, component, {
        from: opts.from ?? "a request",
        known: await configuredComponents(ctx.root),
        ...(opts.decisions ? { decisions: readFileSync(opts.decisions, "utf8") } : {}),
      });
      if (opts.serves && opts.serves.length > 0) await serve(io, opts, r.work, opts.serves);
      show(
        io,
        opts,
        r,
        `catalog ${r.work} created for ${component} (${r.decisions} decisions); it passes only G2. Next: cupola-run ${r.work}`,
      );
      return 0;
    }
    default:
      throw new Error("catalog takes new <component> | template | decisions");
  }
}

/**
 * `run next|record <work>` without a spec: a catalog is its own runner (the one level), an epic
 * is the session's view. An operation is never run: a person walks through it (`cupola-operate`).
 */
export async function runRouted(
  io: Io,
  sub: string | undefined,
  target: string | undefined,
  opts: WorkOptions,
  host?: Host,
): Promise<number> {
  if (target && !target.includes("/") && (sub === "next" || sub === "record")) {
    const ctx = await openCtx(io, opts.session);
    const w = (await loadState(ctx, { ingest: false })).derived.works[target];
    if (w?.kind === "operation")
      throw new Error(
        `${target} is an operation: a person walks through it with cupola-operate; it is not run`,
      );
    if (w?.kind === "catalog") {
      const session = opts.session ?? io.env?.CUPOLA_SESSION;
      if (!session)
        throw new Error(
          `run ${sub} takes --session <id> (or CUPOLA_SESSION): the right to run is held by a session`,
        );
      const own = await openCtx(io, session);
      if (sub === "next") {
        const next = await runNextCatalog(own, target, {
          timeoutSeconds: seconds(opts.timeout, "--timeout", 0),
          intervalSeconds: seconds(opts.interval, "--interval", 5) || 5,
        });
        const r = "opened" in next ? withUrls(next, (await host?.reconcile())?.urls ?? {}) : next;
        show(
          io,
          opts,
          r,
          `${target}: ${r.kind}${"phase" in r ? ` ${r.phase}` : "reason" in r ? ` (${r.reason})` : ""}${urlSuffix(urlsOf(r))}`,
        );
        return 0;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(await input(io, opts.file));
      } catch (error) {
        throw new Error(`the outcome is not JSON: ${(error as Error).message}`);
      }
      const r = await runRecordCatalog(own, target, raw);
      show(
        io,
        opts,
        r,
        `recorded ${r.phase}: ${r.outcome}; next: ${(r.next as { kind: string }).kind}`,
      );
      return 0;
    }
  }
  return runCommand(io, sub, target, opts, host);
}
