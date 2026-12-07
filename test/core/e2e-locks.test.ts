import { describe, expect, it } from "vitest";
import { derive } from "../../src/core/derive.js";
import { chooseEnvironments, requestsOf, unknownNeeds } from "../../src/core/e2e-locks.js";
import { parseProfile } from "../../src/e2e.js";
import { ev, person, project, spec } from "./builders.js";

const profile = parseProfile(`---
kind: e2e
method: 1
components: [api, web]
---

<!-- precise layer -->

### api.one
- kind: shared
- pool: stg

### api.two
- kind: shared
- pool: stg

### api.solo
- kind: shared

### api.local
- kind: emulator
`);

const request = (id: string, environment: string, who = "bob", about = project) =>
  ev("lock.requested", about, { id, resource: `e2e:${environment}` }, person(who));
const world = (...events: ReturnType<typeof ev>[]) => derive(events, { trusted: () => true });

describe("which shared environments a phase takes", () => {
  it("takes an environment by its id, and nothing for an emulator", () => {
    expect(chooseEnvironments(profile, world(), ["api.solo", "api.local"])).toEqual(["api.solo"]);
  });

  it("takes a pool's free member, else the one with the shortest queue", () => {
    expect(chooseEnvironments(profile, world(), ["pool:stg"])).toEqual(["api.one"]);
    expect(chooseEnvironments(profile, world(request("r1", "api.one")), ["pool:stg"])).toEqual([
      "api.two",
    ]);
    const busy = world(
      request("r1", "api.one"),
      request("r2", "api.one", "carol"),
      request("r3", "api.two"),
    );
    expect(chooseEnvironments(profile, busy, ["pool:stg"])).toEqual(["api.two"]);
  });

  it("never takes the same environment for two needs, and refuses more needs than members", () => {
    expect(chooseEnvironments(profile, world(), ["pool:stg", "pool:stg"])).toEqual([
      "api.one",
      "api.two",
    ]);
    expect(chooseEnvironments(profile, world(), ["api.one", "pool:stg"])).toEqual([
      "api.one",
      "api.two",
    ]);
    expect(() => chooseEnvironments(profile, world(), ["api.solo", "api.solo"])).toThrow(
      /more than it has/,
    );
  });

  it("names the needs the profile does not know", () => {
    expect(unknownNeeds(profile, ["api.one", "pool:nope", "api.zero"])).toEqual([
      "pool:nope",
      "api.zero",
    ]);
    expect(unknownNeeds(undefined, ["api.one"])).toEqual(["api.one"]);
  });
});

describe("the requests of a phase", () => {
  it("are told apart by what they were made for, and end when released", () => {
    const a = spec("e1", "s1");
    const events = [
      request("r1", "api.one", "s1", a),
      request("r2", "api.two", "s1", spec("e1", "s2")),
      ev("lock.requested", a, { id: "run-1", resource: "run:e1/s1" }),
    ];
    expect(requestsOf(world(...events), a).map((r) => r.id)).toEqual(["r1"]);
    const released = [...events, ev("lock.released", a, { request: "r1", reason: "done" })];
    expect(requestsOf(world(...released), a)).toEqual([]);
  });

  it("form a queue in commit order: the earliest unreleased request holds", () => {
    const d = world(
      request("r1", "api.one", "alice"),
      request("r2", "api.one", "bob"),
      request("r3", "api.two", "bob"),
    );
    expect(d.locks["e2e:api.one"]?.holder.id).toBe("r1");
    expect(d.locks["e2e:api.one"]?.waiting.map((r) => r.id)).toEqual(["r2"]);
    const after = world(
      request("r1", "api.one", "alice"),
      request("r2", "api.one", "bob"),
      ev("lock.released", project, { request: "r1", reason: "alice left" }, person("carol")),
    );
    expect(after.locks["e2e:api.one"]?.holder.id).toBe("r2");
    expect(after.requests.r1?.released).toMatchObject({ reason: "alice left" });
  });
});
