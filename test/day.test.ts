import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { dayIn } from "../src/day.js";
import { parseFrontMatter } from "../src/frontmatter.js";

const config = {
  version: 1,
  language: "ja",
  timezone: "Asia/Tokyo",
  hub: "acme/app",
  components: [{ name: "app", role: "The application" }],
  host: { kind: "github" },
  tracker: { kind: "files" },
};

describe("dates", () => {
  it("are the day in the configured zone, not in UTC", () => {
    const evening = new Date("2026-11-28T16:30:00Z");
    expect(dayIn(evening, "Asia/Tokyo")).toBe("2026-11-29");
    expect(dayIn(evening, "UTC")).toBe("2026-11-28");
  });

  it("refuses a zone that is not one", () => {
    expect(() => parseConfig(JSON.stringify({ ...config, timezone: "Tokyo" }))).toThrow(
      /is invalid/,
    );
    expect(parseConfig(JSON.stringify(config)).timezone).toBe("Asia/Tokyo");
  });
});

describe("front matter", () => {
  it("names the file when its YAML does not parse", () => {
    expect(() =>
      parseFrontMatter("---\nsummary: a: b\n---\n", ".cupola/behavior/app/lists.md"),
    ).toThrow(/^\.cupola\/behavior\/app\/lists\.md: front matter: .*quote a value/);
  });
});
