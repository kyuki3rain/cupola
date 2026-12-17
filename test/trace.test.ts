import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArea } from "../src/catalog.js";
import { main } from "../src/main.js";
import { buildTrace, type Marker, type TestResult } from "../src/trace.js";

const area = `---
kind: behavior-area
method: 1
area: sharing
component: api
summary: Owners share lists by email
---

# Sharing

## What users do here
A list owner shares a list by email address.

<!-- precise layer -->

## Entries

### sharing.owner-shares-by-email
When a list's owner shares it with an email address, the API creates one share
and answers \`201\`.
- origin: catalog catalog-api-sharing
- verified: test
- model: share

### sharing.only-owner-can-share
When anyone other than the owner tries to share a list, the API answers \`404\`.
- origin: catalog catalog-api-sharing
- verified: test
- model: share, onlyOwnerShares

### sharing.invites-expire
Invitations expire after 14 days.
- origin: catalog catalog-api-sharing
- verified: none
- model: none: timing: an invitation's age is wall-clock time
- mark: known-issue invitations-never-expire

### sharing.audited-by-hand
Sharing is reviewed by support each month.
- origin: catalog catalog-api-sharing
- verified: manual: monthly support review
- model: none: external: support reviews it outside the system

## Retired
- \`sharing.old-share\` → \`sharing.owner-shares-by-email\` (catalog-api-sharing)
`;

const SHARING_MODEL = `module sharing {
  type Share = { owner: str, with: str }
  pure def share(shares: Set[Share], who: str, owner: str, address: str): Set[Share] =
    if (who == owner) shares.union(Set({ owner: owner, with: address })) else shares
  pure def onlyOwnerShares(who: str, owner: str): bool = who == owner
  run strangerSharesNothingTest = assert(share(Set(), "eve", "ann", "bob") == Set())
}
`;

/** A model with state: who shares with whom, by named actions so that traces say which was taken. */
const STATEFUL = `module sharing {
  pure def share(shares: Set[str], who: str, owner: str, address: str): Set[str] =
    if (who == owner) shares.union(Set(address)) else shares
  pure def onlyOwnerShares(who: str, owner: str): bool = who == owner
  var shares: Set[str]
  action init = shares' = Set()
  action annShares = nondet address = Set("bob", "cy").oneOf()
    shares' = share(shares, "ann", "ann", address)
  action eveShares = nondet address = Set("bob", "cy").oneOf()
    shares' = share(shares, "eve", "ann", address)
  action step = any { annShares, eveShares }
  val properties = shares.size() <= 2
  run annSharesTest = init.then(shares' = share(shares, "ann", "ann", "bob")).expect(shares == Set("bob"))
}
`;

describe("parseArea", () => {
  it("reads entries after the precise layer, with multi-line statements and fields", () => {
    const a = parseArea("services/api/behavior/sharing.md", "services/api/behavior", area);
    expect(a).toMatchObject({
      area: "sharing",
      component: "api",
      summary: "Owners share lists by email",
    });
    expect(a.entries.map((e) => e.id)).toEqual([
      "sharing.owner-shares-by-email",
      "sharing.only-owner-can-share",
      "sharing.invites-expire",
      "sharing.audited-by-hand",
    ]);
    expect(a.entries[0]).toMatchObject({
      statement:
        "When a list's owner shares it with an email address, the API creates one share and answers `201`.",
      origin: "catalog catalog-api-sharing",
      verified: "test",
      line: 18,
    });
    expect(a.entries[2]?.mark).toBe("known-issue invitations-never-expire");
    expect(a.retired).toEqual([{ id: "sharing.old-share", line: 45 }]);
    expect(a.entries[1]?.model).toBe("share, onlyOwnerShares");
  });
});

