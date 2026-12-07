import { describe, expect, it } from "vitest";
import { epicTemplate } from "../../src/core/epic.js";
import { assertSupported, parseEpicDoc } from "../../src/core/epic-doc.js";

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
    expect(d.specs).toEqual([{ id: "api", component: "api", mode: "light", delivery: "deploy" }]);
    expect(() => assertSupported(d)).not.toThrow();
  });

  it("refuses what is not a valid document, and says what", () => {
    expect(() => parseEpicDoc("# no front matter")).toThrow(/kind/);
    expect(() => parseEpicDoc(doc(light, "unknown: 1\n"))).toThrow(/unknown/);
    expect(() => parseEpicDoc(doc(light.replace("light", "fast")))).toThrow(/mode/);
    expect(() => parseEpicDoc(doc(`${light}\n${light}`))).toThrow(/repeat/);
    expect(() => parseEpicDoc(doc(light.replace("api\n", "Api\n")))).toThrow();
  });

  it("holds what later versions will run, and says what this one does not", () => {
    expect(() => assertSupported(parseEpicDoc(doc(light.replace("light", "full"))))).toThrow(
      /only light/,
    );
    expect(() => assertSupported(parseEpicDoc(doc(light.replace("deploy", "operation"))))).toThrow(
      /only deploy/,
    );
    const two = `${light}\n${light.replace("id: api", "id: web").replace("component: api", "component: web")}`;
    expect(() => assertSupported(parseEpicDoc(doc(two)))).toThrow(/exactly one spec/);
  });

  it("has a template that is a valid document once its placeholders are filled", () => {
    const filled = epicTemplate()
      .replace("{{epic-id}}", "csv-export")
      .replace("{{one line: who can do what once this is done}}", "A user can export")
      .replace("{{spec-id}}", "api")
      .replace("{{component}}", "api");
    expect(parseEpicDoc(filled).id).toBe("csv-export");
  });
});
