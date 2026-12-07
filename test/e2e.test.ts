import { describe, expect, it } from "vitest";
import { candidatesOf, checkProfile, parseProfile } from "../src/e2e.js";

const PROFILE = `---
kind: e2e
method: 1
components: [api]
---

# E2E profile

- **api** — emulator for most checks, the shared staging for the rest.

<!-- precise layer -->

## Environments

### api.local
The local emulator.
- kind: emulator
- covers: lib、\`ui\` — the service bundles them (both)
- target: \`--local\`

### api.staging
The shared staging environment.
- kind: shared
- pool: staging

### api.staging-2
A second staging environment.
- kind: shared
- pool: staging

### api.mail
The shared mail sink.
- kind: shared

## Forbidden

- api: production — real users
`;

describe("the e2e profile", () => {
  it("is read for each environment's kind and pool, and linted", () => {
    const profile = parseProfile(PROFILE);
    expect(profile.environments.map((e) => [e.id, e.kind, e.pool])).toEqual([
      ["api.local", "emulator", undefined],
      ["api.staging", "shared", "staging"],
      ["api.staging-2", "shared", "staging"],
      ["api.mail", "shared", undefined],
    ]);
    expect(profile.environments[0]?.covers).toEqual(["lib", "ui"]);
    expect(candidatesOf(profile, "api.local")).toEqual([]);
    expect(candidatesOf(profile, "pool:staging")?.map((e) => e.id)).toEqual([
      "api.staging",
      "api.staging-2",
    ]);
    expect(candidatesOf(profile, "api.prod")).toBeUndefined();
    expect(checkProfile(PROFILE, ["api", "lib", "ui"])).toEqual([]);
    const bad = PROFILE.replace("- kind: emulator", "- kind: cloud\n- pool: x")
      .replace("### api.staging-2", "### web.staging")
      .replace("### api.mail", "### Mail sink");
    expect(checkProfile(bad, ["api", "lib"]).map((p) => p.message)).toEqual([
      "Mail: an environment's heading is `### <component>.<environment>`",
      "api.local: kind must be one of emulator, isolated, shared",
      "api.local: only a shared environment has a pool",
      "api.local: covers ui, which is not a configured component",
      "web.staging: web is not a configured component",
    ]);
  });
});
