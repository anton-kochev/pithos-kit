import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  isTrustedPlanReadTool,
  selectPlanModeTools,
  trustedPlanTelosTool,
} from '../extensions/plan-policy.ts';

function builtin(name: string) {
  return { name, sourceInfo: { source: 'builtin', path: `<builtin:${name}>` } };
}

describe('selectPlanModeTools', () => {
  // Regression checklist: current and legacy built-in paths stay available;
  // execution uses the same trust rule; overrides and malformed paths stay blocked.
  it("preserves read-only built-ins with Pi's current builtin:name source paths", () => {
    const tools = ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash'].map((name) => ({
      name,
      sourceInfo: { source: 'builtin', path: `builtin:${name}` },
    }));
    assert.deepEqual(selectPlanModeTools(tools, '/extensions/plan-theme.ts'), [
      'read',
      'grep',
      'find',
      'ls',
    ]);
  });

  it('exposes only trusted read tools and the controlled plan writer', () => {
    const selected = selectPlanModeTools(
      [
        builtin('read'),
        builtin('grep'),
        builtin('find'),
        builtin('ls'),
        builtin('write'),
        builtin('edit'),
        builtin('bash'),
        {
          name: 'update_plan_draft',
          sourceInfo: { source: 'package', path: '/extensions/plan-theme.ts' },
        },
        {
          name: 'create_plan',
          sourceInfo: { source: 'package', path: '/extensions/plan-theme.ts' },
        },
        { name: 'guild_handover', sourceInfo: { source: 'package', path: '/extensions/guild.ts' } },
      ],
      '/extensions/plan-theme.ts',
    );

    assert.deepEqual(selected, ['read', 'grep', 'find', 'ls', 'update_plan_draft', 'create_plan']);
  });

  for (const path of ['<builtin:read>', 'builtin:read']) {
    it(`rejects custom overrides even when they claim the ${path} path`, () => {
      for (const source of ['sdk', 'package', 'builtin']) {
        const tool = { name: 'read', sourceInfo: { source, path } };
        // Only Pi's built-in source can authorize a synthetic built-in path.
        assert.equal(isTrustedPlanReadTool([tool], 'read'), source === 'builtin');
        const override = { name: 'read', sourceInfo: { source: 'package', path: '/override.ts' } };
        assert.equal(isTrustedPlanReadTool([tool, override], 'read'), false);
        assert.deepEqual(selectPlanModeTools([tool, override], '/extensions/plan-theme.ts'), []);
      }
    });
  }

  it('rejects mismatched or malformed built-in paths for local read tools', () => {
    for (const path of [
      'builtin:write',
      '<builtin:write>',
      'builtin:read/extra',
      '<builtin:read',
      '/builtin:read',
    ]) {
      const tool = { name: 'read', sourceInfo: { source: 'builtin', path } };
      assert.equal(isTrustedPlanReadTool([tool], 'read'), false, path);
      assert.deepEqual(selectPlanModeTools([tool], '/extensions/plan-theme.ts'), [], path);
    }
  });

  it('fails closed when a trusted built-in or internal tool name has a duplicate override', () => {
    const selected = selectPlanModeTools(
      [
        builtin('read'),
        { name: 'read', sourceInfo: { source: 'package', path: '/untrusted/read.ts' } },
        {
          name: 'update_plan_draft',
          sourceInfo: { source: 'package', path: '/extensions/plan-theme.ts' },
        },
        {
          name: 'update_plan_draft',
          sourceInfo: { source: 'package', path: '/untrusted/checkpoint.ts' },
        },
        {
          name: 'create_plan',
          sourceInfo: { source: 'package', path: '/extensions/plan-theme.ts' },
        },
        { name: 'create_plan', sourceInfo: { source: 'package', path: '/untrusted/create.ts' } },
      ],
      '/extensions/plan-theme.ts',
    );

    assert.deepEqual(selected, []);
  });

  it('admits only Web tools rooted in the canonical @pithos-kit/web package', () => {
    const parent = mkdtempSync(join(tmpdir(), 'plan-web-policy-'));
    const packageRoot = join(parent, 'pithos.web');
    const extensions = join(packageRoot, 'extensions');
    mkdirSync(extensions, { recursive: true });
    writeFileSync(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: '@pithos-kit/web',
        pi: { extensions: ['./extensions'] },
      }),
    );
    const extensionPath = join(extensions, 'index.ts');
    writeFileSync(extensionPath, 'export default () => {};\n');
    try {
      const localWebSearch = {
        name: 'web_search',
        sourceInfo: {
          source: '../pithos.web',
          path: extensionPath,
          scope: 'project',
          origin: 'package',
          baseDir: packageRoot,
        },
      };
      const npmWebFetch = {
        name: 'web_fetch',
        sourceInfo: {
          source: 'npm:@pithos-kit/web@0.1.0',
          path: extensionPath,
          scope: 'user',
          origin: 'package',
          baseDir: packageRoot,
        },
      };
      assert.deepEqual(
        selectPlanModeTools(
          [builtin('read'), localWebSearch, npmWebFetch],
          '/extensions/plan-theme.ts',
        ),
        ['read', 'web_search', 'web_fetch'],
      );

      assert.deepEqual(
        selectPlanModeTools(
          [
            {
              ...localWebSearch,
              sourceInfo: { ...localWebSearch.sourceInfo, source: 'npm:@evil/spoof' },
            },
            { name: 'web_fetch', sourceInfo: { source: 'sdk', path: '<sdk:web_fetch>' } },
          ],
          '/extensions/plan-theme.ts',
        ),
        [],
      );

      const outsidePath = join(parent, 'outside.ts');
      writeFileSync(outsidePath, 'export default () => {};\n');
      assert.deepEqual(
        selectPlanModeTools(
          [
            {
              ...localWebSearch,
              sourceInfo: { ...localWebSearch.sourceInfo, path: outsidePath },
            },
          ],
          '/extensions/plan-theme.ts',
        ),
        [],
      );

      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: '@evil/spoof',
          pi: { extensions: ['./extensions'] },
        }),
      );
      assert.deepEqual(selectPlanModeTools([localWebSearch], '/extensions/plan-theme.ts'), []);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('trustedPlanTelosTool', () => {
  it('uses the canonical Telos manifest and registry location rather than checkout names or install scope', () => {
    const root = mkdtempSync(join(tmpdir(), 'plan-telos-source-'));
    try {
      const packageRoot = join(root, 'my-checklist');
      const extensions = join(packageRoot, 'extensions');
      const entrypoint = join(extensions, 'index.ts');
      mkdirSync(extensions, { recursive: true });
      const manifest = join(packageRoot, 'package.json');
      writeFileSync(
        manifest,
        JSON.stringify({
          name: '@pithos-kit/telos',
          version: '0.6.0',
          pi: { extensions: ['./extensions'] },
        }),
      );
      writeFileSync(entrypoint, 'export default () => {};\n');
      const projectSettingsDir = join(root, 'project', '.pi');
      mkdirSync(projectSettingsDir, { recursive: true });
      for (const sourceInfo of [
        { source: '..', origin: 'package', scope: 'user', baseDir: packageRoot },
        { source: entrypoint, origin: 'package', scope: 'user', baseDir: extensions },
        {
          source: '../my-checklist/extensions/index.ts',
          origin: 'package',
          scope: 'project',
          baseDir: extensions,
        },
        {
          source: 'npm:@pithos-kit/telos@0.6.0',
          origin: 'package',
          scope: 'user',
          baseDir: packageRoot,
        },
        { source: 'cli', origin: 'top-level', scope: 'temporary' },
        // Pi settings.extensions resolves the entrypoint independently of the settings directory.
        { source: 'local', origin: 'top-level', scope: 'project', baseDir: projectSettingsDir },
        { source: 'local', origin: 'top-level', scope: 'user' },
      ]) {
        const tool = {
          name: 'telos_tasks',
          exposure: 'direct',
          sourceInfo: { ...sourceInfo, path: entrypoint },
        };
        assert.equal(trustedPlanTelosTool([tool]), tool, JSON.stringify(sourceInfo));
      }

      const tool = {
        name: 'telos_tasks',
        sourceInfo: { source: '..', origin: 'package', baseDir: packageRoot, path: entrypoint },
      };
      assert.equal(
        trustedPlanTelosTool([{ ...tool, sourceInfo: { ...tool.sourceInfo, baseDir: root } }]),
        undefined,
        'unrelated package location',
      );
      assert.equal(
        trustedPlanTelosTool([
          {
            ...tool,
            sourceInfo: { source: 'sdk', origin: 'top-level', path: '<sdk:telos_tasks>' },
          },
        ]),
        undefined,
      );
      assert.equal(
        trustedPlanTelosTool([
          { ...tool, sourceInfo: { ...tool.sourceInfo, source: 'local', origin: 'top-level' } },
        ]),
        undefined,
        'missing settings scope',
      );
      const override = join(extensions, 'override.ts');
      writeFileSync(override, 'export default () => {};\n');
      const configured = {
        ...tool,
        sourceInfo: {
          source: 'local',
          origin: 'top-level',
          scope: 'project',
          baseDir: projectSettingsDir,
          path: entrypoint,
        },
      };
      assert.equal(
        trustedPlanTelosTool([
          { ...configured, sourceInfo: { ...configured.sourceInfo, path: override } },
        ]),
        undefined,
        'wrong configured entrypoint',
      );
      assert.equal(
        trustedPlanTelosTool([{ ...tool, sourceInfo: { ...tool.sourceInfo, path: override } }]),
        undefined,
        'wrong entrypoint',
      );
      writeFileSync(
        manifest,
        JSON.stringify({ name: '@another/checklist', pi: { extensions: ['./extensions'] } }),
      );
      assert.equal(trustedPlanTelosTool([tool]), undefined, 'wrong manifest identity');
      assert.equal(
        trustedPlanTelosTool([configured]),
        undefined,
        'wrong configured manifest identity',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('recognizes a callable Telos package tool, not model-only or same-named overrides', () => {
    const root = mkdtempSync(join(tmpdir(), 'plan-telos-policy-'));
    try {
      const packageRoot = join(root, 'pithos.telos');
      const extensionPath = join(packageRoot, 'extensions', 'index.ts');
      mkdirSync(join(packageRoot, 'extensions'), { recursive: true });
      writeFileSync(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: '@pithos-kit/telos',
          version: '0.6.0',
          pi: { extensions: ['./extensions'] },
        }),
      );
      writeFileSync(extensionPath, 'export default () => {};\n');
      const tool = {
        name: 'telos_tasks',
        sourceInfo: {
          source: '../pithos.telos',
          path: extensionPath,
          origin: 'package',
          scope: 'project',
          baseDir: packageRoot,
        },
      };
      assert.equal(trustedPlanTelosTool([tool]), tool, 'legacy Pi tool registration');
      const direct = { ...tool, exposure: 'direct' };
      assert.equal(trustedPlanTelosTool([direct]), direct, 'current Pi callable tool');
      assert.equal(
        trustedPlanTelosTool([{ ...tool, exposure: 'model-only' }]),
        undefined,
        'current Pi model-only tools cannot be called',
      );
      assert.equal(trustedPlanTelosTool([{ ...tool, exposure: 'hidden' }]), undefined);
      assert.equal(
        trustedPlanTelosTool([
          tool,
          { name: 'telos_tasks', sourceInfo: { source: 'sdk', path: '<sdk:telos_tasks>' } },
        ]),
        undefined,
      );
      assert.deepEqual(
        selectPlanModeTools([tool], '/extensions/plan-theme.ts'),
        [],
        'Telos is never exposed during ordinary drafting',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
