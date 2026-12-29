#!/usr/bin/env node
// 見本のアダプター。ケースを一つの JSON ファイルに置く。Notion や Jira なら、load と save の代わりに、その API を呼ぶ。
// 使い方（.cupola/config.yaml）: cases: node tools/adapter.mjs ../cases.json
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [file, op] = process.argv.slice(2);
const { id, title, text, note } = JSON.parse(readFileSync(0, "utf8"));
const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : []);
const save = (all) => writeFileSync(file, JSON.stringify(all, null, 2));
const told = (c) => ({ id: c.id, title: c.title, url: `https://tracker.example/${c.id}` });

const all = load();
const one = () => {
  const c = all.find((c) => c.id === id);
  if (c) return c;
  console.error(`${id} がありません`); // 断る時は、訳を標準エラーに書き、0 以外で終わる
  process.exit(1);
};

const ops = {
  "cases.list": () => all.filter((c) => c.open).map(told),
  "cases.read": () => ({ ...told(one()), text: one().text, open: one().open, comments: one().comments }),
  "cases.add": () => {
    const c = { id: `CASE-${all.length + 1}`, title, text, open: true, comments: [] };
    save([...all, c]);
    return told(c);
  },
  "cases.close": () => {
    const c = one();
    if (!c.open) return;
    c.comments.push({ by: "cupola", at: new Date().toISOString(), text: note });
    c.open = false;
    save(all);
  },
};
if (!ops[op]) {
  console.error(`知らない操作です: ${op}`);
  process.exit(1);
}
const answer = ops[op]();
if (answer !== undefined) console.log(JSON.stringify(answer));
