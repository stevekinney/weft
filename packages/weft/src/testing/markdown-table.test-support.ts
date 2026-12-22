/**
 * Reads the first Markdown table under a heading of the operating contract. Shared by the contract
 * tests that compare a documented table with the registry or fixtures it describes.
 */

/** The trimmed cells of each body row of the first table under the heading. */
export function tableUnderHeading(source: string, heading: string): string[][] {
  const lines = source.split('\n');
  const start = lines.findIndex(
    (line) => /^#{2,}\s/u.test(line) && line.replace(/^#+\s+/u, '').trim() === heading,
  );
  if (start === -1) throw new Error(`The operating contract has no "${heading}" heading.`);
  const rows: string[][] = [];
  let seenHeader = false;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/u.test(line)) break;
    if (!line.startsWith('|')) {
      if (seenHeader) break;
      continue;
    }
    const cells = line
      .slice(1, line.lastIndexOf('|'))
      .split('|')
      .map((cell) => cell.trim());
    if (!seenHeader) {
      seenHeader = true;
      continue;
    }
    if (cells.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    rows.push(cells);
  }
  if (rows.length === 0) throw new Error(`The "${heading}" section has no table rows.`);
  return rows;
}

/** The text of the section under a heading, up to the next heading of the same or a higher level. */
export function sectionText(source: string, heading: string): string {
  const lines = source.split('\n');
  const start = lines.findIndex(
    (line) => /^#{2}\s/u.test(line) && line.replace(/^#+\s+/u, '').trim() === heading,
  );
  if (start === -1) throw new Error(`The operating contract has no "${heading}" heading.`);
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/u.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}
