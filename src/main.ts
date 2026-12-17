import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { doctor } from "./commands/doctor.js";
import { initCommand, updateCommand } from "./commands/install.js";
import { modelCheck, modelTraces } from "./commands/model.js";
import { setup } from "./commands/setup.js";
import { check, trace } from "./commands/trace.js";
import { workspaceSetup } from "./commands/workspace.js";
import { worktree, worktreeRemove } from "./commands/worktree.js";
import { CONDITIONS_USAGE, FLOW_USAGE, flowCommand } from "./core/cli.js";
import { forgetRemotes } from "./git.js";
import { type Io, terminalIo } from "./io.js";
import { templateKinds, templatePath } from "./templates.js";
import { version } from "./version.js";

const USAGE = `Usage: cupola <command> [options]

The flow (docs/model.md): cases, epics, specs, catalogs and operations, their gates, and what the AI and people say about them. Every command reads and writes the event log.

${FLOW_USAGE}
Conditions of \`wait --until\`:
${CONDITIONS_USAGE}

Setting a project up and keeping it:
  init                       Write .cupola/config.json and install Cupola (--config-file <file>, or --hub, --component name[:path[:role]], --language, --tracker). The dialogue is the cupola-init skill
  update                     Install or update Cupola's files (--keep <path>, --take-new <path> for local edits; a directory chooses every file under it)
  doctor                     Validate the configuration and its copies, managed files edited here, Claude Code's permissions and limits, e2e environments; repositories still to set up are listed as pending (--host: also the code host's authentication and squash merges)
  setup claude|host          What Claude Code and the code host need, item by item (--apply makes the items it can; claude: --scope project|local|user, --subagents <n>)
  workspace setup            Clone the other repositories under the hub (several repositories)
  worktree <name>            Create or find the worktree of work done outside the flow, on cupola/<name> (--from <ref>; --component <name> for that component's repository; --remove after the merge)
  template <kind>            Print a template (case, epic, report, changes/doc, steering/e2e, …)
  trace [<area>]             Requirements → tests → latest results (--index regenerates the catalog index)
  check                      Self-check the catalog and Cupola documents before opening a change
  model check [<area>…]      Run the catalog's behavior models: their examples, and their properties over random runs
  model traces [<area>…]     Write each model's traces for its conformance test (--check: they are current and replayed)

Options:
  --json             Print machine-readable output (commands called by skills)
  --session <id>     The session running the work (or CUPOLA_SESSION)
  -h, --help
  -v, --version`;

/** The commands of the flow; their options are read here, their meaning is src/core. */
const FLOW = new Set([
  "append",
  "status",
  "wait",
  "sync",
  "choose",
  "say",
  "interpret",
  "ask",
  "change",
  "case",
  "epic",
  "operation",
  "catalog",
  "run",
  "adr",
  "runbook",
]);

export type { Io };

