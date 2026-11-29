import { existsSync } from "node:fs";
import { glob, readFile } from "node:fs/promises";
import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import type { Area } from "./catalog.js";
import { git, gitRaw } from "./git.js";

/** A test tagged `@req <ref>`. */
export interface Marker {
  ref: string;
  file: string;
  line: number;
  /** The test the marker scopes to, when it can be told. */
  test: string | undefined;
}

export interface TestResult {
  name: string;
  file: string | undefined;
  classname?: string | undefined;
  result: "passed" | "failed" | "skipped";
}

const REF = /@req\s+([a-z0-9-]+\.[a-z0-9-]+|[a-z0-9-]+#[A-Z]+[0-9]+(?:\.[ag][0-9]+)?)/g;
const TEST_NAME: RegExp[] = [
  /\b(?:it|test|specify|scenario|t\.Run)\s*(?:\.\w+\s*)?\(\s*(["'`])(.+?)\1/, // JS/TS, Go subtests
  /\bdef\s+(test_\w+)/, // Python
  /\bfunc\s+(Test\w+)/, // Go
  /\bfn\s+(\w+)\s*\(/, // Rust (after #[test])
  /\bfun\s+`?([^`(]+?)`?\s*\(/, // Kotlin
  /\bvoid\s+(\w+)\s*\(/, // JVM
];

function testName(line: string): string | undefined {
  for (const re of TEST_NAME) {
    const m = re.exec(line);
    if (m) return m[2] ?? m[1];
  }
  return undefined;
}

/**
 * Finds `@req` markers in tracked text files with `git grep`, so a large
 * repository is not read file by file. A marker scopes to the test on its own
 * line, or to the next test declared within a few lines below it.
 */
export async function findMarkers(
  root: string,
  exclude: string[] = [],
  /** A commit to read instead of the working tree. */
  at?: string,
): Promise<Marker[]> {
  let out: string;
  try {
    out = await git(root, [
      "grep",
      "-n",
      "-o",
      "-I",
      "-z",
      "-E",
      "@req[[:space:]]",
      ...(at ? [at] : []),
      "--",
      ":!*.md",
      // Cupola's own records; the acceptance checks under `.cupola/` carry markers too.
      ":!.cupola/runs/",
      ":!.cupola/work/",
      ":!.cupola/*.json",
      ...exclude.map((d) => `:!${d}/`),
    ]);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return []; // no matches
    throw error;
  }
  const byFile = new Map<string, Set<number>>(); // -o prints a line once per match
  for (const line of out.split("\n")) {
    const [named, lineNo] = line.split("\0");
    // At a commit, git grep names each file `<commit>:<path>`.
    const file = at && named?.startsWith(`${at}:`) ? named.slice(at.length + 1) : named;
    if (!file || !lineNo) continue;
    byFile.set(file, (byFile.get(file) ?? new Set()).add(Number(lineNo)));
  }
  const markers: Marker[] = [];
  for (const [file, numbers] of byFile) {
    const text = at
      ? await gitRaw(root, ["show", `${at}:${file}`])
      : await readFile(join(root, file), "utf8");
    const lines = text.split(/\r?\n/);
    for (const n of numbers) {
      const line = lines[n - 1] ?? "";
      for (const m of line.matchAll(REF)) {
        let test = testName(line);
        for (let j = n; !test && j < Math.min(lines.length, n + 5); j++)
          test = testName(lines[j] ?? "");
        markers.push({ ref: m[1] ?? "", file, line: n, test });
      }
    }
  }
  return markers;
}

/**
 * The markers of a checkout and of the code mounted in it (`documents: "hub"`): each mounted
 * repository is grepped on its own, its
 * files named from the hub's root (`<clone>/<path>`). With `at`, the hub is
 * read at that commit and each mounted repository at the commit `codeAt`
 * gives it; a repository it gives none is skipped.
 */
export async function findAllMarkers(
  root: string,
  mounts: (string | CodeSource)[],
  exclude: string[] = [],
  at?: { hub: string; codeAt: (dir: string) => Promise<string | undefined> },
): Promise<Marker[]> {
  const out = await findMarkers(root, exclude, at?.hub);
  for (const mount of mounts) {
    const source = typeof mount === "string" ? { dir: mount, path: join(root, mount) } : mount;
    const { dir, path } = source;
    if (!existsSync(join(path, ".git"))) continue;
    const commit = at ? await at.codeAt(dir) : source.ref;
    if (at && !commit) continue;
    for (const m of await findMarkers(path, [], commit))
      out.push({ ...m, file: `${dir}/${m.file}` });
  }
  return out;
}

/** Where to read a code repository's markers: a checkout, at a commit or its working tree. */
export interface CodeSource {
  /** Where it is mounted in the hub's tree: the prefix of its files. */
  dir: string;
  path: string;
  ref?: string;
}

/** Test results from JUnit XML reports matching the configured globs. Unreadable reports are skipped. */
export async function readReports(
  root: string,
  patterns: string[],
  /** Top-level directories not to look in: the other repositories cloned under the hub. */
  skip: string[] = [],
): Promise<{ results: TestResult[]; warnings: string[] }> {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    isArray: (n) => n === "testcase" || n === "testsuite",
  });
  const results: TestResult[] = [];
  const warnings: string[] = [];
  for (const pattern of patterns) {
    const exclude = (f: string) => skip.some((d) => f === d || f.startsWith(`${d}/`));
    for await (const file of glob(pattern, { cwd: root, exclude })) {
      if (exclude(file)) continue;
      let xml: unknown;
      try {
        xml = parser.parse(await readFile(join(root, file), "utf8"), true);
      } catch (error) {
        warnings.push(
          `${file}: not readable as JUnit XML (${(error as Error).message.split("\n")[0]})`,
        );
        continue;
      }
      const walk = (node: unknown, suiteFile: string | undefined) => {
        if (!node || typeof node !== "object") return;
        const n = node as Record<string, unknown>;
        const here = typeof n.file === "string" ? n.file : suiteFile;
        if (Array.isArray(n.testcase)) {
          for (const c of n.testcase as Record<string, unknown>[]) {
            const result: TestResult["result"] =
              "failure" in c || "error" in c ? "failed" : "skipped" in c ? "skipped" : "passed";
            results.push({
              name: String(c.name ?? ""),
              file: typeof c.file === "string" ? c.file : here,
              classname: typeof c.classname === "string" ? c.classname : undefined,
              result,
            });
          }
        }
        for (const key of ["testsuites", "testsuite"]) {
          const child = n[key];
          if (Array.isArray(child)) for (const c of child) walk(c, here);
          else walk(child, here);
        }
      };
      walk(xml, undefined);
    }
  }
  return { results, warnings };
}

function sameTest(name: string, test: string): boolean {
  return (
    name === test ||
    name.endsWith(` > ${test}`) || // vitest; jest-junit with ancestorSeparator " > "
    name.endsWith(` › ${test}`) ||
    name.startsWith(`${test}[`) || // pytest parameters
    name.startsWith(`${test}/`) || // a Go test with subtests
    name.endsWith(`/${test.replaceAll(" ", "_")}`) // a Go subtest, from t.Run
  );
}

const slashes = (path: string) => path.replaceAll("\\", "/");

/** Whether two repository paths name the same file, one possibly relative to a subdirectory. */
function samePath(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Whether a result comes from the marker's file, judged by whatever the report gives. */
function sameFile(marker: Marker, r: TestResult): boolean | undefined {
  if (r.file) return samePath(slashes(r.file), marker.file);
  const cls = r.classname ? slashes(r.classname).replace(/\$.*$/, "") : undefined;
  if (!cls) return undefined;
  const ext = /\.[A-Za-z0-9]+$/.exec(marker.file)?.[0];
  if (ext && cls.endsWith(ext)) return samePath(cls, marker.file); // a file path: vitest, jest
  if (cls.includes("/")) {
    // a package path: go-junit-report
    const dir = marker.file.split("/").slice(0, -1).join("/");
    if (dir === "") return undefined; // the module's root package: nothing to compare
    return samePath(cls, dir) || dir.split("/").at(-1) === cls.split("/").at(-1);
  }
  if (cls.includes(".")) {
    // a dotted module, possibly followed by classes: pytest, surefire
    const dotted = marker.file.replace(/\.[^./]+$/, "").replaceAll("/", ".");
    const parts = cls.split(".");
    for (let k = 0; k < Math.min(3, parts.length - 1) + 1; k++) {
      const c = parts.slice(0, parts.length - k).join(".");
      if (c === dotted || dotted.endsWith(`.${c}`)) return true;
    }
    return false;
  }
  // A bare name, such as pytest's module at the root: it can only be the file's own name.
  const stem = marker.file
    .split("/")
    .at(-1)
    ?.replace(/\.[^.]+$/, "");
  return cls === stem ? true : undefined;
}

function matches(marker: Marker, r: TestResult, results: TestResult[]): boolean {
  if (!marker.test || !sameTest(r.name, marker.test)) return false;
  const file = sameFile(marker, r);
  if (file !== undefined) return file;
  // No file to go by: accept the name only when no other test result shares it.
  return results.filter((x) => sameTest(x.name, marker.test as string)).length === 1;
}

export type EntryStatus =
  | "passing"
  | "failing"
  | "no-result"
  | "unverified"
  | "manual"
  | "untestable";

export interface TracedEntry {
  id: string;
  area: string;
  component: string;
  path: string;
  /** 1-based line of the entry's heading in its area file. */
  line: number;
  /** Where the entry came from: `epic <id> E1`, `spec <feature>`, …. */
  origin: string | undefined;
  verified: string | undefined;
  mark: string | undefined;
  tests: {
    file: string;
    line: number;
    test: string | undefined;
    result: TestResult["result"] | null;
  }[];
  status: EntryStatus;
}

export interface Trace {
  entries: TracedEntry[];
  /** Reports that could not be read. */
  warnings: string[];
  /** Markers naming a catalog ID that no area has. */
  orphans: Marker[];
  /** Markers naming an epic-local ID, resolved through epics (with specs of epics). */
  epicRefs: Marker[];
}

/**
 * For each epic, the examples each requirement or contract line rests on:
 * `E1` → `[X1, X2]`. Tests written before the catalog entries
 * exist carry the epic's IDs; an entry that came from the epic takes them.
 */
export type EpicExamples = Map<string, Map<string, string[]>>;

/** The epic references a catalog entry answers to, through its `origin: epic <id> <ref>`. */
function epicRefsOf(origin: string | undefined, epics: EpicExamples): string[] {
  const m = /^epic\s+(\S+)\s+(\S+)$/.exec(origin?.trim() ?? "");
  if (!m) return [];
  const [, epic = "", ref = ""] = m;
  return [ref, ...(epics.get(epic)?.get(ref) ?? [])].map((r) => `${epic}#${r}`);
}

export function buildTrace(
  areas: Area[],
  markers: Marker[],
  results: TestResult[],
  warnings: string[] = [],
  epics: EpicExamples = new Map(),
): Trace {
  const ids = new Set(areas.flatMap((a) => a.entries.map((e) => e.id)));
  const entries: TracedEntry[] = areas.flatMap((a) =>
    a.entries.map((e) => {
      const refs = new Set([e.id, ...epicRefsOf(e.origin, epics)]);
      const tests = markers
        .filter((m) => refs.has(m.ref))
        .map((m) => {
          const found = results.filter((r) => matches(m, r, results));
          const result: TestResult["result"] | null = found.some((r) => r.result === "failed")
            ? "failed"
            : found.some((r) => r.result === "passed")
              ? "passed"
              : found.length > 0
                ? "skipped"
                : null;
          return { file: m.file, line: m.line, test: m.test, result };
        });
      let status: EntryStatus;
      if (tests.length === 0) {
        status = e.verified?.startsWith("manual")
          ? "manual"
          : e.verified?.startsWith("untestable")
            ? "untestable"
            : "unverified";
      } else if (tests.some((t) => t.result === "failed")) status = "failing";
      else if (tests.some((t) => t.result === "passed")) status = "passing";
      else status = "no-result";
      return {
        id: e.id,
        area: a.area,
        component: a.component,
        path: a.path,
        line: e.line,
        origin: e.origin,
        verified: e.verified,
        mark: e.mark,
        tests,
        status,
      };
    }),
  );
  return {
    entries,
    warnings,
    orphans: markers.filter((m) => !m.ref.includes("#") && !ids.has(m.ref)),
    epicRefs: markers.filter((m) => m.ref.includes("#")),
  };
}
