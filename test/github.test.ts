import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { epicOf } from "../src/core/epic.ts";
import type { Event } from "../src/core/flow.ts";
import { workAt } from "../src/epics.ts";
import { run } from "../src/exec.ts";
import { githubHost } from "../src/hosts/github.ts";
import type { Host } from "../src/hosts/host.ts";
import { readLog, writeLog } from "../src/log.ts";

/** A stand-in for gh that answers from a table and writes down every call. */
async function fakeGh(answers: Record<string, unknown>): Promise<{ dir: string; log: string }> {
  const dir = await mkdtemp(join(tmpdir(), "cupola-gh-"));
  const log = join(dir, "calls.log");
  const table = join(dir, "answers.json");
  await writeFile(table, JSON.stringify(answers));
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
try { input = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }) + "\\n");
const answers = JSON.parse(fs.readFileSync(${JSON.stringify(table)}, "utf8"));
const key = args[0] === "api" ? args[2] + " " + args[3].replace(/[?&]per_page=.*$/, "") : args.join(" ");
process.stdout.write(JSON.stringify(answers[key] ?? {}));
`;
  await writeFile(join(dir, "gh"), script);
  await chmod(join(dir, "gh"), 0o755);
  return { dir, log };
}

test("a merged pull request's status comment says it was merged", async () => {
  const repo = await mkdtemp(join(tmpdir(), "cupola-repo-"));
  await run("git", ["init", "-q", repo]);
  await run("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: repo });
  const head = encodeURIComponent("o:epic/1-x");
  const gh = await fakeGh({
    [`GET repos/o/r/pulls?state=all&head=${head}`]: [
      { number: 5, html_url: "u", body: "b", state: "closed", draft: false, merged_at: "t" },
    ],
    "GET repos/o/r/issues/5/comments": [
      { id: 9, body: "**Waiting for the word to merge**\n\n<!-- cupola:status -->" },
    ],
  });
  const path = process.env.PATH;
  process.env.PATH = `${gh.dir}:${path}`;
  try {
    const host = await githubHost(repo);
    await host.show({
      branch: "epic/1-x",
      base: "main",
      title: "t",
      brief: "b",
      meets: undefined,
      status: "**Merged**",
      ready: false,
      merged: true,
    });
  } finally {
    process.env.PATH = path;
  }
  const calls = (await readFile(gh.log, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { args: string[]; input: string });
  const edit = calls.find(
    (c) => c.args[2] === "PATCH" && c.args[3] === "repos/o/r/issues/comments/9",
  );
  assert.ok(edit, "the status comment is edited");
  assert.match(JSON.parse(edit.input).body, /Merged/);
  assert.ok(!calls.some((c) => c.args[0] === "pr"), "a merged pull request is not made ready");
  assert.ok(!calls.some((c) => c.args[2] === "POST"), "nothing new is opened");
});

test("reviews given on the pull request come in with their ids, empty shells left out", async () => {
  const repo = await mkdtemp(join(tmpdir(), "cupola-repo-"));
  await run("git", ["init", "-q", repo]);
  await run("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: repo });
  const head = encodeURIComponent("o:epic/1-x");
  const user = { login: "koro" };
  const gh = await fakeGh({
    [`GET repos/o/r/pulls?state=all&head=${head}`]: [
      { number: 5, html_url: "u", body: "b", state: "open", draft: true, merged_at: null },
    ],
    "GET repos/o/r/pulls/5/reviews": [
      {
        id: 1,
        state: "COMMENTED",
        body: "the button is small",
        commit_id: "h1",
        submitted_at: "t1",
        user,
      },
      { id: 2, state: "COMMENTED", body: "", commit_id: "h1", submitted_at: "t2", user },
      {
        id: 3,
        state: "CHANGES_REQUESTED",
        body: "fix it",
        commit_id: "h1",
        submitted_at: "t3",
        user,
      },
      {
        id: 4,
        state: "APPROVED",
        body: "looks good",
        commit_id: "h1",
        submitted_at: "t4",
        user: { login: "helper[bot]", type: "Bot" },
      },
    ],
    "GET repos/o/r/pulls/5/comments": [
      { id: 7, body: "here", path: "a.js", line: 3, commit_id: "h1", created_at: "t2", user },
    ],
  });
  const path = process.env.PATH;
  process.env.PATH = `${gh.dir}:${path}`;
  try {
    const got = await (await githubHost(repo)).incoming("epic/1-x");
    assert.deepEqual(
      got.map((h) => [h.said.kind, h.said.text, h.ref]),
      [
        ["comment", "the button is small", "review-1"],
        ["request-changes", "fix it", "review-3"],
        ["comment", "looks good", "review-4"],
        ["comment", "a.js:3: here", "comment-7"],
      ],
    );
  } finally {
    process.env.PATH = path;
  }
});

test("a review taken in twice is recorded once", async () => {
  const repo = await mkdtemp(join(tmpdir(), "cupola-rec-"));
  const g = (...args: string[]) => run("git", args, { cwd: repo });
  await run("git", ["init", "-q", "-b", "epic/1-x", repo]);
  await g("config", "user.name", "t");
  await g("config", "user.email", "t@example.invalid");
  await g("commit", "-q", "--allow-empty", "-m", "start");
  const said: Event = {
    kind: "comment",
    text: "the button is small",
    by: "koro",
    at: "2026-12-20T01:00:00Z",
    ref: "review-1",
  };
  const start = (await g("rev-parse", "HEAD")).stdout.trim();
  await writeLog(repo, epicOf(1, "x"), [said]);
  await writeLog(repo, epicOf(1, "x"), [{ ...said, at: "2026-12-20T02:00:00Z" }]);
  const read = await readLog(repo, epicOf(1, "x"));
  assert.equal(read.length, 1);
  assert.equal(read[0]?.ref, "review-1");

  // The record is on no branch, so it makes no version.
  assert.equal((await g("rev-parse", "HEAD")).stdout.trim(), start);
  assert.equal((await g("branch", "--format=%(refname:short)")).stdout.trim(), "epic/1-x");
});

test("only the brief changing makes no new version", async () => {
  const repo = await mkdtemp(join(tmpdir(), "cupola-rec-"));
  const g = async (...args: string[]) => (await run("git", args, { cwd: repo })).stdout.trim();
  await g("init", "-q", "-b", "epic/1-x", ".");
  await g("config", "user.name", "t");
  await g("config", "user.email", "t@example.invalid");
  const at = async (file: string, message: string) => {
    await mkdir(join(repo, ".cupola/epics/1-x"), { recursive: true });
    await writeFile(join(repo, ".cupola/epics/1-x", file), message);
    await g("add", "-A");
    await g("commit", "-q", "-m", message);
    return g("rev-parse", "HEAD");
  };
  const work = await at("scenarios.md", "the scenarios");
  assert.equal(await workAt(repo, epicOf(1, "x"), await at("brief.md", "a word on it")), work);
  const changed = await at("scenarios.md", "one more requirement");
  assert.equal(await workAt(repo, epicOf(1, "x"), changed), changed);
  await g("commit", "-q", "--allow-empty", "-m", "nothing to fix");
  const empty = await g("rev-parse", "HEAD");
  assert.equal(await workAt(repo, epicOf(1, "x"), empty), empty);
});

/** Runs `act` against a pull request list for epic/1-x and returns the calls it made. */
async function callsWith(
  pulls: unknown[],
  act: (h: Host) => Promise<unknown>,
  more: Record<string, unknown> = {},
) {
  const repo = await mkdtemp(join(tmpdir(), "cupola-repo-"));
  await run("git", ["init", "-q", repo]);
  await run("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: repo });
  const gh = await fakeGh({
    [`GET repos/o/r/pulls?state=all&head=${encodeURIComponent("o:epic/1-x")}`]: pulls,
    "POST repos/o/r/pulls": { number: 8, html_url: "new", body: "", state: "open", draft: true },
    "GET repos/o/r/issues/8/comments": [],
    "GET repos/o/r/issues/5/comments": [],
    "GET repos/o/r/pulls/5/reviews": [],
    "GET repos/o/r/pulls/5/comments": [],
    ...more,
  });
  const path = process.env.PATH;
  process.env.PATH = `${gh.dir}:${path}`;
  try {
    const result = await act(await githubHost(repo));
    const calls = (await readFile(gh.log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; input: string });
    return { result, calls };
  } finally {
    process.env.PATH = path;
  }
}
const pull = (state: "open" | "closed", merged_at: string | null = null) => ({
  number: 5,
  html_url: "old",
  body: "b",
  state,
  draft: true,
  merged_at,
});

test("a pull request closed without merging is not picked up again", async () => {
  const { result } = await callsWith([pull("closed")], (h) =>
    h.show({
      branch: "epic/1-x",
      base: "main",
      title: "t",
      brief: "b",
      meets: undefined,
      status: "s",
      ready: false,
      merged: false,
    }),
  );
  assert.equal(result, "new");
  assert.equal((await callsWith([pull("closed")], (h) => h.merged("epic/1-x"))).result, false);
  assert.equal((await callsWith([pull("closed", "t")], (h) => h.merged("epic/1-x"))).result, true);
});

test("a retired window says why and is closed, once", async () => {
  const { calls } = await callsWith([pull("open")], (h) => h.retire("epic/1-x", "**Being built**"));
  const said = calls.find((c) => c.args[3] === "repos/o/r/issues/5/comments" && c.input !== "");
  assert.match(said?.input ?? "", /Being built/);
  const closing = calls.find((c) => c.args[2] === "PATCH" && c.args[3] === "repos/o/r/pulls/5");
  assert.deepEqual(JSON.parse(closing?.input ?? "{}"), { state: "closed" });
  const again = await callsWith([pull("closed")], (h) => h.retire("epic/1-x", "s"));
  assert.ok(again.calls.every((c) => c.args[2] === "GET"));
});

test("a window ready to merge goes back to draft, and one that is not stays as it is", async () => {
  const ready = { ...pull("open"), draft: false };
  const { calls } = await callsWith([ready], (h) => h.hold("epic/1-x"));
  assert.ok(calls.some((c) => c.args.join(" ") === "pr ready 5 --undo --repo o/r"));
  const draft = await callsWith([pull("open")], (h) => h.hold("epic/1-x"));
  assert.ok(draft.calls.every((c) => c.args[0] === "api"));
});

test("reviews on a closed window come in only when asked for", async () => {
  const reviews = (h: Host) => h.incoming("epic/1-x", { closed: true });
  const { calls } = await callsWith([pull("closed")], reviews);
  assert.ok(calls.some((c) => c.args[3]?.startsWith("repos/o/r/pulls/5/reviews")));
  const without = await callsWith([pull("closed")], (h) => h.incoming("epic/1-x"));
  assert.equal(without.calls.length, 1);
});

test("a case is read with the title a person gave it, and with its own title once", async () => {
  const read = async (title: string, body: string | null) => {
    const { result } = await callsWith([], (h) => h.readCase(7), {
      "GET repos/o/r/issues/7": { title, body },
    });
    return result;
  };
  assert.equal(
    await read("Undo many times", "Only once today"),
    "Undo many times\n\nOnly once today",
  );
  assert.equal(await read("Undo many times", null), "Undo many times");
  assert.equal(
    await read("Undo it", "## What I want to do\n\nUndo it"),
    "## What I want to do\n\nUndo it",
  );
});

test("a merged epic closes its case, unless it is closed already", async () => {
  const view = { branch: "epic/1-x", base: "dev", title: "t", brief: "b", status: "s" };
  const closing = async (merged: boolean, state: string) => {
    const { calls } = await callsWith(
      [pull(merged ? "closed" : "open", merged ? "t" : null)],
      (h) => h.show({ ...view, meets: 1, ready: false, merged }),
      { "GET repos/o/r/issues/1": { state } },
    );
    return calls.filter((c) => c.args[2] === "PATCH").map((c) => [c.args[3], c.input] as const);
  };
  const [closed] = await closing(true, "open");
  assert.equal(closed?.[0], "repos/o/r/issues/1");
  assert.match(closed?.[1] ?? "", /"state":"closed"/);
  assert.deepEqual(await closing(true, "closed"), []);
  const [body] = await closing(false, "open");
  assert.equal(body?.[0], "repos/o/r/pulls/5");
  assert.match(body?.[1] ?? "", /Closes #1/);
});
