import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitWarnings } from "../src/commands/doctor.js";

describe("doctor checks git", () => {
  const dir = mkdtempSync(join(tmpdir(), "cupola-doctor-git-"));
  execFileSync("git", ["init", "-q", dir]);

  it("is silent for the installed git", async () => {
    expect(await gitWarnings(dir)).toEqual([]);
  });

  it("warns about a git that is too old", async () => {
    const bin = mkdtempSync(join(tmpdir(), "cupola-bin-"));
    writeFileSync(join(bin, "git"), '#!/bin/sh\necho "git version 2.20.1"\n');
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      const out = await gitWarnings(dir);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/git version 2\.20\.1.*2\.31 or newer/);
    } finally {
      process.env.PATH = saved;
    }
  });
});