describe("parseArea, with the forms real files take", () => {
  const head =
    "---\nkind: behavior-area\nmethod: 1\narea: s\ncomponent: api\nsummary: x\n---\n\n<!-- precise layer -->\n\n";
  const parse = (body: string) => parseArea("behavior/s.md", "behavior", head + body);

  it("reads CRLF files", () => {
    const a = parseArea(
      "behavior/s.md",
      "behavior",
      `${head}### s.a\nStatement.\n- origin: spec x\n- verified: test\n`.replaceAll("\n", "\r\n"),
    );
    expect(a.entries[0]).toMatchObject({
      statement: "Statement.",
      origin: "spec x",
      verified: "test",
    });
  });

  it("skips fenced code and keeps fields after it", () => {
    const a = parse(
      "### s.a\nStatement:\n```sh\n# not a heading\n- origin: fake\n```\n- origin: spec x\n- verified: test\n",
    );
    expect(a.entries.map((e) => e.id)).toEqual(["s.a"]);
    expect(a.entries[0]).toMatchObject({ origin: "spec x", verified: "test" });
    expect(a.entries[0]?.statement).toContain("# not a heading");
  });

  it("keeps an entry open across indented lines, sub-bullets, and later prose", () => {
    const a = parse(
      "### s.a\nStatement.\n\n- verified: test\n  - a sub-bullet\nSome prose.\n- See also: - `s.b`\n- origin: spec x\n",
    );
    expect(a.entries[0]).toMatchObject({
      statement: "Statement.",
      origin: "spec x",
      verified: "test",
    });
    expect(a.retired).toEqual([]);
  });

  it("takes retired IDs only from retirement bullets outside entries", () => {
    const a = parse(
      "### s.a\nS.\n- origin: o\n- verified: test\n\n## Retired\n- `s.old` → `s.a` (spec x)\n- `s.older`\n",
    );
    expect(a.retired.map((r) => r.id)).toEqual(["s.old", "s.older"]);
  });

  it("notes a missing precise-layer marker", () => {
    expect(parseArea("behavior/s.md", "behavior", "---\narea: s\n---\n### s.a\nS.\n").precise).toBe(
      false,
    );
  });
});

describe("tests tagged with an epic's goals", () => {
  it("count for the entry that came from the epic's goal", () => {
    const system = parseArea(
      "behavior/sharing.md",
      "behavior",
      "---\narea: sharing\ncomponent: system\n---\n<!-- precise layer -->\n### sharing.by-email\nS.\n- origin: epic shared-lists E1\n- verified: acceptance\n",
    );
    const tag = (ref: string): Marker => ({ ref, file: "a.test.ts", line: 1, test: ref });
    const t = buildTrace(
      [system],
      [tag("shared-lists#E1"), tag("shared-lists#E2"), tag("lists#E1")],
      [],
      [],
    );
    expect(t.entries[0]?.tests.map((x) => x.test)).toEqual(["shared-lists#E1"]);
    expect(t.orphans).toEqual([]);
  });
});

