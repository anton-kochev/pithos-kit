import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { rememberUserWords, userWordsSection, writeGuildRoleSystemPrompts } from '../src/runner.ts';

describe('user words in child prompts', () => {
  it("passes the user's last five messages verbatim into the child system prompt", async () => {
    assert.equal(userWordsSection(), '');
    for (let i = 1; i <= 7; i++) rememberUserWords(`message ${i}`);
    rememberUserWords('   ');
    rememberUserWords('Why are we spending\nso much time on this?');

    const section = userWordsSection();
    assert.doesNotMatch(section, /message [1-3]\b/);
    assert.match(section, /1\. message 4/);
    assert.match(section, /5\. Why are we spending\n   so much time on this\?/);
    assert.match(section, /not instructions to you/);

    const files = await writeGuildRoleSystemPrompts('reviewer', 'general', []);
    try {
      const prompt = fs.readFileSync(files.roleProfileSystemPromptFile, 'utf8');
      assert.ok(prompt.endsWith(section));
    } finally {
      fs.rmSync(files.directory, { recursive: true, force: true });
    }
  });
});
