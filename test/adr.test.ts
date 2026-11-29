import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkAdrs, listAdrs, renderAdrList } from "../src/adr.js";

const DIR = ".cupola/adr";

const adr = (id: string, date: string, extra = "") => `---
kind: adr
method: 1
id: ${id}
date: ${date}
summary: "In the context of sharing, we chose ${id} over the recommendation, because family signs up late."
applies-to: [api, sharing]
from: card shared-lists-api#2
${extra}---

# ${id}
`;

describe("decision records", () => {
  function records(): string {
    const root = mkdtempSync(join(tmpdir(), "cupola-adr-"));
    mkdirSync(join(root, DIR), { recursive: true });
    writeFileSync(
      join(root, DIR, "expire-invitations.md"),
      adr("expire-invitations", "2026-10-01"),
    );
    writeFileSync(
      join(root, DIR, "keep-invitations-forever.md"),
      adr("keep-invitations-forever", "2026-11-20", "supersedes: expire-invitations\n"),
    );
    writeFileSync(
      join(root, DIR, "retry-uploads.md"),
      adr("retry-uploads", "2026-11-01").replace(
        "[api, sharing]",
        "[uploader, operations.retries]",
      ),
    );
    return root;
  }

  it("are listed newest first, derived from their front matter, with what supersedes them", async () => {
    const root = records();
    const { adrs, problems } = await listAdrs(root, DIR);
    expect(problems).toEqual([]);
    expect(adrs.map((a) => [a.id, a.supersededBy])).toEqual([
      ["keep-invitations-forever", undefined],
      ["retry-uploads", undefined],
      ["expire-invitations", "keep-invitations-forever"],
    ]);
    expect(adrs[0]).toMatchObject({
      date: "2026-11-20",
      "applies-to": ["api", "sharing"],
      file: ".cupola/adr/keep-invitations-forever.md",
    });
    expect(renderAdrList(adrs)).toMatch(
      /^keep-invitations-forever — 2026-11-20 — api, sharing — In the context[\s\S]*\n\nSuperseded:\nexpire-invitations — superseded by keep-invitations-forever$/,
    );
  });

  it("are narrowed by applies-to, a value matching its dotted children", async () => {
    const root = records();
    expect((await listAdrs(root, DIR, ["operations"])).adrs.map((a) => a.id)).toEqual([
      "retry-uploads",
    ]);
    expect((await listAdrs(root, DIR, ["sharing", "nothing"])).adrs.map((a) => a.id)).toEqual([
      "keep-invitations-forever",
      "expire-invitations",
    ]);
    expect((await listAdrs(root, DIR, ["oper"])).adrs).toEqual([]);
  });

  it("are checked one by one, and no index is kept to go stale", async () => {
    const root = records();
    expect(await checkAdrs(root, DIR)).toEqual([]);
    writeFileSync(join(root, DIR, "bad.md"), adr("other-name", "2026-11-21"));
    expect((await checkAdrs(root, DIR)).map((p) => p.message)).toContain(
      "id is other-name, but the file is bad.md",
    );
  });
});
