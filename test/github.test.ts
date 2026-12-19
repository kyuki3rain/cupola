import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { epicOf } from "../src/core/epic.ts";
import { run } from "../src/exec.ts";
import { githubHost } from "../src/hosts/github.ts";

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
      { id: 9, body: "**マージの合図待ち**\n\n<!-- cupola:status -->" },
    ],
  });
  const path = process.env.PATH;
  process.env.PATH = `${gh.dir}:${path}`;
  try {
    const host = await githubHost(repo);
    await host.show({
      epic: epicOf(1, "x"),
      branch: "epic/1-x",
      base: "main",
      title: "t",
      brief: "b",
      status: "**マージ済み**",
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
  assert.match(JSON.parse(edit.input).body, /マージ済み/);
  assert.ok(!calls.some((c) => c.args[0] === "pr"), "a merged pull request is not made ready");
  assert.ok(!calls.some((c) => c.args[2] === "POST"), "nothing new is opened");
});
