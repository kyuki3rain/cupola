/** The text of a section of a markdown document, by its heading (outside code fences), or undefined. */
export function sectionOf(markdown: string, heading: string): string | undefined {
  const lines = markdown.split("\n");
  let level = 0;
  let fenced = false;
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const h = fenced ? undefined : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (level === 0) {
      if (h?.[1] && h[2]?.toLowerCase() === heading.toLowerCase()) level = h[1].length;
      continue;
    }
    if (h?.[1] && h[1].length <= level) break;
    out.push(line);
  }
  const text = out.join("\n").trim();
  return level > 0 && text !== "" ? text : undefined;
}
