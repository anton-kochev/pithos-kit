import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const guildRoot = resolve(import.meta.dirname, '..');
const repositoryRoot = resolve(guildRoot, '..');
const atlasRoot = resolve(repositoryRoot, 'pithos.atlas');

describe('Pithos commit workflow ownership', () => {
  it('keeps the former commit implementation and retired prompt out of Guild and Atlas', () => {
    // These paths identify the transferred workflow, not Clio's internal commit helper.
    for (const root of [guildRoot, atlasRoot]) {
      assert.equal(existsSync(resolve(root, 'src/commit.ts')), false, root);
      assert.equal(existsSync(resolve(root, 'prompts/commit.md')), false, root);
    }
  });

  it('ensures no companion package declares the commit workflow or ships its skill', () => {
    const packageRoots = readdirSync(repositoryRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('pithos.'))
      .map((entry) => resolve(repositoryRoot, entry.name));
    const manifests = packageRoots.map((root) => ({
      root,
      manifest: JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')),
    }));
    const owners = (kind: 'commands' | 'tools' | 'skills', name: string) =>
      manifests
        .filter(({ manifest }) =>
          manifest.pithosKit[kind].some((item: { name: string }) => item.name === name),
        )
        .map(({ root }) => root);

    assert.deepEqual(owners('commands', 'commit'), []);
    assert.deepEqual(owners('commands', 'skill:conventional-commit'), []);
    assert.deepEqual(owners('tools', 'create_commit'), []);
    assert.deepEqual(owners('skills', 'conventional-commit'), []);
    assert.deepEqual(
      packageRoots.filter((root) => existsSync(resolve(root, 'skills/conventional-commit'))),
      [],
    );
  });
});
