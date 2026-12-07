import { describe, expect, it } from "vitest";
import { epicTemplate, runbookTemplate } from "../../src/core/epic.js";
import {
  assertSupported,
  dependencyOrder,
  hasEpicBranch,
  parseEpicDoc,
  releaseOperations,
} from "../../src/core/epic-doc.js";
import { parseFrontMatter } from "../../src/frontmatter.js";

const doc = (specs: string, extra = "") => `---
kind: epic
method: 1
id: csv-export
title: "Export"
${extra}specs:
${specs}
---

# Export
`;
const light = `  - id: api
    component: api
    mode: light
    delivery: deploy`;

describe("the epic document", () => {
  it("is read from its front matter only", () => {
    const d = parseEpicDoc(doc(light));
    expect(d.specs).toEqual([
      {
        id: "api",
        component: "api",
        mode: "light",
        delivery: "deploy",
        depends_on: [],
        changes_catalog: false,
      },
    ]);
    expect(() => assertSupported(d)).not.toThrow();
  });

  it("refuses what is not a valid document, and says what", () => {
    expect(() => parseEpicDoc("# no front matter")).toThrow(/kind/);
    expect(() => parseEpicDoc(doc(light, "unknown: 1\n"))).toThrow(/unknown/);
    expect(() => parseEpicDoc(doc(light.replace("light", "fast")))).toThrow(/mode/);
    expect(() => parseEpicDoc(doc(`${light}\n${light}`))).toThrow(/repeat/);
    expect(() => parseEpicDoc(doc(light.replace("api\n", "Api\n")))).toThrow();
  });

  const web = light.replace("id: api", "id: web").replace("component: api", "component: web");
  const runbook = (id: string, extra = "") => `  - id: ${id}
    component: api
    mode: light
    delivery: operation${extra}`;

  it("holds several specs, with their dependencies and the operations to run after the release", () => {
    const d = parseEpicDoc(
      doc(
        `${light}\n${runbook(
          "migrate",
          `
    depends_on: [api]
    operations:
      - runbook: .cupola/runbooks/migrate.md
        params: { tenant: all }`,
        )}\n${web}\n    depends_on: [migrate]`,
      ),
    );
    expect(() => assertSupported(d)).not.toThrow();
    expect(hasEpicBranch(d)).toBe(true);
    expect(dependencyOrder(d.specs).map((s) => s.id)).toEqual(["api", "migrate", "web"]);
    expect(releaseOperations(d)).toEqual([
      {
        work: "csv-export-migrate-1",
        spec: expect.objectContaining({ id: "migrate" }),
        operation: { runbook: ".cupola/runbooks/migrate.md", params: { tenant: "all" } },
      },
    ]);
    expect(hasEpicBranch(parseEpicDoc(doc(light)))).toBe(false);
  });

  it("refuses dependencies that cannot be run, and operations on a spec that deploys", () => {
    const dep = (on: string) => `${light}\n    depends_on: [${on}]`;
    expect(() => parseEpicDoc(doc(dep("api")))).toThrow(/itself/);
    expect(() => parseEpicDoc(doc(dep("nope")))).toThrow(/not a spec/);
    const circle = `${light}\n    depends_on: [web]\n${web}\n    depends_on: [api]`;
    expect(() => parseEpicDoc(doc(circle))).toThrow(/circle/);
    expect(() => parseEpicDoc(doc(`${light}\n    operations:\n      - runbook: r.md`))).toThrow(
      /delivered by deploy/,
    );
  });

  it("refuses a document of another method", () => {
    expect(() =>
      assertSupported(parseEpicDoc(doc(light).replace("method: 1", "method: 99"))),
    ).toThrow(/method 99/);
  });

  it("has a template that is a valid document once its placeholders are filled", () => {
    const filled = epicTemplate()
      .replace("{{epic-id}}", "csv-export")
      .replace("{{one line: who can do what once this is done}}", "A user can export")
      .replace("{{spec-id}}", "api")
      .replace("{{component}}", "api");
    expect(parseEpicDoc(filled).id).toBe("csv-export");
  });

  it("has a runbook template whose front matter is a mapping, with its steps as entries", () => {
    const text = runbookTemplate();
    expect(parseFrontMatter(text.replace(/\{\{[^}]*\}\}/g, "x")).data.kind).toBe("runbook");
    expect(text).toMatch(/### R1 /);
  });
});
