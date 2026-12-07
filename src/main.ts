import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { listAdrs, renderAdrList } from "./adr.js";
import {
  changeAnswer,
  changeChecks,
  changeClose,
  changeDraft,
  changeFeedback,
  changeMerge,
  changeOpen,
  changeReady,
  changeReview,
  changeShow,
} from "./commands/change.js";
import { epicAbort, epicBranch, epicSync } from "./commands/epic.js";
import { executionRecord, executionStart } from "./commands/execution.js";
import { initCommand, updateCommand } from "./commands/install.js";
import { listLocks } from "./commands/locks.js";
import {
  reactionAdd,
  reactionList,
  reactionReply,
  tryRemove,
  tryStart,
} from "./commands/reaction.js";
import { runEnd, runFinish, runNext, runRecord } from "./commands/run.js";
import { claudeItems, SQUASH_JQ, setup } from "./commands/setup.js";
import { specInit } from "./commands/spec.js";
import { status } from "./commands/status.js";
import { check, trace } from "./commands/trace.js";
import { wait } from "./commands/wait.js";
import { workClose, workFile, workList, workLog, workReopen, workShow } from "./commands/work.js";
import { cloneUrl, workspaceSetup } from "./commands/workspace.js";
import { worktree, worktreeRemove } from "./commands/worktree.js";
import {
  CONFIG_PATH,
  type Config,
  ConfigError,
  cloneUrlOf,
  DEFAULT_PATHS,
  hostKindOf,
  loadConfig,
  parseConfig,
  resolveComponents,
} from "./config.js";
import { CORE_GROUP, coreCommand } from "./core/cli.js";
import { today } from "./day.js";
import { E2E_PROFILE, parseProfile } from "./e2e.js";
import { CC_SDD_VERSION, ENGINE_LANGUAGE, specPath } from "./engine/cc-sdd.js";
import { forgetRemotes, git, type NetworkLimits, originDefaultBranch } from "./git.js";
import { gh } from "./host/github.js";
import { readManifest } from "./install.js";
import { type Io, terminalIo } from "./io.js";
import { repoRoot } from "./repo.js";
import { templateKinds, templatePath } from "./templates.js";
import { version } from "./version.js";
import {
  identifyRepo,
  NotClonedError,
  reposOf,
  slugsOf,
  type Workspace,
  workspace,
} from "./workspace.js";

