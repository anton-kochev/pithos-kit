import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, posix, sep, resolve, parse as parsePath } from 'node:path';
import { filterTasks, formatTaskList, type TaskArtifact, type TaskOperation } from './tasks';

export type ArtifactLoad = {
  artifact: TaskArtifact;
  existed: boolean;
};

export function pathAncestors(
  filePath: string,
  paths: Pick<typeof posix, 'resolve' | 'parse' | 'join' | 'sep'> = {
    resolve,
    parse: parsePath,
    join,
    sep,
  },
): string[] {
  const absolute = paths.resolve(filePath);
  let current = paths.parse(absolute).root;
  return absolute
    .slice(current.length)
    .split(paths.sep)
    .filter(Boolean)
    .map((component) => {
      current = paths.join(current, component);
      return current;
    });
}

// Reject symlinks in every existing component, not merely at the leaf.
export async function assertSafePath(filePath: string): Promise<void> {
  for (const current of pathAncestors(filePath)) {
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error(`Unsafe symlink: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export async function atomicWriteText(
  filePath: string,
  text: string,
  beforeCommit?: () => void,
): Promise<void> {
  await assertSafePath(filePath);
  await mkdir(dirname(filePath), { recursive: true });
  await assertSafePath(filePath);
  let mode = 0o600;
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) throw new Error('Destination is not a regular file');
    mode = info.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temporary = join(dirname(filePath), `.telos-${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await open(temporary, 'wx', mode);
    created = true;
    try {
      await handle.chmod(mode);
      await handle.writeFile(text, 'utf8');
    } finally {
      await handle.close();
    }
    await assertSafePath(filePath);
    // A guarded write must recheck its authority after all awaited preparation, with no yield before rename.
    beforeCommit?.();
    await rename(temporary, filePath);
    // Rename consumed the temporary. A committed append must not report a
    // cleanup failure and invite a duplicate submission.
    created = false;
  } finally {
    if (created)
      await unlink(temporary).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
  }
}

export function isMutatingOperation(operation: TaskOperation): boolean {
  return (
    operation.action !== 'list' && operation.action !== 'show' && operation.action !== 'delete'
  );
}

export function formatArtifactList(
  artifact: TaskArtifact,
  scope: 'active' | 'archived' | 'all' = 'active',
): string {
  return formatTaskList(filterTasks(artifact.tasks, scope), scope);
}
