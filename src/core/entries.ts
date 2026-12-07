/**
 * ID-led entries (AGENTS.md: the CLI parses only front matter, ID-led entries, and marker
 * comments): a heading whose first token is an ID, then `- key: value` bullets until the next
 * heading. Prose, comments, and headings that do not start with an ID are never read.
 */

export interface Entry {
  id: string;
  /** The rest of the heading after the ID. */
  title: string;
  /** Bullets by key, lower-cased with spaces made dashes (`stop when` is `stop-when`). */
  fields: Record<string, string>;
}

const BULLET = /^-\s+([A-Za-z][A-Za-z -]*?):\s*(.*)$/;

export function parseEntries(body: string, idPattern: RegExp): Entry[] {
  const out: Entry[] = [];
  let current: Entry | undefined;
  let lastKey: string | undefined;
  let inComment = false;
  let fence: string | undefined;
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const t = line.trim();
    if (inComment || t.startsWith("<!--")) {
      inComment = !t.includes("-->");
      continue;
    }
    const f = /^(`{3,}|~{3,})/.exec(t);
    if (f) {
      fence = fence === undefined ? f[1] : t.startsWith(fence) ? undefined : fence;
      continue;
    }
    if (fence !== undefined) continue;
    const heading = /^#{1,6}\s+(\S+)\s*(.*)$/.exec(line);
    if (heading) {
      lastKey = undefined;
      const id = heading[1] ?? "";
      current = idPattern.test(id) ? { id, title: heading[2] ?? "", fields: {} } : undefined;
      if (current) out.push(current);
      continue;
    }
    if (!current) continue;
    const bullet = BULLET.exec(line);
    if (bullet) {
      lastKey = (bullet[1] ?? "").trim().toLowerCase().replace(/\s+/g, "-");
      // The first occurrence of a key stands.
      if (current.fields[lastKey] === undefined) current.fields[lastKey] = (bullet[2] ?? "").trim();
      else lastKey = undefined;
    } else if (lastKey !== undefined && /^\s+\S/.test(line)) {
      // An indented line continues the bullet before it.
      current.fields[lastKey] = `${current.fields[lastKey]} ${t}`.trim();
    }
  }
  return out;
}