const USAGE = `Usage: cupola <command> [options]

Commands:
  init                       Write .cupola/config.json and install Cupola (--config-file <file>, or --hub, --component name[:path[:role]], --language, --tracker, --reviewer). The dialogue is the cupola-init skill
  setup claude|host          What Claude Code and the code host need, item by item (--apply makes the items it can; claude: --scope project|local, --subagents <n>)
  update                     Install or update Cupola's files (--keep <path>, --take-new <path> for local edits; a directory chooses every file under it)
  doctor                     Validate the configuration and its copies, managed files edited here, Claude Code's permissions and limits, e2e environments; repositories still to set up are listed as pending (--host: also the code host's authentication and squash merges)
  workspace setup            Clone the other repositories under the hub (several repositories)
  run next <work>            The next phase of a work item and what it is given
  run record <work>          Record a phase's outcome (--outcome <file>)
  run finish <work>          File case drafts, remove the record, describe the change, mark it ready (--body-file <file>)
  run end <work>             Carry out a card that ends the run: abort, or file a case (to-case)
  worktree <work>            Create or find the work's worktree (--from <ref>; --epic-branch for an epic's own; --remove after the merge; --component <name> for work in that component's repository)
  change open <work>         Push the work's branch and open its change, a draft unless --ready (--title, --body-file)
  change show <work>         The work's change (--release: the epic's release, from any branch)
  change draft <work>        Turn the change back into a draft: after a No-Go, or an epic's change while cards are open (--body-file: describe it anew)
  change ready <work>        Mark the change ready for its gate: an epic's change once no card is open (--body-file: describe it anew)
  change close <work>        Close the change without merging, its branch kept (--body-file <why>)
  change merge <work>        For people: merge the ready changes on a git host, each as one commit (--release: the epic's release)
  change review <work>       Ask the configured reviewer to review the change
  change feedback <work>     The reviewer's open feedback, and whether it answered (--since <time>, --wait <seconds>)
  change answer <work>       Answer the reviewer's feedback (--feedback <id> --body-file <file> [--settle])
  reaction list <work>       The reactions of the work's gate (comment, try, No-Go), on its change and from sessions, and which are not processed
  reaction reply <work>      Answer a reaction, which processes it (--reaction <id> --body-file <file>; a session's needs no body)
  reaction add <work>        Keep a reaction given in a session for the next gate (--kind comment|try|no-go [--body-file <words>] [--who <name>])
  try start <work>           A try branch from the change's head, pushed, in a worktree of its own
  try remove <work>          Delete the work's tries once its gate is passed
  change checks <work>       The change's CI result (--wait <seconds>)
  work list                  Every case in the tracker, open and closed
  work show <case>           A case's document
  work file                  File a case or a run's case draft (--body-file <file>)
  work log <case>            Append a line to a case's Log (--body-file <file>)
  work close <case>          Resolution: the problem is gone; log the human's words and close the case (--body-file <file>; --without-epic for a case that needs no work)
  work reopen <case>         Resolution: not solved yet; log why, and the epics judged no longer count (--body-file <file>)
  template <kind>            Print a template this method serves (card, changes/catalog, …)
  trace [<area>]             Requirements → tests → latest results (--index regenerates the catalog index)
  check                      Self-check the catalog and Cupola documents before opening a change
  status <work>              Where a work item stands, whose turn it is, and what comes next (--case: a case only)
  locks [<component>]        The locks on shared e2e environments: who holds each, since when, and the id to take it over
  wait <work>                At start, acceptance, or release: waits, with no model running, until the human merges, reacts, or closes the change, then prints the new status (--timeout <s>, --interval <s>)
  core append|status|sync|wait|choose   The event log and the flow of the model Cupola is moving to (status [<about>]: whose turn and the next step; sync: merges read from git; choose <message> <option> --by <person> [--why <text>])
  core say|interpret|ask                Talk: record a person's words (say <about> --by <person>); how the AI read them (interpret <words>, JSON); an AI to person message (ask <about> --kind <kind>, JSON)
  core change closed                    A change closed by hand, as a hold by the person who closed it (change closed <change> --by <person>)
  core case new|show|list|link|unlink|resolve|template  A person's need and its works: template; new --file <case.md> [--from <text>]; show <case>: text, state, the works' evidence; link|unlink <case> <work>; resolve <case> --by <person> --resolved|--not-solved|--withdrawn [--why <text>]
  core epic new|revise|template         An epic on its own branch with G1 opened (new <id> --file <epic.md> [--from <text>] [--serves <case>]...); a draft rewritten (revise <id>, with --spec <spec>=keep|redo|drop after a rethink); the template
  core runbook template                 The runbook template (what a spec delivered by operation writes)
  core catalog new|template|decisions   A catalog of one component's behavior as it is, passing only G2 (new <component> [--decisions <file>] [--serves <case>]...; run it with \`run next <catalog> --session <id>\`); the area template; the decisions template
  core operation new|show|start|step    An operation follows a released runbook, walked through by a person (new <runbook> --by <person> --param k=v...; show <operation>; start <operation> --by <person>; step <operation> --file <step.json>)
  core run next|record|release|finish|gate|accept|sync|redo  A spec's or a catalog's run (next <work>: the session's view, a catalog's next phase; next <work>/<spec> --session <id>: the next phase; record <work>/<spec> --file <outcome.json>; release (--resource e2e:<environment>|catalog:<component>: free a shared resource); finish <work>: tidy up; accept <work>: the epic's accept phase; gate <work>: open G3; sync <work>[/<spec>]: finish taking in a base; redo <work>/<spec>: back to a phase after a refused G3)
  core adr pending                      The choices that departed from the recommendation and have no ADR yet (--json)
  adr list                   The decision records, newest first, derived from their front matter (--applies-to x,y)
  epic branch <epic>         Create the epic branch of an agreed epic with two or more specs
  epic sync <epic>           Merge origin's default branch into the epic branch
  epic abort <epic>          Carry out an abort: close the epic's changes, record it on its cases (--body-file <reason>)
  execution start <runbook>  Start an execution of an agreed runbook: its record on its own branch, a draft change (--for <epic|case>; --param <name>=<value> for each param, for a case)
  execution record <execution>  Record a step in the human's words (--step <P#|X#> --result done|stopped), or the end (--result finished|given-up, marks the change ready); --body-file <line>
  spec path <spec>           Where the spec engine keeps a spec's documents
  spec init <spec>           Create a spec of an agreed epic on its branch (--epic <epic>)

Options:
  --json             Print machine-readable output (commands called by skills)
  --session <id>     The session running the work (run; or CUPOLA_SESSION)
  --take-over <id>   Release a marker left by a session that died (run next)
  -h, --help
  -v, --version`;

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
      "take-over": { type: "string" },
      outcome: { type: "string" },
      title: { type: "string" },
      "body-file": { type: "string" },
      base: { type: "string" },
      ready: { type: "boolean" },
      release: { type: "boolean" },
      from: { type: "string" },
      index: { type: "boolean" },
      "applies-to": { type: "string", multiple: true },
      remove: { type: "boolean" },
      since: { type: "string" },
      wait: { type: "string" },
      timeout: { type: "string" },
      interval: { type: "string" },
      feedback: { type: "string" },
      reaction: { type: "string" },
      kind: { type: "string" },
      who: { type: "string" },
      settle: { type: "boolean" },
      keep: { type: "string", multiple: true },
      "take-new": { type: "string", multiple: true },
      hub: { type: "string" },
      component: { type: "string", multiple: true },
      language: { type: "string" },
      tracker: { type: "string" },
      reviewer: { type: "string" },
      host: { type: "boolean" },
      "config-file": { type: "string" },
      apply: { type: "boolean" },
      scope: { type: "string" },
      subagents: { type: "string" },
      epic: { type: "string" },
      case: { type: "boolean" },
      "epic-branch": { type: "boolean" },
      step: { type: "string" },
      for: { type: "string" },
      param: { type: "string", multiple: true },
      result: { type: "string" },
      "without-epic": { type: "boolean" },
      file: { type: "string" },
      until: { type: "string" },
      by: { type: "string" },
      reason: { type: "string" },
      why: { type: "string" },
      text: { type: "string" },
      source: { type: "string" },
      spec: { type: "string" },
      blocked: { type: "string" },
      resource: { type: "string" },
      resolved: { type: "boolean" },
      "not-solved": { type: "boolean" },
      withdrawn: { type: "boolean" },
      serves: { type: "string", multiple: true },
      decisions: { type: "string" },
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

  if (values.version) {
    io.out(version());
    return 0;
  }
  if (values.help || command === undefined) {
    io.out(USAGE);
    return command === undefined && !values.help ? 1 : 0;
  }

  switch (command) {
    case CORE_GROUP:
      return guard(() =>
        coreCommand(io, positionals.slice(1), {
          json,
          file: str(values.file),
          until: str(values.until),
          by: str(values.by),
          session: str(values.session),
          timeout: str(values.timeout),
          interval: str(values.interval),
          from: str(values.from),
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
          serves: Array.isArray(values.serves)
            ? values.serves.filter((x): x is string => typeof x === "string")
            : [],
          decisions: str(values.decisions),
          params: Array.isArray(values.param)
            ? values.param.filter((x): x is string => typeof x === "string")
            : [],
        }),
      );
    case "init":
    case "update": {
      const list = (v: unknown) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      const opts = {
        json,
        keep: list(values.keep),
        takeNew: list(values["take-new"]),
        hub: str(values.hub),
        components: list(values.component),
        language: str(values.language),
        tracker: str(values.tracker),
        reviewer: str(values.reviewer),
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
      return doctor(io, values.json === true, values.host === true);
    case "wait": {
      const [, id] = positionals;
      if (!id) return usage("cupola wait <work> [--timeout <seconds>] [--interval <seconds>]");
      return guard(() =>
        wait(io, id, {
          json,
          timeout: values.timeout as string | undefined,
          interval: values.interval as string | undefined,
        }),
      );
    }
    case "status": {
      const [, id] = positionals;
      if (!id) {
        io.err(`Usage: cupola status <work> [--json]\n\n${USAGE}`);
        return 1;
      }
      try {
        return await status(io, id, values.json === true, values.case === true);
      } catch (error) {
        return fail(io, values.json === true, error);
      }
    }
    case "run": {
      const [, sub, id] = positionals;
      const run = { next: runNext, record: runRecord, finish: runFinish, end: runEnd }[sub ?? ""];
      if (!run || !id) {
        io.err(`Usage: cupola run next|record|finish|end <work> [options]\n\n${USAGE}`);
        return 1;
      }
      const opts = {
        json,
        session: str(values.session),
        takeOver: str(values["take-over"]),
        outcome: str(values.outcome),
        bodyFile: str(values["body-file"]),
      };
      return guard(() => run(io, id, opts));
    }
    case "worktree": {
      const [, id] = positionals;
      if (!id) return usage("cupola worktree <work> [--from <ref> | --remove]");
      if (values.remove === true) {
        return guard(() =>
          worktreeRemove(io, id, {
            json,
            epicBranch: values["epic-branch"] === true,
            component: first(values.component),
          }),
        );
      }
      return guard(() =>
        worktree(io, id, {
          json,
          from: str(values.from),
          epicBranch: values["epic-branch"] === true,
          component: first(values.component),
        }),
      );
    }
    case "change": {
      const [, sub, id] = positionals;
      const run = {
        open: changeOpen,
        show: changeShow,
        draft: changeDraft,
        ready: changeReady,
        close: changeClose,
        merge: changeMerge,
        review: changeReview,
        feedback: changeFeedback,
        answer: changeAnswer,
        checks: changeChecks,
      }[sub ?? ""];
      if (!run || !id) {
        return usage(
          "cupola change open|show|draft|ready|close|merge|review|feedback|answer|checks <work> [options]",
        );
      }
      const opts = {
        json,
        title: str(values.title),
        bodyFile: str(values["body-file"]),
        base: str(values.base),
        since: str(values.since),
        wait: str(values.wait),
        feedback: str(values.feedback),
        settle: values.settle === true,
        ready: values.ready === true,
        release: values.release === true,
      };
      return guard(() => run(io, id, opts));
    }
    case "reaction":
    case "try": {
      const [, sub, id] = positionals;
      const run =
        command === "reaction"
          ? { list: reactionList, reply: reactionReply, add: reactionAdd }[sub ?? ""]
          : { start: tryStart, remove: tryRemove }[sub ?? ""];
      if (!run || !id)
        return usage(
          command === "reaction"
            ? "cupola reaction list|reply|add <work> [options]"
            : "cupola try start|remove <work>",
        );
      const opts = {
        json,
        reaction: str(values.reaction),
        kind: str(values.kind),
        who: str(values.who),
        bodyFile: str(values["body-file"]),
      };
      return guard(() => run(io, id, opts));
    }
    case "work": {
      const [, sub, id] = positionals;
      const opts = {
        json,
        bodyFile: str(values["body-file"]),
        withoutEpic: values["without-epic"] === true,
      };
      const line =
        "cupola work list | show <case> | file --body-file <f> | log|close|reopen <case> --body-file <f> (close: --without-epic)";
      if (sub === "list") return guard(() => workList(io, opts));
      if (sub === "file") return guard(() => workFile(io, opts));
      if (sub === "close" && id) return guard(() => workClose(io, id, opts));
      if (sub === "reopen" && id) return guard(() => workReopen(io, id, opts));
      if ((sub === "show" || sub === "log") && id) {
        return guard(() => (sub === "show" ? workShow(io, id, opts) : workLog(io, id, opts)));
      }
      return usage(line);
    }
    case "trace": {
      const [, area] = positionals;
      return guard(() => trace(io, area, { json, index: values.index === true }));
    }
    case "locks": {
      const [, component] = positionals;
      return guard(() => listLocks(io, component, { json }));
    }
    case "check":
      return guard(() => check(io, { json }));
    case "adr": {
      if (positionals[1] !== "list") return usage("cupola adr list [--applies-to <x>[,<y>…]]");
      return guard(async () => {
        const { root, dir } = await adrPlace(io);
        const appliesTo = (values["applies-to"] as string[] | undefined) ?? [];
        const { adrs, problems } = await listAdrs(
          root,
          dir,
          appliesTo
            .flatMap((v) => v.split(","))
            .map((v) => v.trim())
            .filter(Boolean),
        );
        if (json) io.out(JSON.stringify({ adrs, problems }));
        else {
          io.out(renderAdrList(adrs));
          for (const p of problems) io.out(`${p.file}: ${p.message}`);
        }
        return problems.length > 0 ? 1 : 0;
      });
    }
    case "epic": {
      const [, sub, id] = positionals;
      if (sub === "branch" && id) return guard(() => epicBranch(io, id, { json }));
      if (sub === "sync" && id) return guard(() => epicSync(io, id, { json }));
      if (sub === "abort" && id) {
        return guard(() => epicAbort(io, id, { json, bodyFile: str(values["body-file"]) }));
      }
      return usage(
        "cupola epic branch <epic> | epic sync <epic> | epic abort <epic> --body-file <f>",
      );
    }
    case "execution": {
      const [, sub, id] = positionals;
      const opts = {
        json,
        for: str(values.for),
        params: Array.isArray(values.param)
          ? values.param.filter((p): p is string => typeof p === "string")
          : [],
        bodyFile: str(values["body-file"]),
        step: str(values.step),
        result: str(values.result),
      };
      if (sub === "start" && id) return guard(() => executionStart(io, id, opts));
      if (sub === "record" && id) return guard(() => executionRecord(io, id, opts));
      return usage(
        "cupola execution start <runbook> --for <epic|case> [--param <name>=<value>…] | execution record <execution> (--step <P#> --result done|stopped | --result finished|given-up) --body-file <f>",
      );
    }
    case "spec": {
      const [, sub, spec] = positionals;
      if (sub === "init" && spec) {
        return guard(() => specInit(io, spec, { epic: str(values.epic), json }));
      }
      if (sub !== "path" || !spec)
        return usage("cupola spec path <spec> | spec init <spec> --epic <epic>");
      return guard(async () => {
        const root = await repoRoot(io.cwd);
        const path = specPath(spec);
        const exists = existsSync(join(root, path));
        io.out(json ? JSON.stringify({ spec, path, exists }) : path);
        return 0;
      });
    }
    case "template": {
      const [, kind] = positionals;
      if (!kind)
        return usage(
          `cupola template <kind>; kinds: ${[...templateKinds().keys()].sort().join(", ")}`,
        );
      return guard(async () => {
        const path = templatePath(kind);
        // Today comes filled in, in the configured zone, so a record is dated as the CLI dates it.
        const text = readFileSync(path, "utf8").replaceAll("{{YYYY-MM-DD}}", await today(io));
        io.out(json ? JSON.stringify({ kind, path }) : text.trimEnd());
        return 0;
      });
    }
    default:
      io.err(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

/**
 * Where the decision records are: this checkout when it holds them (the hub,
 * or a worktree of it), otherwise the hub's checkout.
 */
async function adrPlace(io: Io): Promise<{ root: string; dir: string }> {
  const root = await repoRoot(io.cwd);
  try {
    const ws = await workspace(io);
    const dir = ws.config.paths.adr;
    return { root: existsSync(join(root, dir)) ? root : ws.hub.main, dir };
  } catch {
    return { root, dir: DEFAULT_PATHS.adr };
  }
}

/** Cupola's own files that the repository's ignore rules would keep out of commits. */
async function ignoredFiles(root: string, config: Config): Promise<string[]> {
  const out: string[] = [];
  const files = [CONFIG_PATH.replaceAll("\\", "/"), ".cupola/manifest.json"];
  // A directory is probed by a document in it: `.cupola/*` with only `!.cupola/config.json`
  // ignores them.
  // Epics, runbooks, ADRs, and acceptance checks are the hub's; outside it, the epics are a copy
  // kept out of git.
  const slug = await identifyRepo(root, config).catch(() => undefined);
  const hub = !slug || slug.toLowerCase() === config.hub.toLowerCase();
  const { behavior, ...hubOnly } = config.paths;
  for (const dir of [behavior, ".cupola/specs", ...(hub ? Object.values(hubOnly) : [])]) {
    const ignored = await git(root, ["check-ignore", "-q", "--no-index", `${dir}/x.md`]).then(
      () => true,
      () => false,
    );
    if (ignored)
      out.push(
        `${dir}/ is ignored by .gitignore: add \`!${dir}/\` so its documents can be committed`,
      );
  }
  for (const path of files) {
    // Exit 0: ignored and not tracked. A tracked file is never reported.
    const ignored = await git(root, ["check-ignore", "-q", path]).then(
      () => true,
      () => false,
    );
    if (ignored)
      out.push(`${path} is ignored by .gitignore: add \`!${path}\` so it can be committed`);
  }
  return out;
}

/**
 * A diagnosis reports a remote that does not answer rather than waiting it out:
 * a short limit and no retry, unlike the calls a run makes.
 */
const DOCTOR_NETWORK: NetworkLimits = { timeoutMs: 15_000, retry: false };

async function doctor(io: Io, json: boolean, host = false): Promise<number> {
  try {
    const root = await repoRoot(io.cwd);
    const config = await loadConfig(root);
    const components = resolveComponents(config);
    const warnings =
      config.verification.test_reports.length === 0
        ? [
            'verification.test_reports is empty: `cupola trace` finds tagged tests but shows no results; list where the test run writes JUnit XML (`node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml`, vitest\'s `--reporter=junit`), e.g. ["reports/*.xml"]',
          ]
        : [];
    warnings.push(...(await engineWarnings(inTree(root), ENGINE_LANGUAGE)));
    if (!existsSync(join(root, ".kiro", "steering", "operations.md"))) {
      warnings.push(
        "no .kiro/steering/operations.md: compatibility, exposure, and unacceptable failures fall back to the safe side",
      );
    }
    const across = await acrossRepositories(io, config);
    warnings.push(...across.warnings);
    warnings.push(...(await e2eWarnings(root, config, across.checkouts, across.here)));
    warnings.push(...(await driftWarnings(root)));
    const claude = await claudeItems(root, {
      home: io.env?.HOME ?? homedir(),
      env: io.env ?? {},
    });
    for (const i of claude) if (i.state === "manual") warnings.push(i.detail);
    const claudeTodo = claude.filter((i) => i.state === "todo");
    // The deny and ask rules are many: counted, not listed.
    const lacking = [
      ...claudeTodo
        .filter((i) => /^(permission|limit) /.test(i.id))
        .map((i) => i.id.replace(/^(permission|limit) /, "")),
      ...(["deny", "ask"] as const).flatMap((list) => {
        const n = claudeTodo.filter((i) => i.id.startsWith(`${list} `)).length;
        return n > 0 ? [`${n} permissions.${list} rule${n > 1 ? "s" : ""}`] : [];
      }),
    ];
    if (lacking.length > 0)
      warnings.push(`Claude Code lacks ${lacking.join(", ")}: \`cupola setup claude\``);
    if (host) warnings.push(...(await hostWarnings(root, config)));
    across.problems.push(...(await ignoredFiles(root, config)));
    // `checkout` is where a component's documents are; `code.checkout`, where its code is when
    // that is another repository mounted in the hub's tree. The code comes first, so that the
    // hub's `repo` beside it reads as where the documents are.
    const listed = components.map(({ code, name, role, ...c }) => ({
      name,
      role,
      ...(code ? { code: { ...code, checkout: across.checkouts.get(code.repo) } } : {}),
      ...c,
      checkout: across.checkouts.get(c.repo),
    }));
    // Repositories not set up yet are not problems: the setup goes on, and doctor is ok once it is done.
    const ok = across.problems.length === 0 && across.pending.length === 0;
    if (json) {
      io.out(
        JSON.stringify({
          ok,
          problems: across.problems,
          pending: across.pending,
          warnings,
          components: listed,
          paths: config.paths,
        }),
      );
    } else {
      io.out(
        ok
          ? "Configuration is valid."
          : across.problems.length > 0
            ? "Configuration has problems:"
            : "Configuration is valid; repositories still to set up:",
      );
      for (const p of across.problems) io.out(`problem: ${p}`);
      for (const p of across.pending) io.out(`pending: ${p}`);
      const where = (repo: string, path: string, checkout: string | undefined) =>
        `${repo} ${path}${checkout ? ` (${checkout})` : ""}`;
      for (const c of listed)
        io.out(
          c.code
            ? `  ${c.name}: code ${where(c.code.repo, c.code.path, c.code.checkout)}; documents in ${where(c.repo, c.path, c.checkout)} — ${c.role}`
            : `  ${c.name}: ${where(c.repo, c.path, c.checkout)} — ${c.role}`,
        );
      io.out(
        `  paths: ${Object.entries(config.paths)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ")}`,
      );
      for (const w of warnings) io.out(`warning: ${w}`);
    }
    return ok ? 0 : 1;
  } catch (error) {
    const problems = error instanceof ConfigError ? error.problems : [];
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      io.out(JSON.stringify({ ok: false, error: message, problems }));
    } else {
      io.err(message);
      for (const p of problems) io.err(`  ${p}`);
    }
    return 1;
  }
}

/**
 * Managed files edited here: `cupola update` keeps them, and
 * reports a conflict once Cupola changes them too. A missing one is put back.
 */
async function driftWarnings(root: string): Promise<string[]> {
  const manifest = await readManifest(root);
  if (!manifest) return [];
  const out: string[] = [];
  if (manifest.package !== version() && manifest.package !== "0.0.0" && version() !== "0.0.0")
    out.push(
      `installed by Cupola ${manifest.package}; this CLI is ${version()}: \`cupola update\``,
    );
  for (const [path, file] of Object.entries(manifest.files)) {
    if (file.owner !== "cupola" && file.owner !== "engine-patched") continue;
    const full = join(root, path);
    if (!existsSync(full)) {
      out.push(`${path} is missing: \`cupola update\` installs it again`);
      continue;
    }
    const sha = createHash("sha256").update(readFileSync(full, "utf8")).digest("hex");
    if (sha !== file.sha256)
      out.push(
        `${path} was edited here: \`cupola update\` keeps it, and asks once Cupola changes it too (--keep or --take-new)`,
      );
  }
  return out;
}

/** The code host (`doctor --host`): authentication, and squash merges on every repository. */
function derivedUrl(hubUrl: string, slug: string): string | undefined {
  try {
    return hubUrl ? cloneUrl(hubUrl, slug) : undefined;
  } catch {
    return undefined;
  }
}

async function hostWarnings(root: string, config: Config): Promise<string[]> {
  // Every repository a change is merged into, code included.
  const all = reposOf(config);
  const plain = all.filter((slug) => hostKindOf(config, slug) === "git");
  const slugs = all.filter((slug) => !plain.includes(slug));
  const out: string[] = [];
  // A git host is reached through origin; its URL is the one it names, or the hub's with its name.
  const hubUrl = await git(root, ["remote", "get-url", "origin"]).catch(() => "");
  for (const slug of plain) {
    const url = cloneUrlOf(config, slug) ?? derivedUrl(hubUrl, slug);
    if (!url) {
      out.push(`${slug}: no clone URL; name it in repositories.${slug}.url`);
      continue;
    }
    try {
      await git(root, ["ls-remote", "--heads", url], { timeoutMs: 30_000 });
    } catch {
      out.push(`${slug}: ${url} cannot be reached (git's credentials for it)`);
    }
  }
  if (slugs.length === 0) return out;
  try {
    await gh(root, ["auth", "status"]);
  } catch {
    return [...out, "the code host is not authenticated: `gh auth login`"];
  }
  const squashes = await Promise.all(
    slugs.map((slug) =>
      gh(root, ["api", `repos/${slug}`, "--jq", SQUASH_JQ]).catch(() => undefined),
    ),
  );
  return [
    ...out,
    ...slugs.flatMap((slug, i) => {
      const squash = squashes[i];
      if (squash === undefined) return [`${slug}: its settings could not be read`];
      if (squash !== "true")
        return [`${slug} does not squash merges titled by the change: \`cupola setup host\``];
      return [];
    }),
  ];
}

/**
 * Components no e2e environment runs: their work is verified only
 * by tests that run without the platform. Said here so that it is a choice, not
 * a silent fallback. Each repository's profile is read where its configuration
 * is: this one's here, the others' on origin's default branch.
 */
async function e2eWarnings(
  root: string,
  config: Config,
  checkouts: Map<string, string>,
  here: string | undefined,
): Promise<string[]> {
  const run = new Set<string>();
  const profiles = await Promise.all(
    slugsOf(config).map(async (slug) => {
      const main = checkouts.get(slug);
      if (slug === here) {
        const path = join(root, E2E_PROFILE);
        return existsSync(path) ? readFileSync(path, "utf8") : undefined;
      }
      if (main === undefined) return undefined;
      const branch = (await originDefaultBranch(main, DOCTOR_NETWORK)) ?? "main";
      return git(main, ["show", `origin/${branch}:${E2E_PROFILE}`]).catch(() => undefined);
    }),
  );
  for (const raw of profiles) {
    if (raw === undefined) continue;
    for (const e of parseProfile(raw).environments) {
      run.add(e.component);
      for (const c of e.covers) run.add(c);
    }
  }
  return resolveComponents(config)
    .filter((c) => !run.has(c.name))
    .map(
      (c) =>
        `no e2e environment runs ${c.name}: its work is verified only by tests that run without the platform, and a requirement verified \`e2e\` blocks; \`cupola-e2e-setup ${c.name}\` builds one`,
    );
}

/**
 * With several repositories: every repository is cloned under
 * the hub, and its copy of the configuration on origin's default branch is the
 * hub's. A copy that differs is a problem: it would route work elsewhere. A
 * repository not cloned yet, or with no copy on its default branch yet, is
 * pending: the setup is not done, nothing is wrong.
 */
async function acrossRepositories(
  io: Io,
  config: Config,
): Promise<{
  problems: string[];
  pending: string[];
  warnings: string[];
  checkouts: Map<string, string>;
  here: string | undefined;
}> {
  const problems: string[] = [];
  const pending: string[] = [];
  const warnings: string[] = [];
  const checkouts = new Map<string, string>();
  const slugs = slugsOf(config);
  if (slugs.length === 1) {
    checkouts.set(config.hub, ".");
    if (reposOf(config).length > 1)
      await codeRepositories(io, problems, pending, warnings, checkouts);
    return { problems, pending, warnings, checkouts, here: config.hub };
  }
  let ws: Workspace;
  try {
    ws = await workspace(io);
  } catch (error) {
    problems.push((error as Error).message);
    return { problems, pending, warnings, checkouts, here: undefined };
  }
  const want = canonicalJson(config);
  // Each repository is checked at once; the results are gathered in the configuration's order.
  const results = await Promise.all(
    slugs.map(async (slug) => {
      const r = {
        problems: [] as string[],
        pending: [] as string[],
        warnings: [] as string[],
        main: undefined as string | undefined,
      };
      let main: string;
      try {
        main = ws.checkout(slug).main;
      } catch (error) {
        (error instanceof NotClonedError ? r.pending : r.problems).push((error as Error).message);
        return r;
      }
      // Absolute: skills run `git -C <checkout>` from any worktree.
      r.main = main;
      const branch = (await originDefaultBranch(main, DOCTOR_NETWORK)) ?? "main";
      // Compared as on origin now: clones are never pulled, so their tracking refs may be old.
      try {
        await git(
          main,
          ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
          DOCTOR_NETWORK,
        );
      } catch {
        r.warnings.push(
          `${slug}: origin could not be fetched; its configuration is compared as last fetched`,
        );
      }
      let raw: string | undefined;
      try {
        raw = await git(main, ["show", `origin/${branch}:${CONFIG_PATH.replaceAll("\\", "/")}`]);
      } catch {
        raw = undefined;
      }
      if (raw === undefined) {
        r.pending.push(
          slug === config.hub
            ? `${slug} has no ${CONFIG_PATH} on origin's ${branch} yet: merge the setup there`
            : `${slug} has no ${CONFIG_PATH} on origin's ${branch} yet: install Cupola there with the hub's configuration (\`cupola init --config-file ${join(ws.hub.main, CONFIG_PATH)}\` in a worktree of it) and merge it`,
        );
        return r;
      }
      let theirs: string;
      try {
        theirs = canonicalJson(parseConfig(raw));
      } catch {
        r.problems.push(`${slug}'s ${CONFIG_PATH} is invalid: copy the hub's there`);
        return r;
      }
      if (theirs !== want)
        r.problems.push(`${slug}'s ${CONFIG_PATH} differs from this one: make the copies the same`);
      if (slug !== ws.here.slug) {
        // As on origin's default branch, like the configuration: the clone may be on any branch.
        const onOrigin = (path: string) =>
          git(main, ["show", `origin/${branch}:${path}`]).catch(() => undefined);
        for (const w of await engineWarnings(onOrigin, ENGINE_LANGUAGE))
          r.warnings.push(`${slug}: ${w}`);
      }
      return r;
    }),
  );
  slugs.forEach((slug, i) => {
    const r = results[i];
    if (!r) return;
    if (r.main !== undefined) checkouts.set(slug, r.main);
    problems.push(...r.problems);
    pending.push(...r.pending);
    warnings.push(...r.warnings);
  });
  return { problems, pending, warnings, checkouts, here: ws.here.slug };
}

/**
 * With every document in the hub: each repository that holds only
 * code is cloned under the hub. Cupola's files on its default branch are
 * reported: nothing of Cupola's belongs there, and its work never reads them.
 */
async function codeRepositories(
  io: Io,
  problems: string[],
  pending: string[],
  warnings: string[],
  checkouts: Map<string, string>,
): Promise<void> {
  let ws: Workspace;
  try {
    ws = await workspace(io);
  } catch (error) {
    problems.push((error as Error).message);
    return;
  }
  for (const slug of ws.repos.filter((r) => !ws.slugs.includes(r))) {
    let main: string;
    try {
      main = ws.checkout(slug).main;
    } catch (error) {
      (error instanceof NotClonedError ? pending : problems).push((error as Error).message);
      continue;
    }
    checkouts.set(slug, main);
    const branch = (await originDefaultBranch(main, DOCTOR_NETWORK)) ?? "main";
    // As on origin now: clones are never pulled, so their tracking refs may be old.
    try {
      await git(
        main,
        ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
        DOCTOR_NETWORK,
      );
    } catch {
      warnings.push(`${slug}: origin could not be fetched; it is checked as last fetched`);
    }
    const has = await git(main, ["ls-tree", "--name-only", `origin/${branch}`, ".cupola", ".kiro"])
      .then((out) => out.split("\n").filter(Boolean))
      .catch(() => [] as string[]);
    if (has.length > 0) {
      warnings.push(
        `${slug} has ${has.join(" and ")} on origin's ${branch}: with documents in the hub, nothing of Cupola's belongs there, and Cupola does not read it`,
      );
    }
  }
}

/** JSON with sorted keys, so two copies compare by content. */
function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(sort(value));
}

/** The spec engine as installed against what this package pins. */
/** A file of a checkout by its repository-relative POSIX path, or undefined when there is none. */
type ReadFile = (path: string) => Promise<string | undefined>;

const inTree =
  (root: string): ReadFile =>
  async (path) => {
    const full = join(root, ...path.split("/"));
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  };

async function engineWarnings(read: ReadFile, language: string): Promise<string[]> {
  const manifest = await read(".cupola/manifest.json");
  let engine: { version: string; language: string } | undefined;
  try {
    engine = manifest === undefined ? undefined : JSON.parse(manifest).engine;
  } catch {
    engine = undefined;
  }
  const want = `cc-sdd ${CC_SDD_VERSION} (${language})`;
  if (!engine) return [`the spec engine is not installed: \`cupola update\` installs ${want}`];
  if (engine.version !== CC_SDD_VERSION || engine.language !== language) {
    return [
      `the spec engine is cc-sdd ${engine.version} (${engine.language}); \`cupola update\` installs ${want}`,
    ];
  }
  const impl = await read(".claude/skills/kiro-impl/SKILL.md");
  if (impl === undefined) return ["kiro-impl is missing: `cupola update` installs it again"];
  if (!impl.includes("disable-model-invocation: false")) {
    return [
      "kiro-impl cannot be invoked by Cupola's skills: it lacks Cupola's patch (`cupola update --take-new` it)",
    ];
  }
  return [];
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

/** The first value of an option that may be given several times. */
function first(v: unknown): string | undefined {
  const all = Array.isArray(v) ? v : [v];
  return all.find((x): x is string => typeof x === "string");
}