describe("matching JUnit results to tagged tests", () => {
  const m = (file: string, test: string): Marker => ({ ref: "s.a", file, line: 1, test });
  const area = parseArea(
    "behavior/s.md",
    "behavior",
    "---\narea: s\n---\n<!-- precise layer -->\n### s.a\nS.\n- origin: o\n- verified: test\n",
  );
  const status = (marker: Marker, results: TestResult[]) =>
    buildTrace([area], [marker], results).entries[0]?.status;

  it("matches pytest, surefire, and go-junit-report names", () => {
    expect(
      status(m("svc/tests/test_share.py", "test_share_twice"), [
        {
          name: "test_share_twice[case1]",
          file: undefined,
          classname: "tests.test_share",
          result: "passed",
        },
      ]),
    ).toBe("passing");
    expect(
      status(m("src/test/java/com/ex/ShareTest.java", "sharesOnce"), [
        { name: "sharesOnce", file: undefined, classname: "com.ex.ShareTest", result: "failed" },
      ]),
    ).toBe("failing");
    expect(
      status(m("share/share_test.go", "TestShare"), [
        {
          name: "TestShare/twice",
          file: undefined,
          classname: "example.com/app/share",
          result: "passed",
        },
      ]),
    ).toBe("passing");
  });

  it("matches pytest classes, JUnit5 nested classes, Go root packages and t.Run subtests", () => {
    expect(
      status(m("svc/tests/test_share.py", "test_twice"), [
        {
          name: "test_twice",
          file: undefined,
          classname: "tests.test_share.TestShare",
          result: "passed",
        },
      ]),
    ).toBe("passing");
    expect(
      status(m("src/test/java/com/ex/ShareTest.java", "owner"), [
        { name: "owner", file: undefined, classname: "com.ex.ShareTest$Owner", result: "passed" },
      ]),
    ).toBe("passing");
    expect(
      status(m("share_test.go", "TestShare"), [
        { name: "TestShare", file: undefined, classname: "example.com/app", result: "passed" },
      ]),
    ).toBe("passing");
    expect(
      status(m("share/share_test.go", "shares twice"), [
        {
          name: "TestShare/shares_twice",
          file: undefined,
          classname: "example.com/app/share",
          result: "failed",
        },
      ]),
    ).toBe("failing");
  });

  it("reads Windows paths and bare file names, and does not take a file that only ends the same way", () => {
    expect(
      status(m("test/a.test.ts", "creates"), [
        { name: "creates", file: "test\\a.test.ts", result: "passed" },
      ]),
    ).toBe("passing");
    expect(
      status(m("a.test.ts", "creates"), [
        { name: "creates", file: undefined, classname: "a.test.ts", result: "passed" },
      ]),
    ).toBe("passing");
    expect(
      status(m("test/xa.test.ts", "creates"), [
        { name: "creates", file: "a.test.ts", result: "failed" },
      ]),
    ).toBe("no-result");
    expect(
      status(m("test_share.py", "test_x"), [
        { name: "test_x", file: undefined, classname: "test_share", result: "passed" },
        { name: "test_x", file: undefined, classname: "test_other", result: "failed" },
      ]),
    ).toBe("passing");
  });

  it("does not take another test whose name ends the same way", () => {
    expect(
      status(m("a.test.ts", "shares"), [
        { name: "share > also shares", file: "a.test.ts", result: "failed" },
      ]),
    ).toBe("no-result");
  });

  it("refuses a name shared across files when the report gives no file", () => {
    const results: TestResult[] = [
      { name: "creates", file: undefined, classname: "suite", result: "passed" },
      { name: "creates", file: undefined, classname: "suite", result: "failed" },
    ];
    expect(status(m("a.test.ts", "creates"), results)).toBe("no-result");
  });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-trace-"));
  execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".cupola"));
  writeFileSync(
    join(dir, ".cupola", "config.json"),
    JSON.stringify({
      version: 1,
      language: "en",
      hub: "acme/app",
      components: [{ name: "api", path: "services/api", role: "API" }],
      host: { kind: "github" },
      tracker: { kind: "files" },
      verification: { test_reports: ["reports/*.xml"] },
    }),
  );
  mkdirSync(join(dir, ".cupola/behavior/api"), { recursive: true });
  writeFileSync(join(dir, ".cupola/behavior/api", "sharing.md"), area);
  writeFileSync(join(dir, ".cupola/behavior/api", "sharing.qnt"), SHARING_MODEL);
  mkdirSync(join(dir, "services", "api", "test"), { recursive: true });
  writeFileSync(
    join(dir, "services", "api", "test", "share.test.ts"),
    [
      'describe("sharing", () => {',
      "  // @req sharing.owner-shares-by-email",
      '  it("creates one share", () => {});',
      '  it("rejects strangers @req sharing.only-owner-can-share", () => {});',
      "  // @req sharing.invites-expire @req sharing.audited-by-hand",
      '  it("two refs on one line", () => {});',
      "  // @req sharing.gone-entry",
      '  it("does something else", () => {});',
      "  // @req shared-lists#E3",
      '  it("acceptance example", () => {});',
      "});",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "services", "api", "test", "test_share.py"),
    "# @req sharing.owner-shares-by-email\ndef test_share_twice():\n    pass\n",
  );
  mkdirSync(join(dir, "reports"));
  writeFileSync(
    join(dir, "reports", "junit.xml"),
    `<?xml version="1.0"?>
<testsuites><testsuite name="api">
  <testcase classname="services/api/test/share.test.ts" name="sharing &gt; creates one share"/>
  <testcase classname="services/api/test/share.test.ts" name="sharing &gt; rejects strangers @req sharing.only-owner-can-share"><failure message="404 expected"/></testcase>
  <testcase classname="test_share" name="test_share_twice"/>
</testsuite></testsuites>`,
  );
  git(dir, "add", ".");
  return dir;
}

