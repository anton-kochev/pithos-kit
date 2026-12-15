import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const lefthookConfigPath = resolve(root, 'lefthook.yml');

describe('root Lefthook configuration', () => {
  it('declares lefthook as a root devDependency and defines a pre-commit Prettier job', () => {
    const rootPackage = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    assert.equal(typeof rootPackage.devDependencies?.lefthook, 'string', 'missing lefthook devDep');

    assert.equal(existsSync(lefthookConfigPath), true, 'missing root lefthook.yml');
    const config = readFileSync(lefthookConfigPath, 'utf8');
    assert.match(config, /^pre-commit:/m);
    assert.match(config, /prettier\s+--write\s+--ignore-unknown\s+\{staged_files\}/);
    assert.match(config, /^\s+stage_fixed:\s*true$/m);
  });
});
