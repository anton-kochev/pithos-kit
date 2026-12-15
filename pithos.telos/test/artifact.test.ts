import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
  stat,
  readdir,
  mkdir,
  symlink,
  realpath,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { atomicWriteText, pathAncestors } from '../src/artifact.ts';
import { captureTaskSession, loadSessionTasks, runSessionOperation } from '../src/session-store.ts';
import { createEmptyArtifact } from '../src/tasks.ts';

const tempDirs: string[] = [];
async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'telos-test-')));
  tempDirs.push(cwd);
  const sessionFile = join(cwd, 'session.jsonl');
  const sessionId = 'saved-session';
  await writeFile(sessionFile, JSON.stringify({ type: 'session', id: sessionId, cwd }) + '\n');
  const owner = captureTaskSession({
    cwd,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
  });
  return { cwd, owner, file: owner.filePath! };
}

after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

describe('Telos JSON task artifact', () => {
  it('loads a missing artifact without creating any file and validates before first write', async () => {
    const { cwd, owner, file } = await fixture();
    const loaded = await loadSessionTasks(owner);
    assert.deepEqual(loaded, { artifact: createEmptyArtifact(), existed: false });
    await assert.rejects(
      () => runSessionOperation(owner, { action: 'create', title: ' ' }),
      /title is required/,
    );
    await assert.rejects(() => stat(file), { code: 'ENOENT' });
    assert.deepEqual(await readdir(cwd), ['session.jsonl']);
  });

  it('leaves malformed JSON, unsupported versions, invalid tasks and mismatched owners unchanged', async () => {
    const { owner, file } = await fixture();
    await runSessionOperation(owner, { action: 'create', title: 'Existing task' });
    const original = JSON.parse(await readFile(file, 'utf8'));
    for (const [text, message] of [
      ['{ PRIVATE_COMMENT_CONTENT', /Invalid Telos JSON artifact/],
      [JSON.stringify({ ...original, telos_version: 1 }), /telos_version/],
      [JSON.stringify({ ...original, tasks: [{}] }), /tasks\[0\]/],
      [
        JSON.stringify({
          ...original,
          telos_owner: { ...original.telos_owner, sessionId: 'other' },
        }),
        /owner/i,
      ],
    ] as const) {
      await writeFile(file, text);
      await assert.rejects(() => loadSessionTasks(owner), message);
      await assert.rejects(
        () => runSessionOperation(owner, { action: 'create', title: 'Should not write' }),
        (error: Error) => {
          assert.match(error.message, message);
          assert.doesNotMatch(error.message, /PRIVATE_COMMENT_CONTENT/);
          return true;
        },
      );
      assert.equal(await readFile(file, 'utf8'), text);
    }
  });

  it('rejects invalid UTF-8 inside JSON comment text without silently replacing bytes', async () => {
    const { owner, file } = await fixture();
    const created = await runSessionOperation(owner, { action: 'create', title: 'Existing task' });
    await runSessionOperation(owner, {
      action: 'comment',
      id: created.task!.id,
      author: 'user',
      text: 'COMMENT_SENTINEL',
    });
    const valid = await readFile(file);
    const start = valid.indexOf('COMMENT_SENTINEL');
    assert.ok(start >= 0);
    const malformed = Buffer.concat([
      valid.subarray(0, start),
      Buffer.from([0xff]),
      valid.subarray(start + 'COMMENT_SENTINEL'.length),
    ]);
    await writeFile(file, malformed);
    await assert.rejects(() => loadSessionTasks(owner), /Invalid Telos JSON artifact/);
    await assert.rejects(
      () => runSessionOperation(owner, { action: 'complete', id: created.task!.id }),
      /Invalid Telos JSON artifact/,
    );
    assert.deepEqual(await readFile(file), malformed);
  });

  it('round-trips multiline Unicode comment text, timestamps and sources from the JSON data', async () => {
    const { owner, file } = await fixture();
    const created = await runSessionOperation(owner, { action: 'create', title: 'Write tests' });
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const history = [
      { created: '2026-06-02T12:00:00.000Z', author: 'user', text: '  café\r\nДругий рядок 😀  ' },
      { created: '2026-06-02T13:00:00.000Z', author: 'agent', text: 'Verified.' },
    ];
    raw.tasks[0].comments = history;
    await writeFile(file, JSON.stringify(raw));
    assert.deepEqual((await loadSessionTasks(owner)).artifact.tasks[0].comments, history);
    await runSessionOperation(owner, { action: 'complete', id: created.task!.id });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).tasks[0].comments, history);
  });
});

it('atomically replaces the current checklist while preserving permissions', async () => {
  const { owner, file } = await fixture();
  await runSessionOperation(owner, { action: 'create', title: 'First' });
  await (await import('node:fs/promises')).chmod(file, 0o640);
  const before = await stat(file);
  await runSessionOperation(owner, { action: 'create', title: 'Second' });
  const after = await stat(file);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o640);
  assert.deepEqual(await readdir(dirname(file)), [basename(file)]);
});

it('propagates non-missing read errors and rejects symlink write ancestors', async () => {
  const { cwd, owner } = await fixture();
  const piDir = join(cwd, '.pi');
  await writeFile(piDir, 'not a directory');
  await assert.rejects(() => loadSessionTasks(owner), { code: 'ENOTDIR' });
  const target = join(cwd, 'target');
  const link = join(cwd, 'link');
  await mkdir(target);
  await symlink(target, link);
  await assert.rejects(() => atomicWriteText(join(link, 'tasks.json'), '{}'), /symlink/);
  assert.deepEqual(await readdir(target), []);
});

it('cleans the exclusive temporary file when atomic rename fails without changing the destination', async (t) => {
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { owner, file } = await fixture();
  await runSessionOperation(owner, { action: 'create', title: 'First' });
  const before = await readFile(file, 'utf8');
  const renameMock = t.mock.method(fs, 'rename', async () => {
    throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => runSessionOperation(owner, { action: 'create', title: 'Not written' }),
      /injected rename failure/,
    );
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal((await readdir(dirname(file))).length, 1);
  } finally {
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }
});

it('does not report failure or attempt temporary cleanup after a comment rename committed', async (t) => {
  const { owner, file } = await fixture();
  const created = await runSessionOperation(owner, {
    action: 'create',
    title: 'Commit acknowledgement',
  });
  const fs = (await import('node:fs/promises')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const mock = t.mock.method(fs, 'unlink', async () => {
    throw Object.assign(new Error('Injected cleanup failure'), { code: 'EACCES' });
  });
  syncBuiltinESMExports();
  try {
    const result = await runSessionOperation(owner, {
      action: 'comment',
      id: created.task!.id,
      text: 'Only once',
      author: 'user',
    });
    assert.equal(result.task!.comments.length, 1);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).tasks[0].comments.length, 1);
    assert.equal(mock.mock.callCount(), 0, 'a successful rename already consumed the temp file');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

it('walks every native path ancestor including Windows backslashes', async () => {
  const { win32, posix } = await import('node:path');
  assert.deepEqual(pathAncestors('C:\\repo\\link\\tasks.json', win32), [
    'C:\\repo',
    'C:\\repo\\link',
    'C:\\repo\\link\\tasks.json',
  ]);
  assert.deepEqual(pathAncestors('/repo/link/tasks.json', posix), [
    '/repo',
    '/repo/link',
    '/repo/link/tasks.json',
  ]);
});