async function cupola(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const code = await main([...argv, "--json"], {
    out: (l) => out.push(l),
    err: () => {},
    cwd,
    env: {},
  });
  return { code, json: JSON.parse(out.join("\n")) };
}

describe("Cupola's places", () => {
  it("follow the configuration, and markers are found in scripts kept under .cupola/", async () => {
    const dir = repo();
    const config = JSON.parse(readFileSync(join(dir, ".cupola", "config.json"), "utf8"));
    config.paths = { behavior: "docs/behavior" };
    writeFileSync(join(dir, ".cupola", "config.json"), JSON.stringify(config));
    mkdirSync(join(dir, "docs"));
    git(dir, "mv", ".cupola/behavior", "docs/behavior");
    mkdirSync(join(dir, ".cupola", "acceptance", "shared-lists"), { recursive: true });
    writeFileSync(
      join(dir, ".cupola", "acceptance", "shared-lists", "check.sh"),
      "# @req sharing.audited-by-hand\necho ok\n",
    );
    git(dir, "add", ".");
    expect((await cupola(dir, "trace", "--index")).json).toEqual({
      written: ["docs/behavior/api/README.md"],
    });
    const { json } = await cupola(dir, "trace");
    const audited = json.entries.find((e: { id: string }) => e.id === "sharing.audited-by-hand");
    expect(audited.tests.map((t: { file: string }) => t.file)).toContain(
      ".cupola/acceptance/shared-lists/check.sh",
    );
    expect(json.orphans.map((o: { ref: string }) => o.ref)).toEqual(["sharing.gone-entry"]);
  });
});

describe("the catalog directory", () => {
  it("reports what no component reads: an area directly in it, a directory of no component", async () => {
    const dir = repo();
    writeFileSync(join(dir, ".cupola", "behavior", "sharing.md"), area);
    mkdirSync(join(dir, ".cupola", "behavior", "apy"));
    git(dir, "add", ".");
    const problems = (await cupola(dir, "check")).json.problems.map(
      (p: { file: string; message: string }) => `${p.file}: ${p.message}`,
    );
    expect(problems).toEqual(
      expect.arrayContaining([
        ".cupola/behavior/apy: no component of this repository is apy: its areas are not read",
        ".cupola/behavior/sharing.md: areas go in .cupola/behavior/<component>/: this one is not read",
      ]),
    );
  });
});

describe("area names", () => {
  it("are the repository's: a second area of the same name is reported", async () => {
    const dir = repo();
    const config = JSON.parse(readFileSync(join(dir, ".cupola", "config.json"), "utf8"));
    config.components.push({ name: "web", path: "web", role: "Web" });
    writeFileSync(join(dir, ".cupola", "config.json"), JSON.stringify(config));
    mkdirSync(join(dir, ".cupola", "behavior", "web"), { recursive: true });
    writeFileSync(
      join(dir, ".cupola", "behavior", "web", "sharing.md"),
      area.replace("component: api", "component: web"),
    );
    git(dir, "add", ".");
    const messages = (await cupola(dir, "check")).json.problems.map(
      (p: { message: string }) => p.message,
    );
    expect(messages).toContain(
      "area sharing is also .cupola/behavior/api/sharing.md: name this one <component>-sharing",
    );
  });
});

