import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { trackerAdapter } from "../src/adapters/tracker.js";
import { derive } from "../src/core/derive.js";
import { ingestAdaptersReport } from "../src/core/sync.js";
import { githubIssues, issueBody } from "../src/tracker/github-issues.js";
import type { Tracker } from "../src/tracker/tracker.js";
import { caseOf, ev, person } from "./core/builders.js";

/**
 * A `gh` on the PATH that answers from a JSON file: the issues, each issue's events, and each
 * login's permission. Every call is appended to `calls.log`.
 */
function fakeGh(state: {
  issues: unknown[];
  events: Record<number, unknown[]>;
  permissions: Record<string, string>;
}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cupola-gh-")));
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(args) + "\\n");
const s = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
const api = args[0] === "api" ? args.find((a) => a.startsWith("repos/")) : undefined;
if (args[0] === "issue" && args[1] === "list") console.log(JSON.stringify(s.issues));
else if (api && /\\/events$/.test(api)) console.log(JSON.stringify([s.events[Number(api.split("/")[4])] ?? []]));
else if (api && /\\/permission$/.test(api)) console.log(JSON.stringify({ permission: s.permissions[api.split("/")[4]] ?? "read" }));
else if (args[0] === "issue" && args[1] === "edit" && s.noLabel && !fs.existsSync(path.join(dir, "label"))) { console.error("label not found"); process.exit(1); }
else if (args[0] === "label") fs.writeFileSync(path.join(dir, "label"), "");
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before}`;
  restore.push(() => {
    process.env.PATH = before;
  });
  const calls = () =>
    readFileSync(join(dir, "calls.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
  return { dir, calls };
}

const restore: (() => void)[] = [];
afterEach(() => {
  for (const r of restore.splice(0)) r();
});

const issue = (n: number, id: string, labels: string[], state = "OPEN") => ({
  number: n,
  title: id,
  url: `https://example.test/issues/${n}`,
  state,
  body: issueBody("## Need\nx\n", { id, method: 1 }),
  labels: labels.map((name) => ({ name })),
});

describe("the ready label on GitHub issues", () => {
  it("reads who marked a case ready, or took it back, only where the log says otherwise", async () => {
    fakeGh({
      issues: [
        issue(1, "a", ["type:case", "ready"]),
        issue(2, "b", ["type:case"]),
        issue(3, "c", ["type:case", "ready"]),
        issue(4, "d", ["type:case", "ready"], "CLOSED"),
      ],
      events: {
        1: [
          { id: 10, event: "labeled", label: { name: "ready" }, actor: { login: "mallory" } },
          { id: 11, event: "unlabeled", label: { name: "ready" }, actor: { login: "mallory" } },
          { id: 12, event: "labeled", label: { name: "other" }, actor: { login: "bob" } },
          { id: 13, event: "labeled", label: { name: "ready" }, actor: { login: "alice" } },
        ],
        2: [{ id: 20, event: "unlabeled", label: { name: "ready" }, actor: { login: "bob" } }],
      },
      permissions: { alice: "write", bob: "read" },
    });
    const tracker = githubIssues(process.cwd(), "o/hub");
    const marks = await tracker.readiness?.([
      { id: "a", ready: false },
      { id: "b", ready: true },
      { id: "c", ready: true },
      { id: "d", ready: false },
    ]);
    expect(marks).toEqual([
      {
        id: "a",
        ready: true,
        by: "alice",
        association: "COLLABORATOR",
        hostId: "o/hub#1/ready/13",
      },
      { id: "b", ready: false, by: "bob", association: "NONE", hostId: "o/hub#2/ready/20" },
    ]);
  });

  it("puts the label on, creating it when the repository has none, and takes it off", async () => {
    const gh = fakeGh({ issues: [issue(5, "e", ["type:case"])], events: {}, permissions: {} });
    writeFileSync(
      join(gh.dir, "state.json"),
      JSON.stringify({
        issues: [issue(5, "e", ["type:case"])],
        events: {},
        permissions: {},
        noLabel: true,
      }),
    );
    const tracker = githubIssues(process.cwd(), "o/hub");
    await tracker.mark?.("e", true);
    await tracker.mark?.("e", false);
    const edits = gh.calls().filter((c) => c[0] !== "issue" || c[1] !== "list");
    expect(edits).toEqual([
      ["issue", "edit", "5", "--repo", "o/hub", "--add-label", "ready"],
      ["label", "create", "ready", "--repo", "o/hub", "--force"],
      ["issue", "edit", "5", "--repo", "o/hub", "--add-label", "ready"],
      ["issue", "edit", "5", "--repo", "o/hub", "--remove-label", "ready"],
    ]);
  });
});

describe("a person's mark on the tracker, ingested", () => {
  const opened = ev("case.opened", caseOf("a"), {
    tracker: { adapter: "github-issues", ref: "r" },
    from: "x",
  });
  function memoryLog(events: ReturnType<typeof ev>[]) {
    const all = [...events];
    return {
      all,
      log: {
        read: async () => ({ events: all.map((event) => ({ event })) }),
        append: async (e: (typeof all)[number]) => {
          all.push(e);
        },
      } as never,
    };
  }
  const marking = (marks: Awaited<ReturnType<NonNullable<Tracker["readiness"]>>>): Tracker =>
    ({ readiness: async () => marks }) as unknown as Tracker;

  it("records a trusted person's mark once, as theirs, and drops one by someone not trusted", async () => {
    const mark = { id: "a", ready: true, by: "alice", association: "COLLABORATOR", hostId: "h1" };
    const { all, log } = memoryLog([opened]);
    const adapters = [trackerAdapter("github-issues", marking([mark]))];
    const trusted = (p: string) => p === "alice";
    const first = await ingestAdaptersReport(log, { adapters, trusted });
    expect(first.did).toEqual(["read that case a was made ready (github-issues)"]);
    expect(all.at(-1)).toMatchObject({
      kind: "case.readied",
      about: { kind: "case", id: "a" },
      by: { kind: "person", id: "alice", association: "COLLABORATOR" },
      via: { kind: "adapter", adapter: "github-issues", hostId: "h1" },
    });
    expect(derive(all as never, { trusted }).cases.a?.ready).toBe(true);
    await ingestAdaptersReport(log, { adapters, trusted });
    expect(all).toHaveLength(2);

    const stranger = memoryLog([opened]);
    const theirs = [
      trackerAdapter("github-issues", marking([{ ...mark, by: "mallory", hostId: "h2" }])),
    ];
    await ingestAdaptersReport(stranger.log, { adapters: theirs, trusted });
    expect(stranger.all).toHaveLength(1);
  });

  it("takes a case back to the backlog", async () => {
    const { all, log } = memoryLog([opened, ev("case.readied", caseOf("a"), {}, person("alice"))]);
    const adapters = [
      trackerAdapter(
        "github-issues",
        marking([{ id: "a", ready: false, by: "alice", hostId: "h3" }]),
      ),
    ];
    await ingestAdaptersReport(log, { adapters, trusted: () => true });
    expect(all.at(-1)).toMatchObject({ kind: "case.unreadied" });
  });
});
