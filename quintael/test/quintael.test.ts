import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { play, traces } from "../examples/replay.mjs";
import { run } from "../src/ael.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** One seat, taken and left; `leave` as told. */
const seat = (leave = "holder == who", more = "") => `module seat {
  type Result = Quiet | Ok | Taken | NotYours
  pure val PEOPLE = Set("a", "b")
  var holder: str
  var result: Result
  action init = all { holder' = "", result' = Quiet }
  action take(who: str): bool =
    if (holder == "" or holder == who) all { holder' = who, result' = Ok }
    else all { holder' = holder, result' = Taken }
  action leave(who: str): bool =
    if (${leave}) all { holder' = "", result' = Ok }
    else all { holder' = holder, result' = NotYours }
  val own_leaves = result == NotYours implies holder != ""
  val someoneWaits = result == Taken
${more}}
`;
const HOW = `operations:
  take: { who: PEOPLE }
  leave: { who: PEOPLE }
observe: [result]
reaches: [someoneWaits]
steps: 5
samples: 2000
`;

// Stands in for AEL, as far as it is used here: `pin` records files, `check` tells those that differ.
const AEL = `#!/usr/bin/env node
const [command] = process.argv.slice(2);
const fs = require("node:fs");
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
const bound = JSON.parse(read("bound.json") ?? "[]");
const files = [...new Set(bound.flatMap((b) => b.verified_by.map((v) => v.path)))];
if (command === "init") fs.mkdirSync(".ael");
if (command === "pin") fs.writeFileSync("pins", JSON.stringify(files.map((f) => [f, read(f)])));
if (command === "inspect") console.log(JSON.stringify({ matches: bound.map((b) => ({
  entity: { key: { kind: b.kind, id: b.id }, loc: { file: ".ael/seat.k" } },
  impl_binding: { verified_by: b.verified_by },
})) }));
if (command === "check") {
  const pins = new Map(JSON.parse(read("pins") ?? "[]"));
  const diagnostics = files.filter((f) => pins.get(f) !== read(f)).map((f) => ({
    severity: "error", rule: "drift/verifier-modified", message: "verifier file \`" + f + "\` changed",
  }));
  diagnostics.push({ severity: "error", rule: "spec/readonly", message: "uncommitted edit" });
  console.log(JSON.stringify({ diagnostics }));
  process.exit(3);
}
`;
const file = (path: string, purpose?: string) => ({ kind: "file", path, purpose });
const SPEC = file(".ael/seat.k");
const SEAT = ".quintael/models/seat.qnt";
const TAKES = {
  kind: "requirement",
  id: "take_a_seat",
  verified_by: [file(SEAT), SPEC],
};

async function project(model = seat(), how = HOW) {
  const root = await mkdtemp(join(tmpdir(), "quintael-test-"));
  const ael = join(root, "fake-ael.cjs");
  await writeFile(ael, AEL);
  await chmod(ael, 0o755);
  process.env.QUINTAEL_AEL = ael;
  const cli = (...args: string[]) => run(process.execPath, [CLI, ...args], root);
  const init = await cli("init");
  assert.equal(init.code, 0, init.out);
  const models = join(root, ".quintael/models");
  await mkdir(models);
  await writeFile(join(models, "seat.qnt"), model);
  await writeFile(join(models, "seat.yml"), how);
  await writeFile(join(root, ".ael/seat.k"), "one person");
  const bind = (...entries: object[]) =>
    writeFile(join(root, "bound.json"), JSON.stringify([TAKES, ...entries]));
  await bind();
  const pin = async () => {
    const r = await cli("pin");
    assert.equal(r.code, 0, r.out);
  };
  const tests = join(root, ".quintael/tests/seat");
  const files = async () => (await readdir(tests)).filter((f) => f.endsWith(".itf.json"));
  return { root, cli, models, tests, files, bind, pin };
}

/** A seat in plain code; `wrong` makes it let anyone leave for another. */
function room(wrong = false) {
  let holder = "";
  return {
    init: () => {
      holder = "";
      return { result: "Quiet" };
    },
    take: ({ who }: { who: string }) => {
      if (holder !== "" && holder !== who) return { result: "Taken" };
      holder = who;
      return { result: "Ok" };
    },
    leave: ({ who }: { who: string }) => {
      if (holder !== who && !(wrong && holder !== "")) return { result: "NotYours" };
      holder = "";
      return { result: "Ok" };
    },
  };
}

