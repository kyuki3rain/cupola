import { describe, expect, it } from "vitest";
import { dirtyPaths, howToTryProblems, linesGone } from "../../src/core/checks.js";

describe("howToTryProblems", () => {
  const ok = (body: string) =>
    howToTryProblems(`# note\n\n## How to try\n\n${body}\n`, ["csv-export"]);

  it("takes a command whose file or name contains the epic's id", () => {
    expect(ok("1. run: `node src/csv-export.js` -> you see: a,b")).toEqual([]);
    expect(ok("```sh\ncsv-export --help\n```")).toEqual([]);
  });

  it("still refuses the ids in prose", () => {
    expect(ok("1. run: `node x.js` for csv-export and E1")).toEqual([
      expect.stringMatching(/internal IDs \(E1, csv-export\)/),
    ]);
  });
});

describe("linesGone", () => {
  const test = [
    'import { add } from "../src/list.js";',
    "test('adds an item', () => {",
    "  assert.equal(add(['a'], 'b').length, 2);",
    "});",
  ];

  it("keeps lines a formatter rewrote: quotes, trailing commas, wrapping, imports merged", () => {
    const now = [
      'import { add, remove } from "../src/list.js";',
      'test("adds an item", () => {',
      "  assert.equal(",
      '    add(["a"], "b").length,',
      "    2,",
      "  );",
      "});",
    ].join("\n");
    expect(linesGone(test, now)).toEqual([]);
  });

  it("keeps lines when assertions are added around them", () => {
    const now = [...test.slice(0, 3), "  assert.ok(true);", ...test.slice(3)].join("\n");
    expect(linesGone(test, now)).toEqual([]);
  });

  it("finds a value changed or a line removed", () => {
    expect(linesGone(test, test.join("\n").replace("2);", "3);"))).toEqual([test[2]]);
    expect(linesGone(test, [test[0], test[1], test[3]].join("\n"))).toEqual([test[2]]);
  });
});

describe("dirtyPaths", () => {
  it("reads the path of a modified file even when the output was trimmed", () => {
    expect(dirtyPaths("M src/a.ts\n M src/b.ts\n?? new.txt\nR  old.ts -> new.ts")).toEqual([
      "src/a.ts",
      "src/b.ts",
      "new.txt",
      "new.ts",
    ]);
  });
});
