/**
 * The behavior of the product as .ael/ has it, apart from how it is verified: a test may be linked to
 * it after it was settled, but what it says may not change.
 */

/** What a requirement file says, line by line, without its links (`impl.Bind`), comments and imports. */
export function promisesIn(source: string): string[] {
  const out: string[] = [];
  let inLinks = false;
  for (const line of source.split("\n")) {
    if (inLinks) {
      if (line.startsWith("}")) inLinks = false;
    } else if (line.startsWith("impl.Bind(")) {
      inLinks = !line.trimEnd().endsWith("}");
    } else if (line.trim() !== "" && !/^(#|import )/.test(line)) out.push(line.trimEnd());
  }
  return out;
}

/** What is linked to what, from ael.pins: `<entity> <file>`. */
export function linksIn(pins: string): string[] {
  try {
    const { entities } = JSON.parse(pins) as {
      entities?: Record<string, { verifier_files?: Record<string, unknown> }>;
    };
    return Object.entries(entities ?? {}).flatMap(([entity, { verifier_files }]) =>
      Object.keys(verifier_files ?? {}).map((file) => `${entity} ${file}`),
    );
  } catch {
    return [];
  }
}

/** Those of `before` that are not in `after`, each counted as often as it is there. */
export function missing(before: string[], after: string[]): string[] {
  const left = [...after];
  return before.filter((x) => {
    const at = left.indexOf(x);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}