export async function main(argv: string[], given: Io): Promise<number> {
  forgetRemotes();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      json: { type: "boolean" },
      session: { type: "string" },
      file: { type: "string" },
      until: { type: "string" },
      by: { type: "string" },
      reason: { type: "string" },
      why: { type: "string" },
      text: { type: "string" },
      source: { type: "string" },
      kind: { type: "string" },
      spec: { type: "string" },
      blocked: { type: "string" },
      resource: { type: "string" },
      resolved: { type: "boolean" },
      "not-solved": { type: "boolean" },
      withdrawn: { type: "boolean" },
      ready: { type: "boolean" },
      "with-next": { type: "boolean" },
      serves: { type: "string", multiple: true },
      decisions: { type: "string" },
      param: { type: "string", multiple: true },
      timeout: { type: "string" },
      interval: { type: "string" },
      from: { type: "string" },
      "from-file": { type: "string" },
      note: { type: "string" },
      title: { type: "string" },
      "body-file": { type: "string" },
      "applies-to": { type: "string", multiple: true },
      index: { type: "boolean" },
      check: { type: "boolean" },
      model: { type: "string" },
      out: { type: "string" },
      host: { type: "boolean" },
      apply: { type: "boolean" },
      scope: { type: "string" },
      subagents: { type: "string" },
      keep: { type: "string", multiple: true },
      "take-new": { type: "string", multiple: true },
      hub: { type: "string" },
      component: { type: "string", multiple: true },
      language: { type: "string" },
      tracker: { type: "string" },
      "config-file": { type: "string" },
      remove: { type: "boolean" },
    },
  });
  const [command] = positionals;
  const json = values.json === true;
  // JSON is printed as it is; anything for a person to read has control characters taken out.
  const io = json ? given : terminalIo(given);
  const usage = (line: string) => {
    io.err(`Usage: ${line}\n\n${USAGE}`);
    return 1;
  };
  const guard = async (f: () => Promise<number>) => {
    try {
      return await f();
    } catch (error) {
      return fail(io, json, error);
    }
  };
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

  if (values.version) {
    io.out(version());
    return 0;
  }
  if (values.help || command === undefined) {
    io.out(USAGE);
    return command === undefined && !values.help ? 1 : 0;
  }

  if (FLOW.has(command)) {
    return guard(() =>
      flowCommand(io, positionals, {
        json,
        file: str(values.file),
        until: str(values.until),
        by: str(values.by),
        session: str(values.session),
        timeout: str(values.timeout),
        interval: str(values.interval),
        from: str(values.from),
        fromFile: str(values["from-file"]),
        note: str(values.note),
        reason: str(values.reason),
        why: str(values.why),
        text: str(values.text),
        source: str(values.source),
        kind: str(values.kind),
        spec: str(values.spec),
        blocked: str(values.blocked),
        resource: str(values.resource),
        resolved: values.resolved === true,
        notSolved: values["not-solved"] === true,
        withdrawn: values.withdrawn === true,
        ready: values.ready === true,
        withNext: values["with-next"] === true,
        serves: list(values.serves),
        decisions: str(values.decisions),
        params: list(values.param),
        appliesTo: list(values["applies-to"]),
        title: str(values.title),
        bodyFile: str(values["body-file"]),
      }),
    );
  }

  switch (command) {
    case "init":
    case "update": {
      const opts = {
        json,
        keep: list(values.keep),
        takeNew: list(values["take-new"]),
        hub: str(values.hub),
        components: list(values.component),
        language: str(values.language),
        tracker: str(values.tracker),
        configFile: str(values["config-file"]),
      };
      return guard(() => (command === "init" ? initCommand(io, opts) : updateCommand(io, opts)));
    }
    case "setup": {
      const what = positionals[1];
      if (!what) return usage("cupola setup claude|host [--apply]");
      return guard(() =>
        setup(io, what, {
          json,
          apply: values.apply === true,
          scope: str(values.scope),
          subagents: str(values.subagents),
        }),
      );
    }
    case "workspace": {
      if (positionals[1] !== "setup") return usage("cupola workspace setup");
      return guard(() => workspaceSetup(io, { json }));
    }
    case "doctor":
      return doctor(io, json, values.host === true);
    case "worktree": {
      const [, name] = positionals;
      if (!name) return usage("cupola worktree <name> [--from <ref> | --remove]");
      const component = list(values.component)[0];
      return guard(() =>
        values.remove === true
          ? worktreeRemove(io, name, { json, component })
          : worktree(io, name, { json, from: str(values.from), component }),
      );
    }
    case "trace": {
      const [, area] = positionals;
      return guard(() => trace(io, area, { json, index: values.index === true }));
    }
    case "check":
      return guard(() => check(io, { json }));
    case "model": {
      if (positionals[1] === "check")
        return guard(() => modelCheck(io, positionals.slice(2), { json }));
      if (positionals[1] === "traces")
        return guard(() =>
          modelTraces(io, positionals.slice(2), {
            json,
            check: values.check === true,
            model: str(values.model),
            out: str(values.out),
          }),
        );
      return usage("cupola model check|traces [<area>…] [--check]");
    }
    case "template": {
      const [, kind] = positionals;
      if (!kind)
        return usage(
          `cupola template <kind>; kinds: ${[...templateKinds().keys()].sort().join(", ")}`,
        );
      return guard(async () => {
        const path = templatePath(kind);
        io.out(json ? JSON.stringify({ kind, path }) : readFileSync(path, "utf8").trimEnd());
        return 0;
      });
    }
    default:
      io.err(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function fail(io: Io, json: boolean, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (json) io.out(JSON.stringify({ error: message }));
  else io.err(message);
  return 1;
}
