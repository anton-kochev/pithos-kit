import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hasProse, protectCode, restoreCode } from '../extensions/protection.ts';

const screenshotInput = '```\nThen restart Pithos.\n```\nWhat should I do exactly?';

describe('Squiggle code protection', () => {
  it('replaces a fenced block with a placeholder on its own line and restores it exactly', () => {
    const protection = protectCode(screenshotInput);

    assert.equal(protection.markdown, '⟦SQUIGGLE_0000⟧\nWhat should I do exactly?');
    assert.deepEqual(protection.values, ['```\nThen restart Pithos.\n```']);
    assert.equal(restoreCode(protection.markdown, protection), screenshotInput);
  });

  it('protects inline code, tilde fences, and bare URLs', () => {
    const source = 'Run `npm tset` then see https://example.com/a_b.\n~~~\nraw teh\n~~~';
    const protection = protectCode(source);

    assert.equal(
      protection.markdown,
      'Run ⟦SQUIGGLE_0000⟧ then see ⟦SQUIGGLE_0001⟧.\n⟦SQUIGGLE_0002⟧',
    );
    assert.equal(
      restoreCode(protection.markdown.replace('Run', 'Please run'), protection),
      source.replace('Run', 'Please run'),
    );
  });

  it('rejects a reply that lost, duplicated, or invented a placeholder', () => {
    const protection = protectCode(screenshotInput);

    assert.throws(() => restoreCode('What should I do exactly?', protection));
    assert.throws(() => restoreCode('⟦SQUIGGLE_0000⟧ ⟦SQUIGGLE_0000⟧', protection));
    assert.throws(() => restoreCode('⟦SQUIGGLE_0000⟧ ⟦SQUIGGLE_0001⟧', protection));
    assert.throws(() => restoreCode('⟦SQUIGGLE_0000 What', protection));
  });

  it('detects whether anything besides code is left to correct', () => {
    assert.equal(hasProse(protectCode('```\nconst x = 1;\n```').markdown), false);
    assert.equal(hasProse(protectCode('`a` `b`').markdown), false);
    assert.equal(hasProse(protectCode(screenshotInput).markdown), true);
  });
});
