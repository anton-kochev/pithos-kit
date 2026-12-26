import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import prettier from 'prettier';

const root = resolve(import.meta.dirname, '..');
const rootConfigPath = resolve(root, '.prettierrc.json');
const rootIgnorePath = resolve(root, '.prettierignore');

function packageDirectories() {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('pithos.'))
    .map((entry) => entry.name)
    .sort();
}

describe('root Prettier configuration', () => {
  it('provides a valid root config, ignore file, and root format scripts', () => {
    assert.equal(existsSync(rootConfigPath), true, 'missing root .prettierrc.json');
    assert.equal(existsSync(rootIgnorePath), true, 'missing root .prettierignore');

    const config = JSON.parse(readFileSync(rootConfigPath, 'utf8'));
    assert.equal(typeof config, 'object');
    assert.notEqual(config, null);

    const rootPackage = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    assert.equal(typeof rootPackage.scripts?.format, 'string');
    assert.equal(typeof rootPackage.scripts?.['format:check'], 'string');
  });

  it('resolves the root config for every pithos.* extension package', async () => {
    const directories = packageDirectories();
    assert.ok(directories.length > 0, 'expected at least one pithos.* package');

    for (const directory of directories) {
      const target = resolve(root, directory, 'package.json');
      const resolved = await prettier.resolveConfigFile(target);
      assert.equal(
        resolved,
        rootConfigPath,
        `${directory} should inherit root .prettierrc.json instead of ${resolved}`,
      );

      const manifest = JSON.parse(readFileSync(target, 'utf8'));
      assert.equal(typeof manifest.scripts?.format, 'string', `${directory} missing format script`);
      assert.equal(
        typeof manifest.scripts?.['format:check'],
        'string',
        `${directory} missing format:check script`,
      );
    }
  });

  it('ignores lockfiles and generated Atlas catalog via root .prettierignore', async () => {
    const ignoredPaths = [
      resolve(root, 'package-lock.json'),
      resolve(root, 'pithos.atlas', 'package-lock.json'),
      resolve(root, 'pithos.atlas', 'src', 'generated', 'catalog.json'),
      resolve(root, 'pithos.atlas', 'test', 'fixtures', 'footer-0.83.0.js'),
      resolve(root, 'pithos.guild', 'test', 'fixtures', 'deployed-runtime-manifest-1.12.0.json'),
    ];

    for (const filePath of ignoredPaths) {
      const info = await prettier.getFileInfo(filePath, { ignorePath: rootIgnorePath });
      assert.equal(info.ignored, true, `expected ${filePath} to be ignored`);
    }
  });
});
