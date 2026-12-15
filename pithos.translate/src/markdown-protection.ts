import { Marked } from '@earendil-works/pi-tui';

export interface ProtectedMarkdown {
  markdown: string;
  values: readonly string[];
}

interface Range {
  start: number;
  end: number;
}

export type MarkdownSection = string | { document: string; start: number; end: number };

const PLACEHOLDER_PATTERN = /⟦PITHOS_TRANSLATE_(\d{4})⟧/g;

function placeholder(index: number): string {
  return `⟦PITHOS_TRANSLATE_${index.toString().padStart(4, '0')}⟧`;
}

export function protectMarkdown(source: string): ProtectedMarkdown {
  return protectRanges(source, findProtectedRanges(source), 0);
}

function findProtectedRanges(source: string, parsedRanges?: Range[]): Range[] {
  const ranges = parsedRanges ?? findFencedRanges(source);
  if (!parsedRanges) ranges.push(...findInlineCodeRanges(source, ranges));
  ranges.push(...findLinkDestinationRanges(source, ranges));
  ranges.push(...findReferenceLabelRanges(source, ranges));
  ranges.push(...findShortcutReferenceRanges(source, ranges));
  ranges.push(...findReferenceDestinationRanges(source, ranges));
  ranges.push(...findAutolinkRanges(source, ranges));
  ranges.push(...findBareUrlRanges(source, ranges));
  return ranges.sort((left, right) => left.start - right.start);
}

function protectRanges(source: string, ranges: Range[], firstIndex: number): ProtectedMarkdown {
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
    markdown += placeholder(firstIndex + values.length - 1);
    cursor = range.end;
  }
  markdown += source.slice(cursor);
  return { markdown, values };
}

export function restoreMarkdown(
  translated: string,
  protection: ProtectedMarkdown,
  firstIndex = 0,
): string {
  const matches = [...translated.matchAll(PLACEHOLDER_PATTERN)];
  const markerMentions = translated.split('PITHOS_TRANSLATE_').length - 1;
  if (matches.length !== markerMentions || matches.length !== protection.values.length) {
    throw new Error('Protected Markdown placeholder set was altered');
  }

  const counts = new Map<number, number>();
  for (const match of matches) {
    const index = Number(match[1]);
    counts.set(index, (counts.get(index) ?? 0) + 1);
  }
  for (let index = 0; index < protection.values.length; index++) {
    if (counts.get(firstIndex + index) !== 1)
      throw new Error('Protected Markdown placeholder set was altered');
  }

  return translated.replace(
    PLACEHOLDER_PATTERN,
    (_match, rawIndex: string) => protection.values[Number(rawIndex) - firstIndex]!,
  );
}

function parsedLinkDestination(
  raw: string,
  label: string,
  href: string,
  image: boolean,
): Range | undefined {
  const prefix = `${image ? '!' : ''}[${label}](`;
  if (!href || !raw.startsWith(prefix)) return undefined;
  const spaces = /^\s*/u.exec(raw.slice(prefix.length))![0].length;
  const start = prefix.length + spaces;
  if (raw[start] === '<') {
    const end = start + 1 + href.length;
    if (raw.startsWith(href, start + 1) && raw[end] === '>') return { start, end: end + 1 };
  } else {
    const end = start + href.length;
    if (raw.startsWith(href, start) && /[\s)]/u.test(raw[end] ?? '')) return { start, end };
  }
}