describe("quintael", { concurrency: 3 }, () => {
  test("tests are made from the model, are the same each time, and tell a wrong product", async () => {
    const { cli, tests, files, root, pin } = await project();
    const early = await cli("check");
    assert.equal(early.code, 1);
    assert.match(early.out, /✗ pin がまだ[\s\S]*次: [\s\S]* pin を実行/);
    const refused = await cli("generate");
    assert.equal(refused.code, 1);
    assert.match(refused.out, /まだ固まっていません/);
    await pin();
    const missing = await cli("check");
    assert.equal(missing.code, 1);
    assert.match(
      missing.out,
      /✓ モデル seat[\s\S]*まだありません[\s\S]*次: quintael generate を実行/,
    );

    const made = await cli("generate");
    assert.equal(made.code, 0, made.out);
    for (const t of traces(tests)) await play(t, room());
    const wrong = await Promise.allSettled(traces(tests).map((t) => play(t, room(true))));
    assert.ok(wrong.some((r) => r.status === "rejected"));

    const all = async () =>
      Promise.all([...(await files()), "suite.json"].map((f) => readFile(join(tests, f), "utf8")));
    const first = await all();
    assert.equal((await cli("generate", "--fresh")).code, 0);
    assert.deepEqual(await all(), first);

    await writeFile(join(root, ".quintael/config.yml"), "test: echo product-ran && exit 3\n");
    const checked = await cli("check");
    assert.equal(checked.code, 1);
    assert.match(checked.out, /product-ran[\s\S]*✗ 製品[\s\S]*終了コード 3/);
  });

  test("a changed model keeps the tests that still hold and adds what is needed", async () => {
    const { cli, models, files, pin } = await project();
    await pin();
    assert.equal((await cli("generate")).code, 0);
    const before = await files();
    // Now anyone may leave for the one who holds the seat.
    await writeFile(join(models, "seat.qnt"), seat('holder != ""'));
    assert.match((await cli("check")).out, /今のモデルより古い/);
    await pin();
    const made = await cli("generate");
    const [, kept, , gone] = /残した (\d+)、足した (\d+)、外した (\d+)/.exec(made.out) ?? [];
    assert.ok(Number(kept) > 0 && Number(gone) > 0, made.out);
    assert.equal(Number(kept) + Number(gone), before.length);
    const after = await files();
    assert.equal(before.filter((f) => after.includes(f)).length, Number(kept));
    const checked = await cli("check");
    assert.equal(checked.code, 0, checked.out);
  });

  test("a broken promise is shown as the way there, by the invariant it stands for", async () => {
    const { root, cli, bind } = await project();
    const invariant = (id: string, ...verified_by: object[]) => ({
      kind: "invariant",
      id,
      verified_by,
    });
    await bind(invariant("own", file(SEAT, "own_leaves"), SPEC), invariant("alone"));
    const r = await cli("check");
    assert.equal(r.code, 1);
    assert.match(
      r.out,
      /own（own_leaves）が破れる手順:\n\s+1\. leave\([ab]\) → result: NotYours\n/,
    );
    assert.match(r.out, /モデルで確かめない性質: alone/);
    const refused = await cli("pin");
    assert.equal(refused.code, 1);
    assert.match(refused.out, /記録しませんでした/);
    assert.equal(existsSync(join(root, "pins")), false);
    assert.match(r.out, /次: [\s\S]*モデルを直す[\s\S]*人に聞いて、要件を直す/);

    await bind(invariant("own", file(SEAT, "nowhere"), SPEC));
    assert.match((await cli("check")).out, /seat\.qnt に nowhere がありません/);
    await bind(invariant("own", file(SEAT), SPEC));
    assert.match((await cli("check")).out, /✗ 要件とモデルの対応[\s\S]*purpose に/);
    await bind(invariant("own", file(SEAT, "own_leaves")));
    assert.match((await cli("check")).out, /own: verified_by に、自分のファイル/);
  });

  test("a model is made of the files it imports, and one of others is searched whole", async () => {
    const { cli, models, bind } = await project(
      seat()
        .replace("module seat {", 'module seat {\n  import people.* from "./people"')
        .replace('Set("a", "b")', "NAMES"),
    );
    await writeFile(
      join(models, "people.qnt"),
      'module people { pure val NAMES = Set("a", "b") }\n',
    );
    assert.match((await cli("check")).out, /people\.qnt を verified_by に挙げている/);
    await writeFile(
      join(models, "till.qnt"),
      `module till {
  import people.* from "./people"
  import seat as S from "./seat"
  pure val WHO = NAMES
  var paid: Set[str]
  action init = all { S::init, paid' = Set() }
  action sit(who: str): bool = all { S::take(who), paid' = paid }
  action pay(who: str): bool = all { S::holder' = S::holder, S::result' = S::result, paid' = paid.union(Set(who)) }
  val onlySeated = paid.forall(p => S::holder == p)
}
`.replace("S::holder' = S::holder, S::result' = S::result", "S::keep"),
    );
    await writeFile(
      join(models, "till.yml"),
      "operations:\n  sit: { who: WHO }\n  pay: { who: WHO }\n",
    );
    await writeFile(
      join(models, "seat.qnt"),
      (await readFile(join(models, "seat.qnt"), "utf8")).replace(
        "  val own_leaves",
        "  action keep = all { holder' = holder, result' = result }\n  val own_leaves",
      ),
    );
    await bind(
      {
        kind: "requirement",
        id: "people",
        verified_by: [file(".quintael/models/people.qnt"), SPEC],
      },
      {
        kind: "invariant",
        id: "seated",
        verified_by: [file(".quintael/models/till.qnt", "onlySeated"), SPEC],
      },
    );
    const r = await cli("check");
    assert.match(r.out, /✓ モデル seat/);
    assert.match(
      r.out,
      /✗ モデル till\n\s+seated（onlySeated）が破れる手順:\n\s+1\. pay\([ab]\)\n/,
    );
    assert.doesNotMatch(r.out, /テスト群 till/);
  });

  test("what the search never reached, or cannot search, is not taken for good", async () => {
    const never = await project(
      seat("holder == who", '  val third = holder == "c"\n'),
      HOW.replace("someoneWaits", "third"),
    );
    assert.match((await never.cli("check")).out, /✗ モデル seat[\s\S]*third が一度も起きません/);
    const picks = await project(
      seat("holder == who", "  action any1 = { nondet w = PEOPLE.oneOf() take(w) }\n"),
      HOW.replace("operations:", "operations:\n  any1: {}"),
    );
    assert.match((await picks.cli("check")).out, /any1 の中で値を選んでいます/);
  });

  test("a requirement changed alone stays an error until pinned; so does a test changed by hand", async () => {
    const { root, cli, tests, files, pin } = await project();
    await pin();
    assert.equal((await cli("generate")).code, 0);
    assert.equal((await cli("check")).code, 0);
    // What is as it was pinned is not searched again, unless told to.
    assert.match((await cli("check")).out, /✓ モデル seat（変わっていない/);
    assert.match((await cli("check", "--all")).out, /✓ モデル seat\n/);
    assert.match((await cli("check", "seat")).out, /✓ モデル seat\n/);
    // Another way to search is for that once: too short a way never gets there, and the tests stay.
    const short = await cli("check", "--steps", "1");
    assert.match(short.out, /✗ モデル seat\n\s+someoneWaits が一度も[\s\S]*✓ テスト群 seat/);
    assert.match(
      (await cli("check", "--seed", "random")).out,
      /^seed: \d+\n[\s\S]*✓ モデル seat\n/,
    );
    assert.match((await cli("check", "--samples", "0")).out, /--samples は 1 以上/);
    assert.equal((await cli("check")).code, 0);
    await writeFile(join(root, ".ael/seat.k"), "a person");
    const changed = await cli("check");
    assert.equal(changed.code, 1);
    assert.match(changed.out, /✗ pin がまだ\n\s+\.ael\/seat\.k（モデル seat は前のまま/);
    await pin();
    assert.equal((await cli("check")).code, 0);
    await rm(join(tests, (await files())[0] ?? ""));
    assert.match((await cli("check")).out, /書き換えられています[\s\S]*次: quintael generate/);
  });

  test("init leaves what is there as it is", async () => {
    const { root, cli } = await project();
    const skill = join(root, ".claude/skills/quintael-ael/SKILL.md");
    assert.equal((await cli("init")).out.trim(), "もう揃っています");
    await writeFile(skill, "mine\n");
    assert.match((await cli("init")).out, /そのまま: .*quintael-ael/);
    assert.equal(await readFile(skill, "utf8"), "mine\n");
    assert.equal((await cli("init", "--renew-skills")).code, 0);
    assert.notEqual(await readFile(skill, "utf8"), "mine\n");
  });
});
