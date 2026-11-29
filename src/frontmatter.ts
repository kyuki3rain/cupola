import { parse } from "yaml";

export interface FrontMatter {
  data: Record<string, unknown>;
  body: string;
}

/** Splits a Markdown document into its YAML front matter and body; `file` names it in errors. */
export function parseFrontMatter(text: string, file?: string): FrontMatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { data: {}, body: text };
  const where = file ? `${file}: front matter` : "front matter";
  let data: unknown;
  try {
    data = parse(match[1] ?? "") ?? {};
  } catch (error) {
    // A value with a colon in it is the usual cause: quoting it fixes it.
    throw new Error(
      `${where}: ${(error as Error).message.split("\n")[0]} (quote a value that holds ": ", and write \\" for a quote inside the quotes)`,
    );
  }
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${where} is not a mapping`);
  }
  return { data: data as Record<string, unknown>, body: text.slice(match[0].length) };
}
