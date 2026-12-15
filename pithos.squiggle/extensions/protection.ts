// Code fences, inline code, and URLs are swapped for placeholders before the
// correction model sees the prompt, then restored byte for byte. Slim copy of
// the regex scanners in pithos.translate/src/markdown-protection.ts.

export interface ProtectedCode {
  markdown: string;
  values: readonly string[];
}

interface Range {
  start: number;
  end: number;
}

const MARKER = 'SQUIGGLE_';
const PLACEHOLDER_PATTERN = /⟦SQUIGGLE_(\d{4})⟧/g;

function placeholder(index: number): string {
  return `⟦${MARKER}${index.toString().padStart(4, '0')}⟧`;
}

export function protectCode(source: string): ProtectedCode {
  const ranges = scanFences(source);
  ranges.push(...findInlineCodeRanges(source, ranges));
  ranges.push(...findBareUrlRanges(source, ranges));
  return protectRanges(
    source,
    ranges.sort((left, right) => left.start - right.start),
  );
}

export function restoreCode(corrected: string, protection: ProtectedCode): string {
  const matches = [...corrected.matchAll(PLACEHOLDER_PATTERN)];
  const markerMentions = corrected.split(MARKER).length - 1;
  if (matches.length !== markerMentions || matches.length !== protection.values.length) {
    throw new Error('Protected code placeholder set was altered');
  }
  const seen = new Set<number>();
  for (const match of matches) {
    const index = Number(match[1]);
    if (index >= protection.values.length || seen.has(index))
      throw new Error('Protected code placeholder set was altered');
    seen.add(index);
  }
  return corrected.replace(
    PLACEHOLDER_PATTERN,
    (_match, rawIndex: string) => protection.values[Number(rawIndex)]!,
  );
}

/** True when the protected text still has letters for the model to correct. */
export function hasProse(protectedMarkdown: string): boolean {
  return /\p{L}/u.test(protectedMarkdown.replace(PLACEHOLDER_PATTERN, ''));
}

function protectRanges(source: string, ranges: Range[]): ProtectedCode {
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && last.end > range.start) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const values: string[] = [];
  let cursor = 0;
  let markdown = '';
  for (const range of merged) {
    markdown += source.slice(cursor, range.start);
    values.push(source.slice(range.start, range.end));
    markdown += placeholder(values.length - 1);
    cursor = range.end;
  }
  markdown += source.slice(cursor);
  return { markdown, values };
}

function scanFences(source: string): Range[] {
  const fences: Range[] = [];
  const lineList = [...source.matchAll(/^.*(?:\r?\n|$)/gm)].filter((match) => match[0] !== '');
  for (let index = 0; index < lineList.length; index++) {
    const line = lineList[index]!;
    const opening = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/.exec(line[0]);
    if (!opening) continue;
    const marker = opening[2]!;
    let end = source.length;
    for (let closingIndex = index + 1; closingIndex < lineList.length; closingIndex++) {
      const closing = lineList[closingIndex]!;
      const expression = new RegExp(
        `^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*(?:\\r?\\n|$)`,
      );
      if (!expression.test(closing[0])) continue;
      // Keep the closing line break outside the range so following prose stays on its own line.
      end = closing.index + closing[0].replace(/\r?\n$/, '').length;
      index = closingIndex;
      break;
    }
    fences.push({ start: line.index, end });
  }
  return fences;
}

function findInlineCodeRanges(source: string, excluded: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  for (let index = 0; index < source.length; index++) {
    if (isExcluded(index, excluded)) continue;
    if (source[index] !== '`') continue;
    let runEnd = index + 1;
    while (source[runEnd] === '`') runEnd++;
    const markerLength = runEnd - index;
    let closing = source.indexOf('`', runEnd);
    while (closing >= 0) {
      let closingRunEnd = closing + 1;
      while (source[closingRunEnd] === '`') closingRunEnd++;
      if (!isExcluded(closing, excluded) && closingRunEnd - closing === markerLength) break;
      closing = source.indexOf('`', closingRunEnd);
    }
    if (closing < 0) {
      index = runEnd - 1;
      continue;
    }
    const end = closing + markerLength;
    ranges.push({ start: index, end });
    index = end - 1;
  }
  return ranges;
}

function findBareUrlRanges(source: string, excluded: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  for (const match of source.matchAll(/\b(?:https?:\/\/|mailto:)[^\s<>]+/gi)) {
    if (isExcluded(match.index, excluded)) continue;
    const end = trimBareUrlEnd(source, match.index, match.index + match[0].length);
    if (end > match.index) ranges.push({ start: match.index, end });
  }
  return ranges;
}

function trimBareUrlEnd(source: string, start: number, initialEnd: number): number {
  let end = initialEnd;
  while (end > start && /[.,!?;:]/.test(source[end - 1]!)) end--;
  for (const [opening, closing] of [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ] as const) {
    while (
      source[end - 1] === closing &&
      countCharacter(source, start, end, closing) > countCharacter(source, start, end, opening)
    )
      end--;
  }
  return end;
}

function countCharacter(source: string, start: number, end: number, character: string): number {
  let count = 0;
  for (let index = start; index < end; index++) {
    if (source[index] === character) count++;
  }
  return count;
}

function isExcluded(index: number, ranges: readonly Range[]): boolean {
  return ranges.some((range) => index >= range.start && index < range.end);
}
