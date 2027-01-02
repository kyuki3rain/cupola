/** 順番で変わる決まりを、本物の Quint で見る。一つのリポジトリだけの監視塔で。 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { edit, git, put, run } from "./kit.ts";

const MODEL = `module seat {
  var taken: int
  action init = taken' = 0
  action take = all { taken < 2, taken' = taken + 1 }
  action leave = all { taken > 0, taken' = taken - 1 }
  action step = any { take, leave }
  invariant oneAtATime = taken <= 1
}
`;
const RULES = `import ael
import ael.impl
import ael.ref

ael.Component("counter") {
    title = "受付"
    statement = "席を貸す。"
    preserves = [ref.invariant("one_at_a_time")]
}
ael.Invariant("one_at_a_time") {
    title = "一度に一人"
    statement = "席には、同時に一人しか座れない。"
    scope = [ref.component("counter")]
}
impl.Bind(ref.invariant("one_at_a_time")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "oneAtATime"), impl.file(".ael/seat.k")]
}
`;

test("決まりが破れる手順を見つけたら止め、直して記録するまで通さない", () => {
  const dir = mkdtempSync(join(tmpdir(), "cupola-quint-"));
  git(dir, "init", "-q", "-b", "main");
  put(dir, { ".cupola/config.yaml": `projects:\n  app: { path: ., test: 'echo "<testcase name=\\"ok\\"/>" > "$CUPOLA_REPORT"' }\n` });
  assert.equal(run(dir, ["init"]).code, 0);
  put(dir, { ".quintael/models/seat.qnt": MODEL, ".ael/seat.k": RULES });
  const broken = run(dir, ["test", "--all"]);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /✗ 要件とモデルが通りません[\s\S]*one_at_a_time[\s\S]*take[\s\S]*take/);
  assert.equal(run(dir, ["quintael", "pin"]).code, 1, "破れている間は記録しない");
  edit(dir, ".quintael/models/seat.qnt", "taken < 2", "taken < 1");
  assert.match(run(dir, ["test", "--all"]).out, /pin がまだ/);
  assert.equal(run(dir, ["quintael", "pin"]).code, 0);
  const fine = run(dir, ["test", "--all"]);
  assert.equal(fine.code, 0, fine.out);
});
