import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { EXIT_TIMEOUT } from "../../src/core/cli.js";
import { forgetRemotes } from "../../src/git.js";
import { main } from "../../src/main.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function hub(): string {
  const base = mkdtempSync(join(tmpdir(), "cupola-core-"));
  const remote = join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const dir = join(base, "hub");
  execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "user.name", "t");
  return dir;
}

async function cupola(cwd: string, argv: string[], stdin?: unknown, env: NodeJS.ProcessEnv = {}) {
  forgetRemotes();
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...argv], {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd,
    env,
    ...(stdin === undefined ? {} : { stdin: async () => JSON.stringify(stdin) }),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const question = (id: string, extra = {}) => ({
  kind: "message.opened",
  about: { kind: "project" },
  id,
  messageKind: "question",
  text: "which?",
  blocking: true,
  options: [{ key: "a" }, { key: "b" }],
  ...extra,
});

beforeEach(() => forgetRemotes());

describe("the flow commands", () => {
  it("appends an event with the envelope filled in, and an ID where it is left out", async () => {
    const dir = hub();
    const r = await cupola(dir, ["append", "--json", "--session", "sess-1"], question("q1"));
    expect(r.code).toBe(0);
    const { event } = JSON.parse(r.out);
    expect(event).toMatchObject({
      kind: "message.opened",
      id: "q1",
      method: 1,
      by: { kind: "ai", session: "sess-1" },
      via: { kind: "session", session: "sess-1" },
    });
    expect(event.at).toMatch(/^\d{4}-/);
    const noId = { ...question("x"), id: undefined };
    const r2 = await cupola(dir, ["append", "--json"], noId);
    expect(JSON.parse(r2.out).event.id).toMatch(/^[0-9a-f]{8}$/);
  });

  it("appends as a person with --by, and says why an event is not valid", async () => {
    const dir = hub();
    await cupola(dir, ["append"], question("q1"));
    const ok = await cupola(dir, ["append", "--by", "alice"], {
      kind: "choice.made",
      about: { kind: "project" },
      message: "q1",
      option: "a",
    });
    expect(ok.code).toBe(0);
    const bad = await cupola(dir, ["append"], {
      kind: "choice.made",
      about: { kind: "project" },
      option: "a",
    });
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/not a valid event/);
    const notJson = await cupola(dir, ["append"], "");
    expect(notJson.code).toBe(1);
  });

  it("shows open questions, whose turn it is, and what is next", async () => {
    const dir = hub();
    await cupola(dir, ["append"], question("q1", { addressee: "bob" }));
    await cupola(dir, ["append"], question("q2"));
    const r = await cupola(dir, ["status"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/turn: a person's$/m);
    expect(r.out).toMatch(/next: bob answers q1/);
    expect(r.out).toMatch(/blocking q2/);
    const j = JSON.parse((await cupola(dir, ["status", "--json"])).out);
    expect(j.open.map((m: { id: string }) => m.id)).toEqual(["q1", "q2"]);
    expect(j.turn.persons).toHaveLength(2);
    expect(j.turn.ai).toBe(false);
  });

  it("prints a message's whole text once: in next, and only its first sentence under open messages", async () => {
    const dir = hub();
    await cupola(
      dir,
      ["append"],
      question("q1", {
        text: "Pick one. Then a second sentence with more words.",
        addressee: "bob",
      }),
    );
    await cupola(dir, ["append"], question("q2", { text: "Another question here." }));
    const r = await cupola(dir, ["status"]);
    expect(r.out.match(/second sentence/g)).toHaveLength(1);
    expect(r.out).toMatch(
      /next: bob answers q1: Pick one\. Then a second sentence with more words\./,
    );
    expect(r.out).toMatch(/blocking q1 \(question, project, to bob\): Pick one\.$/m);
    expect(r.out).toMatch(/blocking q2 \(question, project\): Another question here\./);
    const j = JSON.parse((await cupola(dir, ["status", "--json"])).out);
    expect(j.open[0].text).toContain("second sentence");
  });

  it("counts only trusted choices", async () => {
    const dir = hub();
    await cupola(dir, ["append"], question("q1"));
    await cupola(dir, ["append", "--by", "mallory"], {
      kind: "choice.made",
      about: { kind: "project" },
      message: "q1",
      option: "a",
    });
    const trusting = await cupola(dir, ["status", "--json"], undefined, {
      CUPOLA_TRUSTED: "alice",
    });
    expect(JSON.parse(trusting.out).open).toHaveLength(1);
    expect(JSON.parse(trusting.out).rejected).toHaveLength(1);
    expect(JSON.parse((await cupola(dir, ["status", "--json"])).out).open).toHaveLength(0);
  });

  it("waits until a condition holds, and times out otherwise", async () => {
    const dir = hub();
    await cupola(dir, ["append"], question("q1"));
    const timedOut = await cupola(dir, [
      "wait",
      "--until",
      "closed:q1",
      "--timeout",
      "0.2",
      "--interval",
      "0.05",
    ]);
    expect(timedOut.code).toBe(EXIT_TIMEOUT);
    // Answered from another clone of the hub while the wait runs.
    const other = join(dir, "..", "other");
    execFileSync("git", ["clone", "-q", join(dir, "..", "origin.git"), other], { stdio: "ignore" });
    git(other, "config", "user.email", "t@example.test");
    git(other, "config", "user.name", "t");
    const waiting = cupola(dir, [
      "wait",
      "--until",
      "closed:q1",
      "--timeout",
      "20",
      "--interval",
      "0.1",
    ]);
    await new Promise((r) => setTimeout(r, 300));
    await cupola(other, ["append", "--by", "alice"], {
      kind: "choice.made",
      about: { kind: "project" },
      message: "q1",
      option: "b",
    });
    const done = await waiting;
    expect(done.code).toBe(0);
    expect(done.out).toMatch(/holds: closed:q1/);
  });

  it("refuses an unknown condition and an unknown subcommand", async () => {
    const dir = hub();
    expect((await cupola(dir, ["wait", "--until", "whenever"])).code).toBe(1);
    expect((await cupola(dir, ["wait"])).code).toBe(1);
    expect((await cupola(dir, ["frobnicate"])).code).toBe(1);
  });
});

describe("cupola talk", () => {
  const json = async (dir: string, argv: string[], stdin?: unknown) => {
    const r = await cupola(dir, [...argv, "--json"], stdin);
    return {
      code: r.code,
      err: r.err,
      out: r.out,
      json: r.out.startsWith("{") ? JSON.parse(r.out) : undefined,
    };
  };

  it("records words once per host ID, and they wait for the AI to read them", async () => {
    const dir = hub();
    const a = await json(dir, [
      "say",
      "project",
      "--by",
      "alice",
      "--text",
      "can we try CSV first?",
      "--source",
      "host:42",
    ]);
    expect(a.code, a.err).toBe(0);
    const again = await json(dir, [
      "say",
      "project",
      "--by",
      "alice",
      "--text",
      "can we try CSV first?",
      "--source",
      "host:42",
    ]);
    expect(again.json).toEqual({ id: a.json.id, duplicate: true });
    const bad = await json(dir, ["say", "work:nope", "--by", "alice", "--text", "hi"]);
    expect(bad.code).toBe(1);
    const text = await cupola(dir, ["status"]);
    expect(text.out).toMatch(/next: cupola-talk \(1 words to read\)/);
    expect(text.out).toMatch(
      new RegExp(`${a.json.id} \\(project, alice\\): can we try CSV first\\?`),
    );
    // A reply is recorded at once and needs no confirmation.
    const reply = await json(dir, ["interpret", a.json.id], {
      reading: "reply",
      text: "yes, it is the plan",
    });
    expect(reply.code, reply.err).toBe(0);
    const st = await json(dir, ["status"]);
    expect(st.json.uninterpreted).toEqual([]);
    expect(st.json.open).toEqual([]);
    expect(st.json.replies.map((r: { text: string }) => r.text)).toEqual(["yes, it is the plan"]);
    // Words read once cannot be read again.
    expect(
      (await json(dir, ["interpret", a.json.id], { reading: "reply", text: "again" })).code,
    ).toBe(1);
  });

  it("shows an answer back before it counts, and a departure from the recommendation takes a reason", async () => {
    const dir = hub();
    const asked = await json(dir, ["ask", "project"], {
      text: "Which date format?",
      options: [{ key: "iso" }, { key: "local" }],
      recommendation: "iso",
    });
    expect(asked.json).toMatchObject({ blocking: false, to: null });
    const st = await json(dir, ["status"]);
    expect(st.json.turn.nonBlocking.map((m: { id: string }) => m.id)).toEqual([asked.json.message]);
    expect(st.json.turn.persons).toEqual([]);

    const said = await json(dir, [
      "say",
      "project",
      "--by",
      "alice",
      "--text",
      "local dates please",
    ]);
    const read = (why?: string) =>
      json(dir, ["interpret", said.json.id], {
        reading: "answer",
        text: "Recorded as local on the date question.",
        message: asked.json.message,
        option: "local",
        ...(why ? { why } : {}),
      });
    const bare = await read();
    expect(bare.code).toBe(1);
    expect(bare.err + bare.out).toMatch(/departing from the recommendation/);
    const shown = await read("our users are not in one time zone");
    expect(shown.code, shown.err).toBe(0);
    // Shown back: still unanswered, and alice's turn is to confirm.
    let after = await json(dir, ["status", "--by", "alice"]);
    expect(after.json.answers).toEqual({});
    expect(after.json.turn.persons.map((m: { id: string }) => m.id)).toEqual([shown.json.message]);
    expect(after.json.turn.nonBlocking.map((m: { id: string }) => m.id)).toEqual([
      asked.json.message,
    ]);
    const confirmed = await json(dir, ["choose", shown.json.message, "confirm", "--by", "alice"]);
    expect(confirmed.code, confirmed.err).toBe(0);
    after = await json(dir, ["status"]);
    expect(after.json.open).toEqual([]);
    expect(after.json.answers[asked.json.message]).toMatchObject({
      option: "local",
      why: "our users are not in one time zone",
      by: { kind: "person", id: "alice" },
    });
  });

  it("asks only what it can ask: a hold question needs a held work", async () => {
    const dir = hub();
    expect((await json(dir, ["ask", "project", "--kind", "hold-question"], {})).code).toBe(1);
    expect((await json(dir, ["ask", "project", "--kind", "gate"], { text: "x" })).code).toBe(1);
    expect((await json(dir, ["ask", "project"], { text: "no options" })).code).toBe(1);
  });
});
