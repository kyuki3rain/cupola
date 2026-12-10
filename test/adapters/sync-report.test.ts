import { beforeEach, describe, expect, it } from "vitest";
import { githubAdapter } from "../../src/adapters/github.js";
import { forgetRemotes } from "../../src/git.js";
import type { Io } from "../../src/io.js";
import { main } from "../../src/main.js";
import { cupola, type World, world } from "../core/world.js";
import { fakeHost } from "../fake-host.js";
import { fakeForum } from "./rig.js";

/**
 * `cupola sync` and `status` as a person reads them, with the real GitHub adapter on a fake host:
 * what the adapter did is said line by line, once, and each open change says where it is presented.
 */

beforeEach(() => forgetRemotes());

async function text(w: World, argv: string[], io: Partial<Io>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd: w.hub,
    env: {},
    ...io,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("what sync says of the GitHub adapter", () => {
  it("lists what it did and where each change is presented, and then says nothing new", async () => {
    const w = world();
    const host = fakeHost();
    const forum = fakeForum();
    const adapters = async () => [
      githubAdapter({ repo: () => ({ host, forum, base: () => "main" }) }),
    ];
    // The epic is created with no host in sight; the first sync presents its G1.
    const created = await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    expect(created.code, created.err).toBe(0);

    const first = await text(w, ["sync"], { adapters });
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain("opened a pull request on origin");
    expect(first.out).toContain("posted a comment on origin");
    expect(first.out).toContain(
      `presented: ${created.json.change} (work:csv-export, G1): https://example.test/pr/1`,
    );

    const status = await text(w, ["status"], { adapters });
    expect(status.out).toContain("presented at: https://example.test/pr/1");

    // Everything is already shown: no line says it again, but the address is still given.
    const second = await text(w, ["sync"], { adapters });
    expect(second.out).not.toContain("opened a pull request");
    expect(second.out).not.toContain("posted a comment");
    expect(second.out).toContain("presented:");
    expect(host.changes.size).toBe(1);
  });

  it("puts the same lines in the machine output", async () => {
    const w = world();
    const host = fakeHost();
    const forum = fakeForum();
    const adapters = async () => [
      githubAdapter({ repo: () => ({ host, forum, base: () => "main" }) }),
    ];
    await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
    const first = await text(w, ["sync", "--json"], { adapters });
    const did = JSON.parse(first.out).did as string[];
    expect(did).toEqual(expect.arrayContaining(["opened a pull request on origin"]));
    expect(did.filter((d) => d.startsWith("opened a pull request"))).toHaveLength(1);
  });
});