function findDocumentRanges(document: string): Range[] {
  const marked = new Marked();
  const ranges: Range[] = [];
  let cursor = 0;
  for (const token of marked.lexer(document)) {
    const start = document.indexOf(token.raw, cursor);
    if (start < 0 || document.slice(cursor, start).trim())
      throw new Error('Could not locate Markdown blocks');
    const end = start + token.raw.length;
    cursor = end;
    // Nested tokens can lose list/quote prefixes or unescape table pipes. Mask
    // the containing block when their raw text can't establish exact offsets.
    const spans: Range[] = [];
    let protectBlock = false;
    marked.walkTokens([token], (nested) => {
      if (protectBlock) return;
      const raw = nested.raw;
      const type = nested.type;
      let span: Range | undefined;
      if (
        type === 'code' ||
        type === 'def' ||
        (type === 'html' && (nested === token || /<\/?(?:pre|code|script|style)\b/i.test(raw)))
      ) {
        protectBlock = true;
        return;
      }
      if (type === 'link' || type === 'image') {
        // Reference destinations are in their definition token, not in this label.
        if (/^!?\[/.test(raw) && !raw.includes('](')) return;
        span = parsedLinkDestination(raw, nested.text, nested.href, type === 'image');
      } else if (type !== 'codespan' && type !== 'html') return;

      const inside = token.raw.indexOf(raw);
      if (
        inside < 0 ||
        inside !== token.raw.lastIndexOf(raw) ||
        token.type === 'table' ||
        (raw.includes('\n') && ['list', 'blockquote'].includes(token.type))
      ) {
        protectBlock = true;
      } else {
        const offset = start + inside;
        spans.push({ start: offset + (span?.start ?? 0), end: offset + (span?.end ?? raw.length) });
      }
    });
    ranges.push(...(protectBlock ? [{ start, end }] : spans));
  }
  if (document.slice(cursor).trim()) throw new Error('Could not locate Markdown blocks');
  return ranges;
}

function findSectionRanges(document: string): Range[] {
  if (!document.includes('\r')) return findProtectedRanges(document, findDocumentRanges(document));

  // Scan in Marked's LF coordinates, then map boundaries back so excerpts and placeholders use the original text.
  const normalized = document.replace(/\r\n?/g, '\n');
  const originalOffsets = [0];
  for (let offset = 0; offset < document.length;) {
    const crlf = document[offset] === '\r' && document[offset + 1] === '\n';
    offset += crlf ? 2 : 1;
    originalOffsets.push(offset);
  }
  return findProtectedRanges(normalized, findDocumentRanges(normalized)).map(({ start, end }) => ({
    start: originalOffsets[start]!,
    // The fallback link scanner can step past EOF on a trailing backslash; match slice's clamping.
    end: originalOffsets[Math.min(end, normalized.length)]!,
  }));
}

function protectSection(section: MarkdownSection, firstIndex: number): ProtectedMarkdown {
  if (typeof section === 'string')
    return protectRanges(section, findSectionRanges(section), firstIndex);
  const { document, start, end } = section;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= end ||
    end > document.length
  ) {
    throw new Error('Invalid Markdown excerpt');
  }
  // Locate fences, spans and links before cutting the excerpt. Only the visible intersection is sent or restored.
  const visibleRanges = findSectionRanges(document)
    .filter((range) => range.start < end && range.end > start)
    .map((range) => ({
      start: Math.max(range.start, start) - start,
      end: Math.min(range.end, end) - start,
    }));
  return protectRanges(document.slice(start, end), visibleRanges, firstIndex);
}

export function protectMarkdownSections(sources: readonly MarkdownSection[]): {
  markdown: string;
  restore(translated: string): string[];
} {
  let firstIndex = sources.length + 1;
  const parts = sources.map((source) => {
    const offset = firstIndex;
    const protection = protectSection(source, offset);
    firstIndex += protection.values.length;
    return { protection, offset };
  });
  if (firstIndex > 10_000) throw new Error('Too many protected Markdown regions');
  const end = placeholder(sources.length);
  return {
    markdown: [
      ...parts.map(({ protection }, index) => `${placeholder(index)}\n\n${protection.markdown}`),
      end,
    ].join('\n\n'),
    restore(translated) {
      let remaining = translated.trim();
      const restored = parts.map(({ protection, offset }, index) => {
        const start = placeholder(index);
        const next = remaining.indexOf(placeholder(index + 1), start.length);
        if (!remaining.startsWith(start) || next < 0)
          throw new Error('Translation altered section boundaries');
        const content = remaining.slice(start.length, next).trim();
        if (!content) throw new Error('Translation omitted a section');
        remaining = remaining.slice(next);
        return restoreMarkdown(content, protection, offset);
      });
      if (remaining !== end) throw new Error('Translation added content after the last section');
      return restored;
    },
  };
}

interface Fence extends Range {
  info: string;
}

function findFencedRanges(source: string): Range[] {
  return scanFences(source);
}

function scanFences(source: string): Fence[] {
  const fences: Fence[] = [];
  const lines = source.matchAll(/^.*(?:\r?\n|$)/gm);
  const lineList = [...lines].filter((match) => match[0] !== '');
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
      // Keep the closing line break outside the protected range so following
      // prose remains a separate line in the model input for LF and CRLF.
      end = closing.index + closing[0].replace(/\r?\n$/, '').length;
      index = closingIndex;
      break;
    }
    fences.push({ start: line.index, end, info: opening[3]! });
  }
  return fences;
}