describe("cupola trace", () => {
  it("maps entries to tagged tests and their latest results", async () => {
    const { json } = await cupola(repo(), "trace");
    const byId = Object.fromEntries(json.entries.map((e: { id: string }) => [e.id, e]));
    expect(byId["sharing.owner-shares-by-email"]).toMatchObject({
      status: "passing",
      tests: [
        {
          file: "services/api/test/share.test.ts",
          line: 2,
          test: "creates one share",
          result: "passed",
        },
        {
          file: "services/api/test/test_share.py",
          line: 1,
          test: "test_share_twice",
          result: "passed",
        },
      ],
    });
    expect(byId["sharing.only-owner-can-share"].status).toBe("failing");
    expect(byId["sharing.invites-expire"].tests).toHaveLength(1);
    expect(byId["sharing.audited-by-hand"].tests).toHaveLength(1);
    expect(byId["sharing.invites-expire"].status).toBe("no-result");
    expect(json.orphans.map((o: { ref: string }) => o.ref)).toEqual(["sharing.gone-entry"]);
    expect(json.epicRefs.map((o: { ref: string }) => o.ref)).toEqual(["shared-lists#E3"]);
  });

  it("writes the index, which check then finds up to date", async () => {
    const dir = repo();
    expect((await cupola(dir, "trace", "--index")).json).toEqual({
      written: [".cupola/behavior/api/README.md"],
    });
    expect(readFileSync(join(dir, ".cupola/behavior/api", "README.md"), "utf8")).toContain(
      "| [sharing](sharing.md) | api | Owners share lists by email |",
    );
  });
});

describe("cupola check", () => {
  it("reports broken catalog rules, orphans, a stale index, and placeholders", async () => {
    const dir = repo();
    const broken = area
      .replace("### sharing.only-owner-can-share", "### sharing.owner-shares-by-email")
      .replace("- verified: none", "- verified: maybe")
      .replace("### sharing.audited-by-hand", "### sharing.old-share")
      .replace("A list owner shares", "{{who}} shares");
    writeFileSync(join(dir, ".cupola/behavior/api", "sharing.md"), broken);
    // A catalog keeps only its notes under the epics: no epic.md is missing there.
    mkdirSync(join(dir, ".cupola/epics/api-catalog/notes"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics/api-catalog/notes/draft.md"), "notes\n");
    const { code, json } = await cupola(dir, "check");
    expect(code).toBe(1);
    const messages = json.problems.map((p: { message: string }) => p.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        "sharing.owner-shares-by-email is used twice; the later one is renamed",
        'sharing.invites-expire: verified "maybe" is not one of the allowed values',
        "sharing.old-share is retired and must not be used again",
        "@req sharing.gone-entry names no catalog entry",
        "out of date; run `cupola trace --index`",
        "template placeholder left ({{…}})",
      ]),
    );
    expect(messages).not.toContain("no epic.md: an epic's folder holds it");
  });

  // A missing goal is said when the epic is written (epic new, revise); an epic already released is
  // history, and warning about it on every check only teaches people to skip warnings.
  it("says nothing about a spec with no goal", async () => {
    const dir = repo();
    writeFileSync(
      join(dir, "services", "api", "test", "share.test.ts"),
      '// @req sharing.owner-shares-by-email\nit("creates one share", () => {});\n',
    );
    await cupola(dir, "trace", "--index");
    mkdirSync(join(dir, ".cupola/epics/shared-lists"), { recursive: true });
    writeFileSync(
      join(dir, ".cupola/epics/shared-lists/epic.md"),
      '---\nkind: epic\nmethod: 1\nid: shared-lists\ntitle: "Lists can be shared"\nspecs:\n  - id: api\n    component: api\n    mode: light\n    delivery: deploy\n---\n\n# Lists\n',
    );
    const { code, json } = await cupola(dir, "check");
    expect(code).toBe(0);
    expect(json.ok).toBe(true);
    expect(json.problems).toEqual([]);
  });

  it("passes a clean catalog", async () => {
    const dir = repo();
    writeFileSync(
      join(dir, "services", "api", "test", "share.test.ts"),
      '// @req sharing.owner-shares-by-email\nit("creates one share", () => {});\n',
    );
    await cupola(dir, "trace", "--index");
    expect(await cupola(dir, "check")).toEqual({
      code: 0,
      json: { ok: true, problems: [] },
    });
  });

  it("checks that areas belong to their directory's component, and ignores braces in fenced code", async () => {
    const dir = repo();
    const wrong = area
      .replace("component: api", "component: system")
      .replace("A list owner shares", "```js\nconst t = `{{name}}`;\n```\nA list owner shares");
    writeFileSync(join(dir, ".cupola/behavior/api", "sharing.md"), wrong);
    const { json } = await cupola(dir, "check");
    const messages = json.problems.map((p: { message: string }) => p.message);
    expect(messages).toContain(
      "component is system, but areas in .cupola/behavior/api/ belong to api",
    );
    expect(messages).not.toContain("template placeholder left ({{…}})");
  });

  it("warns about a report it cannot read, and goes on", async () => {
    const dir = repo();
    writeFileSync(join(dir, "reports", "broken.xml"), "<testsuite><testcase");
    const { code, json } = await cupola(dir, "trace");
    expect(code).toBe(0);
    expect(json.warnings).toEqual([
      expect.stringMatching(/^reports\/broken\.xml: not readable as JUnit XML/),
    ]);
  });

  it("finds markers outside catalog directories even in a directory named behavior", async () => {
    const dir = repo();
    mkdirSync(join(dir, "src", "behavior"), { recursive: true });
    writeFileSync(
      join(dir, "src", "behavior", "a.test.ts"),
      '// @req sharing.invites-expire\nit("expires", () => {});\n',
    );
    execFileSync("git", ["add", "."], { cwd: dir });
    const { json } = await cupola(dir, "trace");
    const entry = json.entries.find((e: { id: string }) => e.id === "sharing.invites-expire");
    expect(entry.tests).toContainEqual({
      file: "src/behavior/a.test.ts",
      line: 1,
      test: "expires",
      result: null,
    });
  });

  it("flags placeholders left in inline code, such as a retired ID", async () => {
    const dir = repo();
    writeFileSync(
      join(dir, ".cupola/behavior/api", "sharing.md"),
      `${area}- \`{{area}}.{{old-name}}\` → \`sharing.new\`\n`,
    );
    const { json } = await cupola(dir, "check");
    expect(json.problems.map((p: { message: string }) => p.message)).toContain(
      "template placeholder left ({{…}})",
    );
  });
});

