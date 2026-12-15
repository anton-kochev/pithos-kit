import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ArtifactLoad } from '../src/artifact';
import type { TelosConfig } from '../src/config';
import {
  startTaskListRefresh,
  type RefreshScheduler,
  type RefreshWarnings,
} from '../src/task-list-refresh';
import { filterTasks, type Task } from '../src/tasks';

// Test list: immediate reads/default cadence; config-independent cadence/reschedule;
// in-flight coalescing; independent warning recovery; missing/created/empty;
// semantic equality; stop pending reads/timers; timer unref.
const task = (title = 'First', status: Task['status'] = 'todo'): Task => ({
  id: `TSK-${title}`,
  title,
  status,
  priority: 'medium',
  notes: '',
  dependencies: [],
  comments: [],
  created: '2026-06-02T12:00:00.000Z',
  updated: '2026-06-02T12:00:00.000Z',
});
const load = (tasks: Task[] = [], existed = true): ArtifactLoad => ({
  artifact: { telos_version: 2, tasks },
  existed,
});
const settings = (refreshIntervalMs = 1000, visibleTaskCount = 10): TelosConfig => ({
  refreshIntervalMs,
  visibleTaskCount,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
class Clock {
  now = 0;
  unrefs = 0;
  jobs = new Map<object, { at: number; callback: () => void }>();
  scheduler: RefreshScheduler = {
    setTimeout: (callback, ms) => {
      const handle = {
        unref: () => {
          this.unrefs++;
        },
      };
      this.jobs.set(handle, { at: this.now + ms, callback });
      return handle;
    },
    clearTimeout: (handle) => {
      this.jobs.delete(handle as object);
    },
  };
  async advance(ms: number) {
    const end = this.now + ms;
    while (true) {
      const next = [...this.jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      this.now = next[1].at;
      this.jobs.delete(next[0]);
      next[1].callback();
      await flush();
    }
    this.now = end;
    await flush();
  }
}

it('immediately rechecks both streams without remounting initial tasks; defaults while config is slow', async () => {
  const clock = new Clock();
  const config = deferred<TelosConfig>();
  let taskReads = 0;
  let configReads = 0;
  const tasks: Task[][] = [];
  const warnings: RefreshWarnings[] = [];
  const { stop } = startTaskListRefresh({
    initial: load([task()]),
    scheduler: clock.scheduler,
    loadTasks: async () => {
      taskReads++;
      return load([task()]);
    },
    loadConfig: () => {
      configReads++;
      return config.promise;
    },
    onTasks: (value) => tasks.push(value),
    onWarnings: (value) => warnings.push(value),
  });
  await flush();
  assert.equal(taskReads, 1);
  assert.equal(configReads, 1);
  assert.deepEqual(tasks, []);
  await clock.advance(3000);
  assert.equal(taskReads, 4);
  assert.equal(configReads, 1);
  assert.deepEqual(warnings, []);
  assert.ok(clock.unrefs > 0);
  stop();
  stop();
  config.resolve(settings(250));
  await flush();
  assert.equal(clock.jobs.size, 0);
  await clock.advance(10000);
  assert.equal(taskReads, 4);
});

it('polls config independently of long task cadence and coalesces in-flight interval edits', async () => {
  const clock = new Clock();
  let interval = 10000;
  let reads = 0;
  let configReads = 0;
  let pending: ReturnType<typeof deferred<ArtifactLoad>> | undefined;
  const { stop } = startTaskListRefresh({
    initial: load(),
    scheduler: clock.scheduler,
    loadTasks: async () => {
      reads++;
      return pending ? pending.promise : load();
    },
    loadConfig: async () => {
      configReads++;
      return settings(interval);
    },
    onTasks: () => {},
    onWarnings: () => {},
  });
  await flush();
  assert.equal(reads, 2, 'changed config requests prompt task recheck');
  await clock.advance(3000);
  assert.equal(configReads, 4);
  assert.equal(reads, 2, 'long task interval does not block config checks');
  interval = 250;
  pending = deferred<ArtifactLoad>();
  await clock.advance(1000);
  assert.equal(reads, 3, 'interval edit cancels old timer and reads promptly');
  interval = 500;
  await clock.advance(1000);
  interval = 750;
  await clock.advance(1000);
  assert.equal(reads, 3, 'no overlapping task read despite multiple config edits');
  const current = pending;
  pending = undefined;
  current.resolve(load());
  await flush();
  assert.equal(reads, 4, 'only one coalesced follow-up read');
  await clock.advance(749);
  assert.equal(reads, 4);
  await clock.advance(1);
  assert.equal(reads, 5, 'newest interval wins');
  interval = 1000; // deletion is represented by the config loader's default.
  await clock.advance(250);
  assert.equal(reads, 6);
  await clock.advance(999);
  assert.equal(reads, 6);
  await clock.advance(1);
  assert.equal(reads, 7);
  stop();
  assert.equal(clock.jobs.size, 0);
});

it('waits for initial creation, emits normalized active and archived changes, and retains tasks on missing/invalid reloads', async () => {
  const clock = new Clock();
  let next = load([], false);
  let failure = false;
  const updates: Task[][] = [];
  const warnings: RefreshWarnings[] = [];
  const { stop } = startTaskListRefresh({
    initial: next,
    scheduler: clock.scheduler,
    loadTasks: async () => {
      if (failure) throw new Error('private task contents');
      return next;
    },
    loadConfig: async () => settings(),
    onTasks: (tasks) => updates.push(tasks),
    onWarnings: (value) => warnings.push(value),
  });
  await flush();
  await clock.advance(1000);
  assert.deepEqual(updates, []);
  assert.deepEqual(warnings, []);
  const all = [task('done', 'done'), task('archived', 'archived'), task('open')];
  next = load(all);
  await clock.advance(1000);
  assert.deepEqual(updates, [filterTasks(all, 'all')]);
  // Fresh objects and property order alone do not redraw.
  next = load(all.map(({ updated, ...rest }) => ({ updated, ...rest })));
  await clock.advance(1000);
  assert.equal(updates.length, 1);
  const changed = [all[0], { ...all[1], notes: 'archived change' }, all[2]];
  next = load(changed);
  await clock.advance(1000);
  assert.equal(updates.length, 2);
  const comment = { created: all[1].created, author: 'user' as const, text: 'Archived history' };
  const withHistory = changed.map((task) =>
    task.id === all[1].id ? { ...task, comments: [comment] } : task,
  );
  next = load(withHistory);
  await clock.advance(1000);
  assert.equal(
    updates.length,
    3,
    'comment-only changes must refresh even with the same updated timestamp',
  );
  assert.deepEqual(updates.at(-1), filterTasks(withHistory, 'all'));
  next = load([], false);
  await clock.advance(1000);
  assert.equal(updates.length, 3);
  assert.ok(warnings.at(-1)?.task);
  const missingWarningCount = warnings.length;
  await clock.advance(1000);
  assert.equal(warnings.length, missingWarningCount);
  failure = true;
  await clock.advance(1000);
  assert.equal(updates.length, 3);
  assert.ok(!JSON.stringify(warnings).includes('private'));
  failure = false;
  next = load(withHistory);
  await clock.advance(1000);
  assert.equal(updates.length, 3, 'unchanged recovery still clears warning');
  assert.deepEqual(warnings.at(-1), {});
  next = load([]);
  await clock.advance(1000);
  assert.deepEqual(updates.at(-1), [], 'valid persisted empty is a real update');
  assert.equal(updates.length, 4);
  stop();
});

it('keeps independent deduplicated warnings and the last valid interval until config recovery', async () => {
  const clock = new Clock();
  let taskFailure = true;
  let configFailure = true;
  let interval = 250;
  let reads = 0;
  const warnings: RefreshWarnings[] = [];
  const { stop } = startTaskListRefresh({
    initial: load([task()]),
    scheduler: clock.scheduler,
    loadTasks: async () => {
      reads++;
      if (taskFailure) throw new Error('bad task');
      return load([task()]);
    },
    loadConfig: async () => {
      if (configFailure) throw new Error('private config');
      return settings(interval);
    },
    onTasks: () => assert.fail('same data must not emit'),
    onWarnings: (value) => warnings.push(value),
  });
  await flush();
  assert.ok(warnings.at(-1)?.task);
  assert.ok(warnings.at(-1)?.config);
  assert.ok(!JSON.stringify(warnings).includes('private'));
  const count = warnings.length;
  await clock.advance(2000);
  assert.equal(reads, 3, 'default cadence on initial config failure');
  assert.equal(warnings.length, count);
  configFailure = false;
  await clock.advance(1000);
  assert.ok(warnings.at(-1)?.task);
  assert.equal(warnings.at(-1)?.config, undefined);
  const afterConfig = reads;
  configFailure = true;
  await clock.advance(1000);
  assert.equal(reads - afterConfig, 4, 'retain last valid 250ms cadence');
  assert.ok(warnings.at(-1)?.task);
  assert.ok(warnings.at(-1)?.config);
  taskFailure = false;
  await clock.advance(250);
  assert.equal(warnings.at(-1)?.task, undefined);
  assert.ok(warnings.at(-1)?.config);
  configFailure = false;
  interval = 1000;
  await clock.advance(750);
  assert.deepEqual(warnings.at(-1), {});
  stop();
});

it('publishes visible-count edits independently and retains the last config on failure', async () => {
  const clock = new Clock();
  let next = settings(10000, 3);
  let invalid = false;
  let taskReads = 0;
  const configurations: TelosConfig[] = [];
  const warnings: RefreshWarnings[] = [];
  const { stop } = startTaskListRefresh({
    initial: load(),
    scheduler: clock.scheduler,
    loadTasks: async () => {
      taskReads++;
      return load();
    },
    loadConfig: async () => {
      if (invalid) throw new Error('bad config');
      return next;
    },
    onTasks: () => {},
    onWarnings: (value) => warnings.push(value),
    onConfig: (value) => configurations.push(value),
  });
  await flush();
  assert.deepEqual(configurations, [settings(10000, 3)]);
  const reads = taskReads;
  next.visibleTaskCount = 5;
  await clock.advance(1000);
  assert.deepEqual(configurations, [settings(10000, 3), settings(10000, 5)]);
  assert.equal(taskReads, reads, 'view-only config changes do not restart task polling');
  await clock.advance(1000);
  assert.equal(configurations.length, 2, 'unchanged config is not re-emitted');
  invalid = true;
  await clock.advance(1000);
  assert.equal(configurations.length, 2);
  assert.ok(warnings.at(-1)?.config);
  invalid = false;
  next = settings(); // Missing config resets both settings to defaults.
  await clock.advance(1000);
  assert.deepEqual(configurations.at(-1), settings());
  assert.deepEqual(warnings.at(-1), {});
  stop();
});

it('discards resolved and rejected pending reads after idempotent disposal', async () => {
  for (const reject of [false, true]) {
    const clock = new Clock();
    const tasks = deferred<ArtifactLoad>();
    const config = deferred<TelosConfig>();
    let callbacks = 0;
    let reads = 0;
    const { stop } = startTaskListRefresh({
      initial: load(),
      scheduler: clock.scheduler,
      loadTasks: () => {
        reads++;
        return tasks.promise;
      },
      loadConfig: () => config.promise,
      onTasks: () => {
        callbacks++;
      },
      onWarnings: () => {
        callbacks++;
      },
      onConfig: () => {
        callbacks++;
      },
    });
    stop();
    stop();
    if (reject) {
      tasks.reject(new Error('late task rejection'));
      config.reject(new Error('late config rejection'));
    } else {
      tasks.resolve(load([task()]));
      config.resolve(settings(250));
    }
    await flush();
    assert.equal(callbacks, 0, 'pending results cannot notify after stop');
    assert.equal(clock.jobs.size, 0, 'pending results cannot schedule after stop');
    await clock.advance(5000);
    assert.equal(reads, 1);
  }
});

it('forces an authoritative refresh after a post even when the poller already saw the latest snapshot', async () => {
  const clock = new Clock();
  const initial = task();
  const latest = {
    ...initial,
    notes: 'Newer external edit',
    comments: [{ created: initial.created, author: 'user' as const, text: 'Posted' }],
  };
  const older = { ...latest, notes: initial.notes };
  const pending = deferred<ArtifactLoad>();
  let nextRead = () => Promise.resolve(load([latest]));
  let visible: Task[] = [initial];
  const refresh = startTaskListRefresh({
    initial: load([initial]),
    scheduler: clock.scheduler,
    loadTasks: () => nextRead(),
    loadConfig: async () => settings(),
    onTasks: (tasks) => {
      visible = tasks;
    },
    onWarnings: () => {},
  });
  await flush();
  assert.deepEqual(visible, [latest]);
  nextRead = () => pending.promise;
  await clock.advance(1000);
  visible = [older]; // An earlier successful append result returned after that refresh.
  refresh.refresh();
  nextRead = () => Promise.resolve(load([latest]));
  pending.resolve(load([latest]));
  await flush();
  assert.deepEqual(visible, [latest]);
  refresh.stop();
});

it('does not replace a successful post with a task read started before that commit', async () => {
  const clock = new Clock();
  const initial = task();
  const stale = { ...initial, notes: 'Old read observed changed notes' };
  const posted = {
    ...stale,
    comments: [{ created: initial.created, author: 'user' as const, text: 'Committed' }],
  };
  const pending = deferred<ArtifactLoad>();
  const authoritative = deferred<ArtifactLoad>();
  let reads = 0;
  const updates: Task[][] = [];
  const refresh = startTaskListRefresh({
    initial: load([initial]),
    scheduler: clock.scheduler,
    loadTasks: () => (++reads === 1 ? pending.promise : authoritative.promise),
    loadConfig: async () => settings(),
    onTasks: (tasks) => updates.push(tasks),
    onWarnings: () => {},
  });
  try {
    refresh.refresh(); // The component has just applied the committed comment.
    pending.resolve(load([stale]));
    await flush();
    assert.equal(reads, 2, 'a fresh read is started as soon as the older read settles');
    assert.deepEqual(updates, [], 'the old read must not temporarily hide the comment');
    authoritative.resolve(load([posted]));
    await flush();
    assert.deepEqual(updates, [[posted]]);
  } finally {
    refresh.stop();
  }
});

it('contains consumer callback errors without unhandled rejections or stopping either stream', async () => {
  const clock = new Clock();
  let taskReads = 0;
  let configReads = 0;
  let taskNotifications = 0;
  let warningNotifications = 0;
  const { stop } = startTaskListRefresh({
    initial: load(),
    scheduler: clock.scheduler,
    loadTasks: async () => {
      taskReads++;
      return load([task(String(taskReads))]);
    },
    loadConfig: async () => {
      configReads++;
      throw new Error('invalid config');
    },
    onTasks: () => {
      taskNotifications++;
      throw new Error('consumer task callback');
    },
    onWarnings: () => {
      warningNotifications++;
      throw new Error('consumer warning callback');
    },
  });
  await flush();
  await clock.advance(2000);
  stop();
  assert.equal(taskReads, 3);
  assert.equal(configReads, 3);
  assert.equal(taskNotifications, 3);
  assert.equal(warningNotifications, 1, 'consumer errors do not become task-load warnings');
});
