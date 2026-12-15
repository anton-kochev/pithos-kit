import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  containsMermaidFence,
  protectMarkdown,
  protectMarkdownSections,
  restoreMarkdown,
} from '../src/markdown-protection.ts';

describe('Markdown protection', () => {
  it("detects Mermaid from Pi's first info token when the fence has trailing options", () => {
    for (const source of [
      '```mermaid theme=dark\ngraph TD\n```',
      '~~~  MERMAID\tconfig={theme:dark}\ngraph TD\n~~~',
      '```mermaid\u00a0theme=dark\ngraph TD\n```',
    ]) {
      assert.equal(containsMermaidFence(source), true);
    }

    assert.equal(containsMermaidFence('```mermaidish theme=dark\ngraph TD\n```'), false);
    assert.equal(containsMermaidFence('```theme=dark mermaid\ngraph TD\n```'), false);
  });

  it('ignores Mermaid-looking lines nested inside a longer non-Mermaid fence', () => {
    const source = [
      '````markdown',
      'A literal Mermaid example:',
      '```mermaid theme=dark',
      'graph TD',
      '```',
      '````',
      'Prose that still needs translation.',
    ].join('\n');

    assert.equal(containsMermaidFence(source), false);
  });

  it('closes inline code only with an exactly equal backtick run', () => {
    const source = 'Before ``alpha ``` beta`` after';
    const protectedMarkdown = protectMarkdown(source);

    assert.deepEqual(protectedMarkdown.values, ['``alpha ``` beta``']);
    assert.equal(protectedMarkdown.markdown, 'Before ⟦PITHOS_TRANSLATE_0000⟧ after');
    assert.equal(restoreMarkdown(protectedMarkdown.markdown, protectedMarkdown), source);
  });

  it('round-trips fenced code, inline code, and link destinations byte-for-byte', () => {
    const source = [
      'Explain `const answer = 42` and [the docs](https://example.com/a_(b)?q=x#y).',
      '',
      '  ~~~~ts',
      'const path = `/tmp/a b`;',
      '  ~~~~',
      '',
      'Keep [nested](<https://example.com/a b>) destination.',
      '',
      '```sh',
      'npm test',
      '```',
    ].join('\n');
    const protectedMarkdown = protectMarkdown(source);

    assert.doesNotMatch(
      protectedMarkdown.markdown,
      /const answer|https:\/\/example|~~~~ts|npm test/,
    );
    assert.match(protectedMarkdown.markdown, /PITHOS_TRANSLATE_0000/);
    assert.equal(restoreMarkdown(protectedMarkdown.markdown, protectedMarkdown), source);
  });

  it('protects reference destinations, autolinks, and bare URLs', () => {
    const source = [
      'Read [the guide][docs], visit <https://example.com/auto?q=1>, or open https://example.com/a_(b)?q=2.',
      'Email <mailto:team@example.com> or mailto:help@example.com.',
      '',
      '[docs]: https://example.com/reference_(v2) "Guide"',
    ].join('\n');
    const protectedMarkdown = protectMarkdown(source);

    assert.doesNotMatch(protectedMarkdown.markdown, /https?:\/\/|mailto:|\[docs\]/);
    assert.equal(restoreMarkdown(protectedMarkdown.markdown, protectedMarkdown), source);
  });

  it('protects review excerpts inside indented or nested Markdown code blocks before clipping', () => {
    for (const block of [
      '    PRIVATE_COMMAND',
      '> ~~~sh\n> PRIVATE_COMMAND\n> ~~~',
      '- Example:\n\n  ~~~sh\n  PRIVATE_COMMAND\n  ~~~',
    ]) {
      const document = `PRIVATE_NEIGHBOR\n\n${block}\n\nAnother paragraph.`;
      const start = document.indexOf('PRIVATE_COMMAND');
      const end = start + 'PRIVATE_COMMAND'.length;
      const protectedSections = protectMarkdownSections([
        'Review this edit',
        { document, start, end },
      ]);
      assert.doesNotMatch(
        protectedSections.markdown,
        /PRIVATE_COMMAND|PRIVATE_NEIGHBOR|Another paragraph/,
      );
      assert.deepEqual(protectedSections.restore(protectedSections.markdown), [
        'Review this edit',
        'PRIVATE_COMMAND',
      ]);
    }
  });

  it('clips a CRLF fence to the exact excerpt even when both offsets split line endings', () => {
    const document =
      '🧪 BEFORE_NEIGHBOR\r\n\r\n```sh\r\nLEFT_CODE\r\nPRIVATE_COMMAND\r\nRIGHT_CODE\r\n```\r\n\r\nAFTER_NEIGHBOR';
    const start = document.indexOf('\r\nPRIVATE_COMMAND') + 1;
    const end = document.indexOf('\r\nRIGHT_CODE') + 1;
    const protection = protectMarkdownSections([{ document, start, end }]);

    assert.doesNotMatch(protection.markdown, /NEIGHBOR|LEFT_CODE|PRIVATE_COMMAND|RIGHT_CODE|```/);
    assert.deepEqual(protection.restore(protection.markdown), ['\nPRIVATE_COMMAND\r']);
  });

  it('protects multiline destinations and reference labels in sections with mixed line endings', () => {
    const source =
      'Before\r\n\r[Guide](\r../internal/guide.md\r) after.\n\nRead [notes][private-reference].\r\r[private-reference]: ../internal/notes.md';
    const protection = protectMarkdownSections([source]);

    assert.match(protection.markdown, /Before[\s\S]*\[Guide\][\s\S]*after\.[\s\S]*Read \[notes\]/);
    assert.doesNotMatch(protection.markdown, /\.\.\/internal|private-reference/);
    assert.deepEqual(protection.restore(protection.markdown), [source]);
  });

  it('keeps an unfinished link destination protected at the end of a CRLF section', () => {
    const source = 'Read the notes.\r\n\r\n[Guide](../PRIVATE_DESTINATION\\';
    const protection = protectMarkdownSections([source]);

    assert.match(protection.markdown, /Read the notes/);
    assert.doesNotMatch(protection.markdown, /PRIVATE_DESTINATION/);
    assert.deepEqual(protection.restore(protection.markdown), [source]);
  });

  it('does not mistake escaped or cross-paragraph backticks for the boundary of review code', () => {
    for (const prefix of [
      'Literal \\` followed by a command:',
      'Unmatched ` here.\n\nUse this command:',
    ]) {
      const document = `${prefix} \`PRIVATE_COMMAND\` when ready.`;
      const start = document.indexOf('PRIVATE_COMMAND');
      const end = document.length;
      const protection = protectMarkdownSections([{ document, start, end }]);
      assert.doesNotMatch(protection.markdown, /PRIVATE_COMMAND/);
      assert.match(protection.markdown, /when ready/);
      assert.deepEqual(protection.restore(protection.markdown), [document.slice(start, end)]);
    }
  });

  it('protects multiline relative destinations and raw HTML code in review excerpts', () => {
    const document = [
      '[Runbook](\n../internal/runbook.md\n) before launch.',
      '[reference]:\n ../internal/reference.md',
      '<pre>PRIVATE_HTML_CODE</pre>',
      'Use <code>PRIVATE_INLINE_HTML_CODE</code> today.',
    ].join('\n\n');
    const protection = protectMarkdownSections([{ document, start: 0, end: document.length }]);
    assert.doesNotMatch(protection.markdown, /\.\.\/internal|PRIVATE_.*CODE/);
    assert.match(protection.markdown, /Runbook[\s\S]*before launch/);
    assert.deepEqual(protection.restore(protection.markdown), [document]);
  });

  it('does not expose the tail of a code span when protection ranges overlap', () => {
    const document = 'Syntax ](prefix`alpha PRIVATE_CODE_TAIL` followed by text';
    const protection = protectMarkdownSections([{ document, start: 0, end: document.length }]);
    assert.doesNotMatch(protection.markdown, /PRIVATE_CODE_TAIL/);
    assert.match(protection.markdown, /followed by text/);
    assert.deepEqual(protection.restore(protection.markdown), [document]);
  });

  it('protects a table code span even when Marked normalizes its raw cell text', () => {
    const row = '| `PRIVATE \\| VALUE` | first |';
    const document = [
      '| Header | Value |',
      '| --- | --- |',
      row,
      '| `PRIVATE | VALUE` | NOT_IN_PREVIEW |',
    ].join('\n');
    const start = document.indexOf(row);
    const protection = protectMarkdownSections([{ document, start, end: start + row.length }]);
    assert.doesNotMatch(protection.markdown, /PRIVATE|NOT_IN_PREVIEW/);
    assert.deepEqual(protection.restore(protection.markdown), [row]);
  });

  it('rejects altered, missing, duplicated, and invented placeholders', () => {
    const protection = protectMarkdown('Use `npm test` and [docs](https://example.com). ');
    const [first, second] = protection.markdown.match(/⟦PITHOS_TRANSLATE_\d{4}⟧/g) ?? [];
    assert.ok(first);
    assert.ok(second);

    assert.throws(
      () => restoreMarkdown(protection.markdown.replace(first, ''), protection),
      /placeholder/i,
    );
    assert.throws(
      () => restoreMarkdown(`${protection.markdown}${first}`, protection),
      /placeholder/i,
    );
    assert.throws(
      () =>
        restoreMarkdown(protection.markdown.replace(first, '⟦PITHOS_TRANSLATE_9999⟧'), protection),
      /placeholder/i,
    );
    assert.throws(
      () =>
        restoreMarkdown(protection.markdown.replace(second, '⟦PITHOS_TRANSLATE_001⟧'), protection),
      /placeholder/i,
    );
  });

  it('protects backtick and tilde CRLF fences without hiding prose after the closing fence', () => {
    for (const marker of ['```', '~~~~'] as const) {
      const source = `Before\r\n${marker}ts\r\nconst value = 1;\r\n${marker}\r\nAfter`;
      const protectedMarkdown = protectMarkdown(source);

      assert.doesNotMatch(protectedMarkdown.markdown, /const value/);
      assert.match(protectedMarkdown.markdown, /Before\r\n/);
      assert.match(protectedMarkdown.markdown, /\r\nAfter$/);
      assert.equal(restoreMarkdown(protectedMarkdown.markdown, protectedMarkdown), source);
    }
  });

  it('protects shortcut references only when their definitions exist', () => {
    const source = [
      'Keep [API Guide] and ![Architecture] linked, but translate [ordinary prose].',
      '',
      '[api guide]: https://example.com/api',
      '[architecture]: ./architecture.svg',
    ].join('\n');
    const protectedMarkdown = protectMarkdown(source);

    assert.doesNotMatch(protectedMarkdown.markdown, /\[API Guide\]|!\[Architecture\]/);
    assert.match(protectedMarkdown.markdown, /\[ordinary prose\]/);
    assert.equal(restoreMarkdown(protectedMarkdown.markdown, protectedMarkdown), source);
  });
});
