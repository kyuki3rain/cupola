import { stringify } from "yaml";
import { gh, withBody } from "../host/github.js";
import { DEFAULT_TRUST, type Trust, trustedBy } from "../trust.js";
import {
  type CaseDoc,
  CaseError,
  type CaseSummary,
  parseCase,
  type Readiness,
  type Tracker,
} from "./tracker.js";

export const CASE_LABEL = "type:case";
/** The label a person puts on a case to say it is to be worked on (docs/model.md, "Case"). */
export const READY_LABEL = "ready";
const BLOCKS = /<!-- cupola:case (\{[^\n]*?\}) -->/g;

/**
 * The case's hidden block: the last one that holds valid JSON. Text a person
 * adds after it on the host does not lose it, and a mention of the block in
 * prose (which holds no valid JSON) is not taken for it.
 */
function metaOf(body: string): Record<string, unknown> | undefined {
  let meta: Record<string, unknown> | undefined;
  for (const m of body.matchAll(BLOCKS)) {
    try {
      const value = JSON.parse(m[1] ?? "") as unknown;
      if (value && typeof value === "object" && !Array.isArray(value))
        meta = value as Record<string, unknown>;
    } catch {
      // not the block
    }
  }
  return meta;
}

/** Text whose Cupola markers record nothing: they no longer read as markers. */
export function inert(text: string): string {
  return text.replace(/<!--(\s*)cupola:/g, "<!--$1cupola-inert:");
}

/**
 * A comment as a Log line. What someone who cannot write to the repository
 * wrote stays, named, on one line (it adds nothing to the case's structure),
 * and records nothing.
 */
export function logLine(c: Written, trust: Trust = DEFAULT_TRUST): string {
  return trustedBy(trust, who(c))
    ? `- ${c.body.trim()}`
    : `- (from ${c.author?.login ?? "someone"}, not trusted by the configuration) ${inert(c.body.trim()).replace(/\s*\n\s*/g, " ")}`;
}

/** Something written on the tracker, with who wrote it. */
interface Written {
  body: string;
  author?: { login: string } | null;
  authorAssociation?: string;
}

function who(w: Written): { author: string; association: string } {
  return { author: w.author?.login ?? "", association: w.authorAssociation ?? "NONE" };
}

const ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      body closedAt authorAssociation author { login }
      comments(first: 100, after: $endCursor) {
        nodes { body authorAssociation author { login } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

/** An issue's body and every comment, with their authors: one request for up to 100 comments. */
async function issueView(
  root: string,
  hub: string,
  number: number,
): Promise<Written & { closedAt: string | null; comments: Written[] }> {
  const [owner, name] = hub.split("/");
  const pages = JSON.parse(
    await gh(root, [
      "api",
      "graphql",
      "--paginate",
      "--slurp",
      "-f",
      `query=${ISSUE_QUERY}`,
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ]),
  ) as {
    data: {
      repository: {
        issue: Written & { closedAt: string | null; comments: { nodes: Written[] } };
      };
    };
  }[];
  const first = pages[0]?.data.repository.issue;
  if (!first) throw new Error(`${hub}#${number}: no such issue`);
  return { ...first, comments: pages.flatMap((p) => p.data.repository.issue.comments.nodes) };
}

/** The body without its hidden blocks or the template's guidance comments, which are not for the issue's readers. */
function visible(body: string): string {
  return body
    .replace(/<!--[\s\S]*?-->\n?/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface GhIssue {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED";
  body: string;
  labels?: { name: string }[];
}

/** An issue event as GitHub's REST API gives it: only what a label's history needs. */
interface IssueEvent {
  id: number;
  event: string;
  label?: { name: string };
  actor?: { login: string } | null;
}

/**
 * The case's front matter other than `title` (and `kind`, `closed`, which the
 * issue itself carries), as the trailing hidden block of the issue.
 */
export function issueBody(body: string, data: Record<string, unknown>): string {
  const { kind: _k, title: _t, closed: _c, ...meta } = data;
  return `${visible(body)}\n\n<!-- cupola:case ${JSON.stringify(meta)} -->\n`;
}

/** The case id an issue carries in its hidden block; an issue filed by hand has only its number. */
export function caseIdOf(issue: { number: number; body: string }): string {
  const id = metaOf(issue.body)?.id;
  return typeof id === "string" && id !== "" ? id : String(issue.number);
}

/** The `github-issues` tracker: cases are issues labeled `type:case`. */
export function githubIssues(root: string, hub: string, trust: Trust = DEFAULT_TRUST): Tracker {
  const LIMIT = 5000;
  async function issues(): Promise<GhIssue[]> {
    const out = await gh(root, [
      "issue",
      "list",
      "--repo",
      hub,
      "--label",
      CASE_LABEL,
      "--state",
      "all",
      "--limit",
      String(LIMIT),
      "--json",
      "number,title,url,state,body,labels",
    ]);
    const all = JSON.parse(out) as GhIssue[];
    if (all.length >= LIMIT) {
      throw new Error(`${hub} has ${LIMIT} or more cases; Cupola cannot read them all yet`);
    }
    return all;
  }
  const summary = (i: GhIssue): CaseSummary => ({
    id: caseIdOf(i),
    title: i.title,
    url: i.url,
    open: i.state === "OPEN",
  });
  async function find(id: string): Promise<GhIssue | undefined> {
    const all = await issues();
    const n = /^#?(\d+)$/.exec(id)?.[1];
    return all.find((i) => caseIdOf(i) === id || (n !== undefined && i.number === Number(n)));
  }

  return {
    async list() {
      return (await issues()).map(summary);
    },
    async show(id) {
      const issue = await find(id);
      if (!issue) return undefined;
      const view = await issueView(root, hub, issue.number);
      // The body is the case: one written by someone not trusted could be rewritten under it.
      if (!trustedBy(trust, who(view))) {
        throw new CaseError(
          `${caseIdOf(issue)} was opened by ${view.author?.login ?? "someone"}, whom the configuration does not trust: file it as a case of your own with cupola-case, linking ${issue.url}`,
        );
      }
      const meta = metaOf(view.body) ?? {};
      const front: Record<string, unknown> = {
        kind: "case",
        ...meta,
        id: caseIdOf(issue),
        title: issue.title,
      };
      // The issue's state is the case's `closed`.
      if (issue.state === "CLOSED") front.closed = view.closedAt?.slice(0, 10) ?? true;
      const body = visible(view.body);
      // Each comment is one Log line, dated when it was written (`cupola work log`).
      const log = view.comments.map((c) => logLine(c, trust));
      const text = `---\n${stringify(front).trimEnd()}\n---\n\n${body}\n${
        log.length > 0 && !/^## Log\s*$/m.test(body) ? "\n## Log\n" : ""
      }${log.length > 0 ? `\n${log.join("\n")}\n` : ""}`;
      return { ...summary(issue), text } satisfies CaseDoc;
    },
    async file(text) {
      const { id, title, data, body } = parseCase(text);
      if ((await issues()).some((i) => caseIdOf(i) === id))
        throw new CaseError(`case ${id} is already filed`);
      // Creates the label if it is missing; an existing one is left as it is.
      await gh(
        root,
        [
          "label",
          "create",
          CASE_LABEL,
          "--repo",
          hub,
          "--description",
          "A problem, filed by Cupola or by hand",
        ],
        (_code, stderr) => /already exists/i.test(stderr),
      );
      const url = await withBody(issueBody(body, data), (file) =>
        gh(root, [
          "issue",
          "create",
          "--repo",
          hub,
          "--title",
          title,
          "--body-file",
          file,
          "--label",
          CASE_LABEL,
        ]),
      );
      return { id, title, url: url.split("\n").at(-1) ?? url, open: true };
    },
    async close(id, line) {
      const issue = await find(id);
      if (!issue) throw new CaseError(`no case ${id}`);
      if (issue.state === "CLOSED") return false;
      // The comment first, unless an earlier run that failed to close already wrote it.
      const view = JSON.parse(
        await gh(root, [
          "issue",
          "view",
          String(issue.number),
          "--repo",
          hub,
          "--json",
          "comments",
        ]),
      ) as { comments: { body: string }[] };
      if (view.comments.at(-1)?.body.trim() !== line.trim()) {
        await withBody(line, (file) =>
          gh(root, ["issue", "comment", String(issue.number), "--repo", hub, "--body-file", file]),
        );
      }
      await gh(root, ["issue", "close", String(issue.number), "--repo", hub]);
      return true;
    },
    async mark(id, ready) {
      const issue = await find(id);
      if (!issue) throw new CaseError(`no case ${id}`);
      const edit = () =>
        gh(root, [
          "issue",
          "edit",
          String(issue.number),
          "--repo",
          hub,
          ready ? "--add-label" : "--remove-label",
          READY_LABEL,
        ]);
      try {
        await edit();
      } catch (error) {
        if (!ready) throw error;
        // The label does not exist in the repository yet.
        await gh(root, ["label", "create", READY_LABEL, "--repo", hub, "--force"]);
        await edit();
      }
    },
    async readiness(cases) {
      const all = await issues();
      const out: Readiness[] = [];
      for (const c of cases) {
        const issue = all.find((i) => caseIdOf(i) === c.id);
        if (issue?.state !== "OPEN") continue;
        const ready = (issue.labels ?? []).some((l) => l.name === READY_LABEL);
        if (ready === c.ready) continue;
        // Who put the label on, or took it off, last: the issue's history says.
        const events = JSON.parse(
          await gh(root, [
            "api",
            "--paginate",
            "--slurp",
            `repos/${hub}/issues/${issue.number}/events`,
          ]),
        ) as IssueEvent[][];
        const last = events
          .flat()
          .filter((e) => e.label?.name === READY_LABEL && /^(un)?labeled$/.test(e.event))
          .at(-1);
        const by = last?.actor?.login;
        if (!last || !by || (last.event === "labeled") !== ready) continue;
        out.push({
          id: c.id,
          ready,
          by,
          association: await associationOf(root, hub, by),
          hostId: `${hub}#${issue.number}/${READY_LABEL}/${last.id}`,
        });
      }
      return out;
    },
    async log(id, line) {
      const issue = await find(id);
      if (!issue) throw new CaseError(`no case ${id}`);
      await withBody(line, (file) =>
        gh(root, ["issue", "comment", String(issue.number), "--repo", hub, "--body-file", file]),
      );
    },
  };
}

/**
 * What a person is to the repository, as `trust.associations` names it: an issue event carries no
 * association, so the person's permission is asked for (write and up is a collaborator).
 */
async function associationOf(root: string, hub: string, login: string): Promise<string> {
  try {
    const out = JSON.parse(
      await gh(root, ["api", `repos/${hub}/collaborators/${login}/permission`]),
    ) as { permission?: string };
    return ["admin", "maintain", "write"].includes(out.permission ?? "") ? "COLLABORATOR" : "NONE";
  } catch {
    return "NONE";
  }
}
