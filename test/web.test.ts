import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SetupError } from "../src/runner/driver.ts";
import { webDriver } from "../src/runner/web.ts";

const PAGE = `<dialog><a href="#menu">ホーム</a><p>下書き</p></dialog>
<nav><a href="#top" onclick="document.title = 'clicked'">ホーム</a></nav><p>一覧</p>
<button onclick="this.after('一つ目')">パネル</button><button onclick="document.getElementById('said').textContent = '二つ目'">パネル</button><p id="said">まだ</p>`;

test("words count as seen when any of them can be seen", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cupola-web-"));
  await writeFile(
    join(dir, "server.js"),
    `require("node:http").createServer((_, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(${JSON.stringify(PAGE)});
}).listen(process.env.PORT, "::1");`,
  );
  const driver = webDriver("node server.js", dir);
  try {
    const session = await driver.open().catch((e: unknown) => {
      if (e instanceof SetupError) return undefined;
      throw e;
    });
    if (!session) return t.skip("no browser here");
    try {
      const out = await session.send({ do: [{ click: "ホーム" }] });
      assert.equal(await session.check({ see: ["ホーム"], not_see: ["下書き"] }, out), undefined);
      assert.match((await session.check({ see: ["下書き"] }, out)) ?? "", /見えません/);
      assert.match((await session.check({ not_see: ["ホーム"] }, out)) ?? "", /見えています/);
      const second = await session.send({ do: [{ click: ["パネル", 2] }] });
      assert.equal(await session.check({ see: ["二つ目"] }, second), undefined);
      await assert.rejects(session.send({ do: [{ click: ["パネル", 3] }] }), /3 個見つかりません/);
    } finally {
      await session.close();
    }
  } finally {
    await driver.dispose();
  }
});
