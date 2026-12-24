import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SetupError } from "../src/runner/driver.ts";
import { webDriver } from "../src/runner/web.ts";

const PAGE = `<dialog><a href="#menu">Home</a><p>Draft</p></dialog>
<nav><a href="#top" onclick="document.title = 'clicked'">Home</a></nav><p>List</p>
<button onclick="this.after('first')">Panel</button><button onclick="document.getElementById('said').textContent = 'second'">Panel</button><p id="said">not yet</p>
<script>setTimeout(() => { const b = document.createElement("button"); b.textContent = "Late"; b.onclick = () => { document.getElementById("said").textContent = "came up"; }; document.body.append(b); }, 1500)</script>`;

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
      const out = await session.send({ do: [{ click: "Home" }] });
      assert.equal(await session.check({ see: ["Home"], not_see: ["Draft"] }, out), undefined);
      assert.match(
        (await session.check({ see: ["Draft"] }, out)) ?? "",
        /should be seen and is not/,
      );
      assert.match(
        (await session.check({ not_see: ["Home"] }, out)) ?? "",
        /should not be seen and is/,
      );
      const second = await session.send({ do: [{ click: ["Panel", 2] }] });
      assert.equal(await session.check({ see: ["second"] }, second), undefined);
      // Such as a dialog that comes up after an animation.
      const late = await session.send({ goto: "/", do: [{ click: "Late" }] });
      assert.equal(await session.check({ see: ["came up"] }, late), undefined);
      await assert.rejects(
        session.send({ do: [{ click: ["Panel", 3] }] }),
        /not on the screen 3 times/,
      );
    } finally {
      await session.close();
    }
  } finally {
    await driver.dispose();
  }
});