describe("behavior models", () => {
  const areaFile = (dir: string) => join(dir, ".cupola/behavior/api", "sharing.md");
  const modelFile = (dir: string) => join(dir, ".cupola/behavior/api", "sharing.qnt");
  const messages = async (dir: string) =>
    (await cupola(dir, "check")).json.problems.map((p: { message: string }) => p.message);

  it("needs every entry to name its model, or say which kind of behavior no model holds", async () => {
    const dir = repo();
    writeFileSync(
      areaFile(dir),
      area
        .replace("- model: share\n", "")
        .replace("none: timing: an invitation's age", "none: tedious: an invitation's age")
        .replace("- model: share, onlyOwnerShares", "- model: share, ownerOnly"),
    );
    expect(await messages(dir)).toEqual(
      expect.arrayContaining([
        "sharing.owner-shares-by-email has no model (a name in sharing.qnt, or none: <kind>: <why>)",
        "sharing.invites-expire: model: none takes one of appearance, external, timing, not tedious",
        "sharing.only-owner-can-share: model names ownerOnly, which sharing.qnt does not declare",
      ]),
    );
  });

  it("needs a model beside every area with entries, and one that Quint reads", async () => {
    const dir = repo();
    rmSync(modelFile(dir));
    writeFileSync(join(dir, ".cupola/behavior/api", "stray.qnt"), "module stray {}\n");
    expect(await messages(dir)).toEqual(
      expect.arrayContaining([
        "sharing has no model: write .cupola/behavior/api/sharing.qnt (`cupola template behavior-model`)",
        "no area stray.md beside it: a model belongs to an area",
      ]),
    );
    writeFileSync(modelFile(dir), SHARING_MODEL.replace("address: str", "to: str"));
    expect((await messages(dir)).join("\n")).toMatch(/line 3: \[QNT101\] Built-in name 'to'/);
  });

  it("runs the examples and, for a model with state, its properties over random runs", async () => {
    const dir = repo();
    const stateful = STATEFUL;
    writeFileSync(modelFile(dir), stateful);
    const ok = await cupola(dir, "model", "check");
    expect(ok).toMatchObject({
      code: 0,
      json: {
        ok: true,
        models: [{ area: "sharing", examples: "passed", properties: "held" }],
      },
    });
    writeFileSync(modelFile(dir), stateful.replace("shares.size() <= 2", "shares.size() <= 1"));
    const broken = await cupola(dir, "model", "check", "sharing");
    expect(broken.code).toBe(1);
    expect(broken.json.models).toEqual([
      expect.objectContaining({ examples: "passed", properties: "violated" }),
    ]);
    writeFileSync(modelFile(dir), stateful.replaceAll("init", "start"));
    expect((await cupola(dir, "model", "check")).json.problems).toEqual([
      expect.objectContaining({
        message:
          "a model has state (a var) and declares init, step, properties, so that its traces can be replayed; missing init",
      }),
    ]);
  }, 120_000);

  it("writes traces beside the model, the same each time, and checks a test replays them", async () => {
    const dir = repo();
    writeFileSync(modelFile(dir), STATEFUL);
    const traces = join(dir, ".cupola/behavior/api/sharing.traces");
    const first = await cupola(dir, "model", "traces");
    expect(first.json).toMatchObject({ ok: true, models: [{ area: "sharing", traces: 30 }] });
    const names = readdirSync(traces).sort();
    expect(names.every((n) => /^run-\d+\.itf\.json$/.test(n))).toBe(true);
    expect(names).toContain("run-0.itf.json");
    const run = JSON.parse(readFileSync(join(traces, "run-0.itf.json"), "utf8"));
    expect(run["#meta"]).toEqual({ format: "ITF", source: ".cupola/behavior/api/sharing.qnt" });
    expect(run.states[1]["mbt::actionTaken"]).toMatch(/^(annShares|eveShares)$/);
    const before = readFileSync(join(traces, "run-3.itf.json"), "utf8");
    await cupola(dir, "model", "traces", "sharing");
    expect(readFileSync(join(traces, "run-3.itf.json"), "utf8")).toBe(before);

    // No test replays them yet: a note that names the tag is not a test.
    writeFileSync(join(dir, "services", "api", "note.md"), "Replayed with `@model sharing`.\n");
    const missing = await cupola(dir, "model", "traces", "--check");
    expect(missing.code).toBe(1);
    expect(missing.json.problems.map((p: { message: string }) => p.message)).toEqual([
      expect.stringMatching(/^no conformance test: tag a test that replays .*sharing\.traces\/ /),
    ]);
    writeFileSync(
      join(dir, "services", "api", "test", "sharing.model.test.ts"),
      "// @model sharing: replays the traces on the core\n",
    );
    expect(await cupola(dir, "model", "traces", "--check")).toMatchObject({
      code: 0,
      json: { ok: true, models: [{ tests: ["services/api/test/sharing.model.test.ts"] }] },
    });

    // The model changed and the traces did not.
    writeFileSync(modelFile(dir), STATEFUL.replaceAll('Set("bob", "cy")', 'Set("bob", "dee")'));
    expect((await cupola(dir, "model", "traces", "--check")).json.problems).toEqual([
      expect.objectContaining({
        message: "the traces are not what the model gives now: run `cupola model traces sharing`",
      }),
    ]);

    // A mutant's traces go elsewhere, and leave the committed ones alone.
    const mutant = join(dir, "mutant.qnt");
    // It breaks its own example and property on purpose: its traces are still written, for the
    // conformance test alone to catch it.
    writeFileSync(
      mutant,
      STATEFUL.replace("shares.union(Set(address))", 'shares.union(Set(address, "zed"))').replace(
        "shares.size() <= 2",
        "shares.size() <= 1",
      ),
    );
    const out = join(dir, "mutant-traces");
    expect(
      (await cupola(dir, "model", "traces", "sharing", "--model", mutant, "--out", out)).code,
    ).toBe(0);
    expect(readdirSync(out)).toContain("run-0.itf.json");
    expect(readFileSync(join(traces, "run-3.itf.json"), "utf8")).toBe(before);
  }, 120_000);
});