export function containsMermaidFence(source: string): boolean {
  return scanFences(source).some((fence) => {
    // Pi identifies Mermaid from the first whitespace-delimited token in token.lang.
    const firstInfoToken = fence.info.trim().split(/\s+/, 1)[0];
    return firstInfoToken?.toLowerCase() === 'mermaid';
  });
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

function findLinkDestinationRanges(source: string, excluded: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  for (let index = 0; index < source.length - 1; index++) {
    if (source[index] !== ']' || source[index + 1] !== '(' || isExcluded(index, excluded)) continue;
    let start = index + 2;
    while (source[start] === ' ' || source[start] === '\t') start++;
    if (source[start] === '<') {
      let end = start + 1;
      while (end < source.length && source[end] !== '>' && source[end] !== '\n') end++;
      if (source[end] === '>') ranges.push({ start, end: end + 1 });
      continue;
    }
    let depth = 0;
    let end = start;
    for (; end < source.length; end++) {
      const character = source[end]!;
      if (character === '\\') {
        end++;
        continue;
      }
      if (character === '(') {
        depth++;
        continue;
      }
      if (character === ')') {
        if (depth === 0) break;
        depth--;
        continue;
      }
      if ((character === ' ' || character === '\t' || character === '\n') && depth === 0) break;
    }
    if (end > start) ranges.push({ start, end });
  }
  return ranges;
}

function findReferenceLabelRanges(source: string, excluded: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  for (const match of source.matchAll(/!?\[[^\]\r\n]+\]\[([^\]\r\n]*)\]/g)) {
    if (isExcluded(match.index, excluded)) continue;
    const secondLabelOffset = match[0].lastIndexOf('[');
    if (match[1] === '') {
      // A collapsed reference derives its identifier from the visible label, so
      // protect the complete construct rather than allow the model to break it.
      ranges.push({ start: match.index, end: match.index + match[0].length });
    } else {
      const start = match.index + secondLabelOffset;
      ranges.push({ start, end: match.index + match[0].length });
    }
  }
  for (const match of source.matchAll(/^ {0,3}(\[[^\]\r\n]+\]):/gm)) {
    const start = match.index + match[0].indexOf(match[1]!);
    if (!isExcluded(start, excluded)) ranges.push({ start, end: start + match[1]!.length });
  }
  return ranges;
}

function findShortcutReferenceRanges(source: string, excluded: readonly Range[]): Range[] {
  const definitions = new Set<string>();
  for (const match of source.matchAll(/^ {0,3}\[([^\]\r\n]+)\]:/gm)) {
    definitions.add(normalizeReferenceLabel(match[1]!));
  }
  if (definitions.size === 0) return [];

  const ranges: Range[] = [];
  for (const match of source.matchAll(/!?\[([^\]\r\n]+)\]/g)) {
    if (isExcluded(match.index, excluded)) continue;
    const following = source[match.index + match[0].length];
    if (following === '(' || following === '[' || following === ':') continue;
    if (definitions.has(normalizeReferenceLabel(match[1]!))) {
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  return ranges;
}

function normalizeReferenceLabel(label: string): string {
  return label
    .trim()
    .replace(/[ \t]+/g, ' ')
    .toLowerCase();
}

function findReferenceDestinationRanges(source: string, excluded: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  const definitions = source.matchAll(/^ {0,3}\[[^\]\r\n]+\]:[ \t]*/gm);
  for (const definition of definitions) {
    const start = definition.index + definition[0].length;
    if (isExcluded(start, excluded)) continue;
    if (source[start] === '<') {
      const closing = source.indexOf('>', start + 1);
      if (closing >= 0 && !/[\r\n]/.test(source.slice(start, closing))) {
        ranges.push({ start, end: closing + 1 });
      }
      continue;
    }
    const end = findDestinationEnd(source, start);
    if (end > start) ranges.push({ start, end });
  }
  return ranges;
}

function findAutolinkRanges(source: string, excluded: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  for (const match of source.matchAll(/<(?:https?:\/\/|mailto:)[^<>\s]+>/gi)) {
    if (!isExcluded(match.index, excluded))
      ranges.push({ start: match.index, end: match.index + match[0].length });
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

function findDestinationEnd(source: string, start: number): number {
  let depth = 0;
  for (let index = start; index < source.length; index++) {
    const character = source[index]!;
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '(') {
      depth++;
      continue;
    }
    if (character === ')' && depth > 0) {
      depth--;
      continue;
    }
    if (
      (character === ' ' || character === '\t' || character === '\r' || character === '\n') &&
      depth === 0
    ) {
      return index;
    }
  }
  return source.length;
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
