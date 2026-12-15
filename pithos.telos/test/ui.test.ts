import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  isKittyProtocolActive,
  setKittyProtocolActive,
  TuiMainScreen,
  visibleWidth,
  type Terminal,
  type TUI,
} from '@earendil-works/pi-tui';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { TaskListComponent, type PreparedCommentPost } from '../src/ui';
import type { Task } from '../src/tasks';

const theme = {
  fg: (_name: string, value: string) => value,
  strikethrough: (value: string) => value,
} as Theme;

const labeledTheme = {
  fg: (name: string, value: string) => `<${name}>${value}</${name}>`,
  strikethrough: (value: string) => `<strike>${value}</strike>`,
} as Theme;

const tasks: Task[] = [
  makeTask('TSK-11111111', 'First task'),
  makeTask('TSK-22222222', 'Second task', {
    dependencies: ['TSK-11111111', 'TSK-33333333'],
    notes: 'private implementation notes',
  }),
  makeTask('TSK-33333333', 'Third task'),
];

describe('interactive task list', () => {
  it('strikes through only completed titles and removes the styling when reopened', () => {
    const done = makeTask('TSK-done', 'Finished task', { status: 'done' });
    const open = makeTask('TSK-open', 'Open task');
    const component = new TaskListComponent([done, open], labeledTheme, () => {});
    const output = component.render(240).join('\n');
    assert(output.includes('<dim><strike>Finished task</strike></dim>'));
    assert(output.includes('<text>Open task</text>'));
    assert.equal(output.match(/<strike>/g)?.length, 1);
    component.updateTasks([{ ...done, status: 'todo' }, open]);
    const reopened = component.render(240).join('\n');
    assert(!reopened.includes('<strike>'));
    assert(reopened.includes('<text>Finished task</text>'));
  });

  it('slides a ten-row viewport one row at a time and reports full-list progress', () => {
    const many = Array.from({ length: 24 }, (_, i) =>
      makeTask(`TSK-${i}`, `Task ${i}`, {
        status: i < 7 ? 'done' : i < 9 ? 'blocked' : 'todo',
      }),
    );
    const component = new TaskListComponent(many, theme, () => {});
    assert.equal(taskRows(component).length, 10);
    assert(component.render(120).join('\n').includes('7/24 done · 2 blocked'));
    assert(component.render(120).join('\n').includes('1–10 of 24'));
    for (let i = 1; i < 24; i++) {
      component.handleInput('\u001b[B');
      const start = Math.max(0, i - 9);
      assert.deepEqual(
        taskRows(component).map((row) => row.match(/TSK-\d+/)![0]),
        many.slice(start, start + 10).map((task) => task.id),
      );
      assert(
        taskRows(component)
          .find((row) => row.startsWith('›'))!
          .includes(`TSK-${i} `),
      );
    }
    const bottom = component.render(120);
    component.handleInput('\u001b[B');
    assert.strictEqual(component.render(120), bottom);
    component.handleInput('\r');
    component.handleInput(' ');
    assert.deepEqual(component.render(120), bottom);
    for (let i = 22; i >= 0; i--) {
      component.handleInput('\u001b[A');
      assert(
        taskRows(component)
          .find((row) => row.startsWith('›'))!
          .includes(`TSK-${i} `),
      );
      assert(
        component
          .render(120)
          .join('\n')
          .includes(`${Math.min(i, 14) + 1}–${Math.min(i, 14) + 10} of 24`),
      );
    }
  });

  it('keeps all ten configured rows when they fit exactly without a range indicator', () => {
    const ten = Array.from({ length: 10 }, (_, i) => makeTask(`TSK-${i}`, `Task ${i}`));
    const component = new TaskListComponent(
      ten,
      theme,
      () => {},
      () => {},
      { viewportHeight: () => 18 },
    );
    assert.equal(taskRows(component).length, 10);
    assert.doesNotMatch(component.render(120).join('\n'), /of 10/);
  });

  it('resizes the visible window without losing selection or open details', () => {
    const many = Array.from({ length: 24 }, (_, i) => makeTask(`TSK-${i}`, `Task ${i}`));
    let renders = 0;
    const component = new TaskListComponent(
      many,
      theme,
      () => {},
      () => renders++,
    );
    for (let i = 0; i < 14; i++) component.handleInput('\u001b[B');
    component.setVisibleTaskCount(3);
    assert.equal(taskRows(component).length, 3);
    assert(component.render(120).join('\n').includes('13–15 of 24'));
    assert(taskRows(component)[2].startsWith('› □ TSK-14 '));
    const resized = component.render(120);
    const requests = renders;
    component.setVisibleTaskCount(3);
    assert.strictEqual(component.render(120), resized);
    assert.equal(renders, requests);
    component.handleInput('\u001b[B');
    assert(component.render(120).join('\n').includes('14–16 of 24'));
    component.handleInput('\r');
    component.setVisibleTaskCount(1);
    assert(component.render(120).includes('  Task 15'));
    component.handleInput(' ');
    assert.equal(taskRows(component).length, 1);
    assert(taskRows(component)[0].startsWith('› □ TSK-15 '));
    component.handleInput('\u001b[A');
    assert(taskRows(component)[0].startsWith('› □ TSK-14 '));
    component.setVisibleTaskCount(25);
    assert.equal(taskRows(component).length, 24);
    assert(taskRows(component)[14].startsWith('› □ TSK-14 '));
    assert(!component.render(120).join('\n').includes('of 24'));
    component.updateTasks([]);
    assert(!component.render(120).join('\n').includes('1–0'));
    component.dispose();
    const count = renders;
    component.setVisibleTaskCount(10);
    assert.equal(renders, count);
  });

  it('replaces snapshots preserving ID, details and viewport, and clamps removed selection', () => {
    let renders = 0;
    const many = Array.from({ length: 12 }, (_, i) => makeTask(`TSK-${i}`, `Task ${i}`));
    const component = new TaskListComponent(
      many,
      theme,
      () => {},
      () => renders++,
    );
    for (let i = 0; i < 10; i++) component.handleInput('\u001b[B');
    const before = component.render(120);
    component.updateTasks(many.map((task) => ({ ...task, dependencies: [...task.dependencies] })));
    assert.equal(renders, 10);
    assert.strictEqual(component.render(120), before);
    component.handleInput('\r');
    const changed = many.map((task, i) =>
      i === 10
        ? { ...task, title: 'Refreshed', notes: 'New notes', dependencies: [many[0].id] }
        : i === 0
          ? { ...task, title: 'New dependency', status: 'done' as const }
          : task,
    );
    component.updateTasks(changed);
    assert(component.render(120).includes('  Refreshed'));
    assert(component.render(120).includes('  New notes'));
    assert(component.render(120).includes('  ■ TSK-0  ●○○  New dependency'));
    component.handleInput(' ');
    assert(component.render(120).join('\n').includes('2–11 of 12'));
    component.handleInput('\r');
    component.updateTasks([changed[10], ...changed.filter((_, i) => i !== 10)]);
    assert(component.render(120).includes('  Refreshed'));
    component.handleInput(' ');
    assert(taskRows(component)[0].startsWith('› □ TSK-10 '));
    component.handleInput('\r');
    component.updateTasks(changed.filter((_, i) => i !== 10));
    assert(taskRows(component)[0].startsWith('› ■ TSK-0 '));
    assert(component.render(120).join('\n').includes('1–10 of 11'));
    for (let i = 0; i < 10; i++) component.handleInput('\u001b[B');
    component.handleInput('\r');
    component.updateTasks(many.slice(0, 10));
    assert.equal(taskRows(component).length, 10);
    assert(taskRows(component)[9].startsWith('› □ TSK-9 '));
    assert(!component.render(120).join('\n').includes('of 10'));
    component.updateTasks([]);
    assert.equal(taskRows(component).length, 0);
    assert(component.render(120).join('\n').includes('0/0 done · 0 blocked'));
    assert(!component.render(120).join('\n').includes('1–0'));
    component.handleInput('\r');
    component.handleInput('\u001b[B');
    component.updateTasks([many[0]]);
    assert(taskRows(component)[0].startsWith('›'));
  });

  it('renders independent warning recovery and ephemeral notice in list and details', () => {
    let renders = 0;
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => renders++,
      { ephemeral: true },
    );
    const notice = 'Ephemeral session · tasks are lost on exit';
    assert(component.render(120).join('\n').includes(notice));
    component.setWarnings({ task: 'Task read failed', config: 'Config read failed' });
    assert.equal(renders, 1);
    for (const text of [notice, 'Task read failed', 'Config read failed'])
      assert(component.render(120).join('\n').includes(text));
    const cached = component.render(120);
    component.setWarnings({ config: 'Config read failed', task: 'Task read failed' });
    assert.equal(renders, 1);
    assert.strictEqual(component.render(120), cached);
    component.handleInput('\r');
    for (const text of [notice, 'Task read failed', 'Config read failed'])
      assert(component.render(120).join('\n').includes(text));
    component.setWarnings({ config: 'Config read failed' });
    assert(!component.render(120).join('\n').includes('Task read failed'));
    assert(component.render(120).join('\n').includes('Config read failed'));
    component.setWarnings({ task: 'Task read failed' });
    assert(!component.render(120).join('\n').includes('Config read failed'));
    assert(component.render(120).join('\n').includes('Task read failed'));
    component.setWarnings({});
    assert(!component.render(120).join('\n').includes('read failed'));
    assert(component.render(120).join('\n').includes(notice));
    const persistent = new TaskListComponent(tasks, theme, () => {});
    assert(!persistent.render(120).join('\n').includes(notice));
  });

  it('disposes once before every close shortcut and ignores late input and updates', () => {
    for (const closeKey of ['\u001b', '\u0003', 'q']) {
      const events: string[] = [];
      const component = new TaskListComponent(
        tasks,
        theme,
        () => events.push('close'),
        () => events.push('render'),
        { onDispose: () => events.push('dispose') },
      );
      const before = component.render(120);
      component.handleInput(closeKey);
      assert.deepEqual(events, ['dispose', 'close']);
      component.dispose();
      component.updateTasks([]);
      component.setWarnings({ task: 'Late error' });
      for (const key of ['\u001b[B', '\r', ' ', 'q']) component.handleInput(key);
      assert.deepEqual(events, ['dispose', 'close']);
      assert.ok(before.length > 0);
      assert.deepEqual(component.render(120), [], 'a retired view cannot paint stale task data');
    }
    const events: string[] = [];
    const component = new TaskListComponent(
      tasks,
      theme,
      () => events.push('close'),
      () => events.push('render'),
      { onDispose: () => events.push('dispose') },
    );
    component.dispose();
    component.dispose();
    component.handleInput('q');
    assert.deepEqual(events, ['dispose']);
  });

  it('fits narrow widths in both modes and invalidates cached output', () => {
    const component = new TaskListComponent(
      [
        makeTask('TSK-wide', '界 title', {
          notes: '界 wide description with enough words to wrap',
        }),
      ],
      theme,
      () => {},
      () => {},
      { ephemeral: true },
    );
    component.setWarnings({ task: 'A long warning', config: 'Configuration warning' });
    for (const key of ['', '\r']) {
      if (key) component.handleInput(key);
      for (const width of [120, 38, 8, 2, 1, 0]) {
        const lines = component.render(width);
        assert(
          lines.every((line) => visibleWidth(line) <= width),
          `overflow at width ${width}`,
        );
        assert.strictEqual(component.render(width), lines);
        component.invalidate();
        assert.notStrictEqual(component.render(width), lines);
        assert.deepEqual(component.render(width), lines);
      }
    }
  });

  it('uses a resize hint instead of truncating the mandatory comment indicator and timestamps', () => {
    const comments: Task['comments'] = Array.from({ length: 100 }, () => ({
      created: tasks[0].created,
      author: 'agent',
      text: 'Full thread',
    }));
    const component = new TaskListComponent(
      [makeTask('TSK-full', 'Full', { comments })],
      theme,
      () => {},
    );
    component.handleInput('\r');
    for (const width of [20, 21, 22, 28]) {
      assert.match(component.render(width).join('\n'), /Resize terminal/);
      assert.doesNotMatch(component.render(width).join('\n'), /Comments ·/);
    }
    assert.match(
      component.render(38).join('\n'),
      /Created  2026-06-04 00:00 UTC[\s\S]*Updated  2026-06-04 00:00 UTC[\s\S]*▸ Comments · 100\/100/,
    );
  });

  it('points at the selected task with a chevron', () => {
    const component = new TaskListComponent(tasks, theme, () => {});

    assert.deepEqual(taskRows(component), [
      '› □ TSK-11111111 ●○○ First task',
      '  □ TSK-22222222 ●○○ Second task  ◂2',
      '  □ TSK-33333333 ●○○ Third task',
    ]);
  });

  it('shows the comment count next to the dependency marker', () => {
    const comment = { created: tasks[0].created, author: 'user', text: 'Note' };
    const component = new TaskListComponent(
      [
        makeTask('TSK-a', 'Commented', { comments: [comment, comment, comment] }),
        makeTask('TSK-b', 'Both', { comments: [comment], dependencies: [tasks[0].id] }),
        makeTask('TSK-c', 'Silent'),
      ],
      theme,
      () => {},
    );

    assert.deepEqual(taskRows(component), [
      '› □ TSK-a ●○○ Commented  ❝3',
      '  □ TSK-b ●○○ Both  ◂1 ❝1',
      '  □ TSK-c ●○○ Silent',
    ]);
  });

  it('moves the chevron with up and down keys', () => {
    let renderRequests = 0;
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => renderRequests++,
    );

    component.handleInput('\u001b[B');
    assert.deepEqual(taskRows(component), [
      '  □ TSK-11111111 ●○○ First task',
      '› □ TSK-22222222 ●○○ Second task  ◂2',
      '  □ TSK-33333333 ●○○ Third task',
    ]);

    component.handleInput('\u001b[A');
    assert.deepEqual(taskRows(component), [
      '› □ TSK-11111111 ●○○ First task',
      '  □ TSK-22222222 ●○○ Second task  ◂2',
      '  □ TSK-33333333 ●○○ Third task',
    ]);
    assert.equal(renderRequests, 2);
  });

  it('does not move beyond the first or last task', () => {
    let renderRequests = 0;
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => renderRequests++,
    );

    component.handleInput('\u001b[A');
    component.handleInput('\u001b[B');
    component.handleInput('\u001b[B');
    component.handleInput('\u001b[B');

    assert.deepEqual(taskRows(component), [
      '  □ TSK-11111111 ●○○ First task',
      '  □ TSK-22222222 ●○○ Second task  ◂2',
      '› □ TSK-33333333 ●○○ Third task',
    ]);
    assert.equal(renderRequests, 2);
  });

  it('opens the selected task details with enter', () => {
    let renderRequests = 0;
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => renderRequests++,
    );

    component.handleInput('\u001b[B');
    component.handleInput('\r');

    const lines = component.render(120);
    assert.equal(lines[1], `${'─'.repeat(3)} TSK-22222222 ${'─'.repeat(103)}`);
    assert(lines.includes('  Second task'));
    assert(lines.includes('  □ todo · ●○○ medium'));
    assert(lines.includes('  Description'));
    assert(lines.includes('  private implementation notes'));
    assert(lines.includes('  Dependencies'));
    assert(lines.includes('  □ TSK-11111111  ●○○  First task'));
    assert(lines.includes('  □ TSK-33333333  ●○○  Third task'));
    assert(lines.includes('  Created  2026-06-04 00:00 UTC'));
    assert(lines.includes('  Updated  2026-06-04 00:00 UTC'));
    assert.equal(
      lines.some((line) => line.includes('Metadata')),
      false,
    );
    assert.equal(
      lines.some(
        (line) =>
          line.includes('First task') && line.startsWith('  □') && !line.includes('TSK-11111111'),
      ),
      false,
    );
    assert.equal(renderRequests, 2);
  });

  it('starts each task detail with an exact collapsed indicator below Updated and expands with Tab', () => {
    const comments: Task['comments'] = [
      { created: '2026-06-04T00:00:00.000Z', author: 'user', text: 'First line\nAnother line' },
      { created: '2026-06-04T01:00:00.000Z', author: 'agent', text: 'Verified 😀' },
    ];
    const active = makeTask('TSK-open', 'Open task', { comments });
    const archived = makeTask('TSK-archived', 'Archived task', { status: 'archived', comments });
    const component = new TaskListComponent([active, archived], theme, () => {});
    assert.doesNotMatch(component.render(120).join('\n'), /First line|Verified|TSK-archived/);
    component.handleInput('\r');
    const details = component.render(120).join('\n');
    assert.match(details, /  Updated  2026-06-04 00:00 UTC\n\n  ▸ Comments · 2\/100\n/);
    assert.doesNotMatch(details, /First line|Another line|Verified 😀/);
    component.handleInput('\t');
    const expanded = component.render(120).join('\n');
    assert.match(expanded, /  ▾ Comments · 2\/100\n/);
    assert.match(
      expanded,
      /user.*2026-06-04 00:00 UTC[\s\S]*First line[\s\S]*Another line[\s\S]*agent.*2026-06-04 01:00 UTC[\s\S]*Verified 😀/,
    );
    component.handleInput('\t');
    assert.equal(component.render(120).join('\n'), details);
    component.handleInput('\t');
    component.handleInput('\r');
    component.handleInput('\r');
    assert.equal(
      component.render(120).join('\n'),
      details,
      'a newly opened detail starts collapsed',
    );
    component.handleInput('\r');
    component.handleInput('a');
    assert.match(component.render(120).join('\n'), /TSK-archived/);
    assert.doesNotMatch(component.render(120).join('\n'), /TSK-open/);
    component.handleInput('\r');
    assert.match(component.render(120).join('\n'), /▸ Comments · 2\/100/);
    assert.doesNotMatch(component.render(120).join('\n'), /First line|Verified 😀/);
    component.handleInput('\t');
    assert.match(
      component.render(120).join('\n'),
      /▾ Comments · 2\/100[\s\S]*First line[\s\S]*Verified 😀[\s\S]*archived.*comments/i,
    );
  });

  it('shows the newest comments and scrolls back through a full thread without terminal control codes', () => {
    const comments: Task['comments'] = Array.from({ length: 100 }, (_, index) => ({
      created: '2026-06-04T00:00:00.000Z',
      author: 'agent',
      text: `Body ${index + 1} unique\\n` + (index === 99 ? '\u001b[2J' : ''),
    }));
    const component = new TaskListComponent(
      [
        makeTask('TSK-full', 'Full history', {
          comments,
          notes: 'Pinned description',
          dependencies: [tasks[0].id],
        }),
        tasks[0],
      ],
      theme,
      () => {},
    );
    component.handleInput('\r');
    assert.match(component.render(120).join('\n'), /▸ Comments · 100\/100/);
    assert.doesNotMatch(component.render(120).join('\n'), /Body \d+ unique/);
    component.handleInput('\t');
    const pinned =
      /Pinned description[\s\S]*Dependencies[\s\S]*Created  2026-06-04 00:00 UTC[\s\S]*Updated  2026-06-04 00:00 UTC[\s\S]*▾ Comments · 100\/100/;
    assert.match(component.render(120).join('\n'), pinned);
    assert.match(component.render(120).join('\n'), /Body 100 unique/);
    assert.doesNotMatch(component.render(120).join('\n'), /\u001b\[2J/);
    assert.match(component.render(120).join('\n'), /already has 100 comments/);
    const read = new Set<string>();
    for (let i = 0; i < 350; i++) {
      const screen = component.render(120).join('\n');
      assert.match(screen, pinned);
      for (const match of screen.matchAll(/Body (\d+) unique/g)) read.add(match[1]);
      component.handleInput('\u001b[A');
    }
    assert.equal(read.size, 100, 'all 100 comments are reachable');
    assert.match(component.render(120).join('\n'), /Body 1 unique/);
    for (const width of [80, 30, 8, 1])
      assert.ok(component.render(width).every((line) => visibleWidth(line) <= width));
  });

  it('preserves same-task expansion and scroll during refresh without expanding a collapsed thread', () => {
    const comment = (number: number) => ({
      created: tasks[0].created,
      author: 'agent' as const,
      text: `Comment ${number} unique`,
    });
    const original = makeTask('TSK-thread', 'Thread', {
      notes: 'Metadata stays visible',
      comments: Array.from({ length: 20 }, (_, i) => comment(i + 1)),
    });
    const component = new TaskListComponent(
      [original, tasks[0]],
      theme,
      () => {},
      () => {},
      { viewportHeight: () => 24 },
    );
    const render = () => component.render(120).join('\n');
    component.handleInput('\r');
    component.handleInput('\t');
    assert.match(render(), /▾ Comments · 20\/100[\s\S]*Comment 20 unique/);
    for (let i = 0; i < 10; i++) {
      component.handleInput('\x1b[A');
      render();
    }
    const visible = [...render().matchAll(/Comment \d+ unique/g)].map((match) => match[0]);
    assert.ok(visible.length > 0);
    const appended = { ...original, comments: [...original.comments, comment(21)] };
    component.updateTasks([tasks[0], appended]);
    assert.match(render(), /Metadata stays visible[\s\S]*▾ Comments · 21\/100/);
    assert.deepEqual(
      [...render().matchAll(/Comment \d+ unique/g)].map((match) => match[0]),
      visible,
    );
    component.handleInput('\t');
    component.updateTasks([
      { ...appended, comments: [...appended.comments, comment(22)] },
      tasks[0],
    ]);
    assert.match(render(), /▸ Comments · 22\/100/);
    assert.doesNotMatch(render(), /Comment \d+ unique/);
    component.handleInput('\t');
    assert.match(render(), /Comment 22 unique/);
    component.handleInput('\r');
    component.handleInput('\x1b[B');
    component.handleInput('\r');
    assert.match(render(), /First task[\s\S]*▸ Comments · 0\/100/);
  });

  it('keeps history, comment actions and the composer disclosure visible after terminal resize', async () => {
    let height = 22;
    const commentText = (index: number) => `History ${index + 1} unique`;
    const long = makeTask('TSK-long', 'Long task', {
      notes: Array.from({ length: 50 }, (_, index) => `Description line ${index + 1}`).join('\n'),
      comments: Array.from({ length: 20 }, (_, index) => ({
        created: tasks[0].created,
        author: 'user',
        text: commentText(index),
      })),
    });
    let calls = 0;
    const outcome = Promise.withResolvers<Task[]>();
    const component = new TaskListComponent(
      [long],
      theme,
      () => {},
      () => {},
      {
        ...commentOptions({
          inputNotice: () =>
            'Input translation is on. Submitting sends comment text to the translation provider.',
          publish: () => {
            calls++;
            return outcome.promise;
          },
        }),
        viewportHeight: () => height,
      },
    );
    component.focused = true;
    const render = () => {
      const lines = component.render(80);
      assert.ok(lines.length <= height, `rendered ${lines.length} rows for ${height} available`);
      return lines.join('\n');
    };
    component.handleInput('\r');
    assert.match(render(), /Description line 1[\s\S]*Updated[\s\S]*▸ Comments · 20\/100/);
    assert.doesNotMatch(render(), /History \d+ unique/);
    for (let index = 0; index < 60; index++) {
      component.handleInput('\u001b[B');
      render();
    }
    assert.match(render(), /Description line 50[\s\S]*▸ Comments · 20\/100/);
    component.handleInput('\t');
    assert.match(render(), /▾ Comments · 20\/100[\s\S]*History 20 unique[\s\S]*c to add a comment/);
    const metadata = render().split('▾ Comments')[0];
    for (let index = 0; index < 60; index++) {
      component.handleInput('\u001b[A');
      render();
    }
    assert.match(render(), /▾ Comments · 20\/100[\s\S]*History 1 unique/);
    assert.equal(
      render().split('▾ Comments')[0],
      metadata,
      'thread scrolling does not move the metadata window',
    );
    height = 18;
    assert.match(render(), /c to add a comment[\s\S]*return/);
    component.handleInput('c');
    for (let index = 0; index < 16; index++) {
      component.handleInput(`Draft line ${index + 1}`);
      if (index < 15) component.handleInput('\n');
    }
    assert.match(
      render(),
      /Input translation is on[\s\S]*Draft line 16[\s\S]*characters[\s\S]*Esc cancels/,
    );
    height = 5;
    assert.match(render(), /Resize terminal/);
    component.handleInput('\r');
    assert.equal(calls, 0, 'no immutable submission when its disclosure cannot fit');
    height = 18;
    assert.match(render(), /Draft line 16[\s\S]*Esc cancels/);
    component.handleInput('\r');
    assert.equal(calls, 1);
    assert.match(render(), /Posting comment[\s\S]*Esc cancels/);
    outcome.reject(new Error('Could not post'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(render(), /Comment not posted: Could not post/);
  });

  it('can still reveal the latest comment in a very short dock and offers collapsed metadata reading', () => {
    const task = makeTask('TSK-short', 'Short detail', {
      notes: 'First detail line\nSecond detail line\nThird detail line',
      comments: Array.from({ length: 3 }, (_, i) => ({
        created: tasks[0].created,
        author: 'user',
        text: `Comment ${i + 1} — fixture`,
      })),
    });
    let height = 11;
    const component = new TaskListComponent(
      [task],
      theme,
      () => {},
      () => {},
      { viewportHeight: () => height },
    );
    component.handleInput('\r');
    const collapsed = component.render(62).join('\n');
    assert.match(collapsed, /First detail line[\s\S]*▸ Comments · 3\/100/);
    component.handleInput('\t');
    const expanded = component.render(62);
    assert.ok(expanded.length <= 11);
    assert.match(
      expanded.join('\n'),
      /Updated[\s\S]*▾ Comments · 3\/100[\s\S]*Comment 3 — fixture[\s\S]*Tab to collapse for details[\s\S]*Esc/,
    );
    height = 10;
    assert.match(
      component.render(62).join('\n'),
      /▾ Comments · 3\/100[\s\S]*Comment 3 — fixture[\s\S]*↑\/↓ scroll[\s\S]*Esc/,
    );
    height = 11;
    component.handleInput('\t');
    assert.equal(component.render(62).join('\n'), collapsed);
  });

  it('keeps a compact progress and cancellation hint if a pending post is resized to one dock row', async () => {
    let height = 22;
    const pending = Promise.withResolvers<Task[]>();
    let signal: AbortSignal | undefined;
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      {
        ...commentOptions({
          publish: (_id, _text, value, progress) => {
            signal = value;
            progress('Translating comment into English…');
            return pending.promise;
          },
        }),
        viewportHeight: () => height,
      },
    );
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput('Draft');
    component.render(80);
    component.handleInput('\r');
    assert.ok(signal && !signal.aborted);
    height = 1;
    const output = component.render(16);
    assert.equal(output.length, 1);
    assert.match(output[0], /Esc/);
    assert.match(output[0], /Posting/);
    component.handleInput('\x1b');
    assert.ok(signal.aborted);
    pending.reject(new Error('Cancelled'));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('requires a current rendered disclosure before a batched or stale-layout submission', async () => {
    let height = 22;
    let enabled = true;
    const posted: string[] = [];
    const notice =
      'Input translation is on. Submitting sends comment text to the translation provider.';
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      {
        ...commentOptions({
          inputNotice: () => (enabled ? notice : undefined),
          publish: async (_id, text) => {
            posted.push(text);
            return tasks;
          },
        }),
        viewportHeight: () => height,
      },
    );
    component.focused = true;
    // Pi can dispatch these keys in one input burst before the next render.
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput('Original draft');
    component.handleInput('\r');
    assert.deepEqual(posted, [], 'the notice has not rendered yet');
    assert.match(component.render(80).join('\n'), /Input translation is on/);
    height = 5;
    component.handleInput('\r');
    assert.deepEqual(posted, [], 'the last rendered notice no longer fits the terminal');
    assert.match(component.render(80).join('\n'), /Resize terminal/);
    height = 22;
    assert.match(component.render(80).join('\n'), /Original draft/);
    enabled = false;
    component.handleInput('\r');
    assert.deepEqual(posted, [], 'do not silently switch to an untranslated post');
    assert.doesNotMatch(component.render(80).join('\n'), /Input translation is on/);
    enabled = true;
    component.handleInput('\r');
    assert.deepEqual(posted, [], 'do not disclose text under an obsolete off-state render');
    assert.match(component.render(80).join('\n'), /Input translation is on/);
    component.handleInput('\r');
    assert.deepEqual(posted, ['Original draft'], 'one informed submission posts exactly once');
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('retains a cancelled inline draft when a temporary overlay takes focus', async () => {
    const terminal = { rows: 24, columns: 80, hideCursor() {} } as Terminal;
    const tui = new TuiMainScreen(terminal);
    tui.requestRender = () => {};
    const pending = Promise.withResolvers<Task[]>();
    let signal: AbortSignal | undefined;
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      {
        comments: {
          tui,
          keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
          publisher: {
            prepare: () => ({
              notice: undefined,
              publish: (_id, _text, value) => {
                signal = value;
                return pending.promise;
              },
            }),
          },
        },
      },
    );
    tui.addChild(component);
    tui.setFocus(component);
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput('Original pending draft');
    component.render(80);
    component.handleInput('\r');
    assert.ok(signal && !signal.aborted);
    tui.setFocus(component); // Pi can refocus the same view in one stack.
    await Promise.resolve();
    assert.equal(signal.aborted, false);
    const other = tui.showOverlay({ render: () => ['Approval dialog'], invalidate() {} });
    assert.ok(other.isFocused());
    assert.equal(component.focused, false);
    await Promise.resolve();
    assert.equal(signal.aborted, true);
    pending.reject(new Error('Cancelled'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(other.isFocused());
    other.hide();
    assert.strictEqual(tui.getFocusedComponent(), component);
    assert.match(
      component.render(80).join('\n'),
      /Original pending draft[\s\S]*cancelled. Draft kept/,
    );
    component.dispose();
    tui.removeChild(component);
  });

  it('binds an interactive draft to its original task through reordering and submits exactly once', async () => {
    const posted = Promise.withResolvers<Task[]>();
    const calls: { id: string; text: string; signal: AbortSignal }[] = [];
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      commentOptions({
        publish: (id, text, signal) => {
          calls.push({ id, text, signal });
          return posted.promise;
        },
      }),
    );
    component.handleInput('\r');
    assert.match(component.render(120).join('\n'), /c to add a comment/);
    component.handleInput('c');
    component.focused = true;
    component.handleInput('  Ready for verification  ');
    assert.match(component.render(120).join('\n'), /Ready for verification/);
    component.updateTasks([tasks[2], tasks[1], tasks[0]]);
    component.render(120);
    component.handleInput('\r');
    component.handleInput('\r');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, tasks[0].id);
    assert.equal(calls[0].text, '  Ready for verification  ');
    assert.match(component.render(120).join('\n'), /Posting comment/);
    const comments: Task['comments'] = [
      { created: tasks[0].created, author: 'user', text: calls[0].text },
    ];
    posted.resolve([tasks[2], tasks[1], { ...tasks[0], comments }]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(
      component.render(120).join('\n'),
      /▾ Comments · 1\/100[\s\S]*Ready for verification/,
    );
    assert.doesNotMatch(component.render(120).join('\n'), /Posting comment/);
  });

  it('opens the composer from either thread state and restores that exact view on draft cancellation', () => {
    const task = makeTask('TSK-thread', 'Thread', {
      comments: Array.from({ length: 12 }, (_, i) => ({
        created: tasks[0].created,
        author: 'agent',
        text: `Prior ${i + 1}`,
      })),
    });
    const component = new TaskListComponent(
      [task],
      theme,
      () => {},
      () => {},
      commentOptions({
        publish: async () => {
          throw new Error('Unexpected write');
        },
      }),
    );
    component.handleInput('\r');
    const collapsed = component.render(120);
    assert.ok(collapsed.includes('  ▸ Comments · 12/100'));
    component.handleInput('c');
    component.handleInput('\t');
    assert.match(component.render(120).join('\n'), /Comment on TSK-thread/);
    component.handleInput('\x1b');
    assert.deepEqual(component.render(120), collapsed);
    component.handleInput('\t');
    component.render(120);
    for (let i = 0; i < 7; i++) {
      component.handleInput('\x1b[A');
      component.render(120);
    }
    const expanded = component.render(120);
    assert.ok(expanded.includes('  ▾ Comments · 12/100'));
    component.handleInput('c');
    component.handleInput('\t');
    component.handleInput('Draft text');
    assert.match(component.render(120).join('\n'), /Comment on TSK-thread[\s\S]*Draft text/);
    component.handleInput('\x1b');
    assert.deepEqual(
      component.render(120),
      expanded,
      'cancelling does not reset the thread scroll position',
    );
  });

  it('keeps control characters out of the composer display without rewriting the immutable draft', async () => {
    const raw = 'First\u0000Second';
    const posted: string[] = [];
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      commentOptions({
        publish: async (_id, text) => {
          posted.push(text);
          return tasks;
        },
      }),
    );
    component.finishLoading(tasks, { id: tasks[0].id, title: tasks[0].title, text: raw });
    component.focused = true;
    const screen = component.render(120).join('\n');
    assert.doesNotMatch(screen, /\u0000/);
    assert.match(screen, /FirstSecond/);
    component.handleInput('\r');
    assert.deepEqual(posted, [raw]);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('keeps Ctrl+J as a newline instead of posting a partial immutable comment in legacy terminals', async () => {
    const posted: string[] = [];
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      commentOptions({
        publish: async (_id, text) => {
          posted.push(text);
          return tasks;
        },
      }),
    );
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput('First line');
    component.render(120);
    component.handleInput('\n');
    assert.deepEqual(posted, []);
    component.handleInput('Second line');
    component.handleInput('\r');
    assert.deepEqual(posted, ['First line\nSecond line']);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('keeps Shift+Enter and Ctrl+J as newlines in Kitty keyboards and submits on explicit Enter', async () => {
    const previous = isKittyProtocolActive();
    setKittyProtocolActive(true);
    try {
      const posted: string[] = [];
      const component = new TaskListComponent(
        tasks,
        theme,
        () => {},
        () => {},
        commentOptions({
          publish: async (_id, text) => {
            posted.push(text);
            return tasks;
          },
        }),
      );
      component.handleInput('\u001b[13u');
      component.handleInput('c');
      component.handleInput('First');
      component.render(120);
      component.handleInput('\u001b[13;2u');
      component.handleInput('Second');
      component.handleInput('\u001b[106;5u');
      component.handleInput('Third');
      assert.deepEqual(posted, []);
      component.handleInput('\u001b[13u');
      assert.deepEqual(posted, ['First\nSecond\nThird']);
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      setKittyProtocolActive(previous);
    }
  });

  it('keeps the draft after a post error or cancellation and never redirects it to a refreshed selection', async () => {
    const attempts: {
      id: string;
      text: string;
      signal: AbortSignal;
      response: ReturnType<typeof Promise.withResolvers<Task[]>>;
    }[] = [];
    const component = new TaskListComponent(
      tasks,
      theme,
      () => {},
      () => {},
      commentOptions({
        publish: (id, text, signal) => {
          const response = Promise.withResolvers<Task[]>();
          attempts.push({ id, text, signal, response });
          return response.promise;
        },
      }),
    );
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput('Draft for first task');
    component.render(120);
    component.handleInput('\r');
    attempts[0].response.reject(new Error('Unable to save'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    let output = component.render(120).join('\n');
    assert.match(output, /Draft for first task[\s\S]*Comment not posted: Unable to save/);
    component.handleInput('\r');
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].text, attempts[0].text);
    component.handleInput('\u001b');
    assert.ok(attempts[1].signal.aborted);
    attempts[1].response.reject(new Error('Cancelled'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.match(
      component.render(120).join('\n'),
      /Draft for first task[\s\S]*cancelled. Draft kept/,
    );
    component.updateTasks(tasks.slice(1));
    component.render(120);
    component.handleInput('\r');
    assert.equal(attempts.length, 2);
    assert.match(component.render(120).join('\n'), /original task is no longer available/);
    component.handleInput('\u001b');
    assert.doesNotMatch(component.render(120).join('\n'), /Draft for first task/);
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput(' ');
    component.render(120);
    component.handleInput('\r');
    assert.equal(attempts.length, 2, 'blank drafts do not start a write');
    component.handleInput('\u001b');
    assert.equal(attempts.length, 2);
  });

  it('does not offer a composer on archived or full tasks and cancels pending work on disposal', async () => {
    const comment = { created: tasks[0].created, author: 'user' as const, text: 'Full' };
    const full = makeTask('TSK-full', 'Full', {
      comments: Array.from({ length: 100 }, () => comment),
    });
    const archived = makeTask('TSK-archived', 'Archived', { status: 'archived' });
    let signal: AbortSignal | undefined;
    const result = Promise.withResolvers<Task[]>();
    const component = new TaskListComponent(
      [full, tasks[0], archived],
      theme,
      () => {},
      () => {},
      commentOptions({
        publish: (_id, _text, currentSignal) => {
          signal = currentSignal;
          return result.promise;
        },
      }),
    );
    component.handleInput('\r');
    component.handleInput('c');
    assert.doesNotMatch(component.render(120).join('\n'), /add a comment|Comment on/i);
    component.handleInput('\r');
    component.handleInput('a');
    component.handleInput('\r');
    component.handleInput('c');
    assert.doesNotMatch(component.render(120).join('\n'), /add a comment|Comment on/i);
    component.handleInput('\r');
    component.handleInput('a');
    component.handleInput('\u001b[B');
    component.handleInput('\r');
    component.handleInput('c');
    component.handleInput('Hello');
    component.render(120);
    component.handleInput('\r');
    assert.ok(signal && !signal.aborted);
    component.dispose();
    assert.ok(signal.aborted);
    result.reject(new Error('Closed'));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('omits empty description and dependency sections in details', () => {
    const component = new TaskListComponent(tasks, theme, () => {});

    component.handleInput('\r');

    const lines = component.render(120);
    assert.equal(lines[1], `${'─'.repeat(3)} TSK-11111111 ${'─'.repeat(103)}`);
    assert.equal(
      lines.some((line) => line.includes('Description')),
      false,
    );
    assert.equal(
      lines.some((line) => line.includes('Dependencies')),
      false,
    );
    assert.ok(lines.includes('  ▸ Comments · 0/100'));
    assert.doesNotMatch(lines.join('\n'), /No comments yet/);
    component.handleInput('\t');
    assert.match(component.render(120).join('\n'), /▾ Comments · 0\/100[\s\S]*No comments yet/);
  });

  it('colors detail labels as muted', () => {
    const component = new TaskListComponent([tasks[1]], labeledTheme, () => {});

    component.handleInput('\r');

    const lines = component.render(160);
    assert(lines.includes('  <muted>Description</muted>'));
    assert(lines.includes('  <muted>Dependencies</muted>'));
    assert(lines.includes('  <muted>Created</muted>  2026-06-04 00:00 UTC'));
    assert(lines.includes('  <muted>Updated</muted>  2026-06-04 00:00 UTC'));
  });

  it('wraps long descriptions without truncating them', () => {
    const description = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.';
    const component = new TaskListComponent(
      [makeTask('TSK-44444444', 'Long task', { notes: description })],
      theme,
      () => {},
    );

    component.handleInput('\r');

    const descriptionLines = sectionLines(component.render(38), '  Description');
    assert(descriptionLines.length > 1);
    assert.equal(
      descriptionLines.some((line) => line.includes('…')),
      false,
    );
    assert.equal(descriptionLines.map((line) => line.trim()).join(' '), description);
  });

  it('returns from task details to the list with space', () => {
    const component = new TaskListComponent(tasks, theme, () => {});

    component.handleInput('\r');
    component.handleInput(' ');

    assert.deepEqual(taskRows(component), [
      '› □ TSK-11111111 ●○○ First task',
      '  □ TSK-22222222 ●○○ Second task  ◂2',
      '  □ TSK-33333333 ●○○ Third task',
    ]);
  });
});

function commentOptions(
  publisher: Pick<PreparedCommentPost, 'publish'> & { inputNotice?: () => string | undefined },
) {
  return {
    comments: {
      tui: { terminal: { rows: 36 }, requestRender() {} } as unknown as TUI,
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
      publisher: {
        prepare: () => ({ notice: publisher.inputNotice?.(), publish: publisher.publish }),
      },
    },
  };
}

function taskRows(component: TaskListComponent): string[] {
  return component.render(120).filter((line) => line.includes('TSK-'));
}

function sectionLines(lines: string[], heading: string): string[] {
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1);

  const result: string[] = [];
  for (let index = start + 1; index < lines.length; index++) {
    if (lines[index] === '') break;
    result.push(lines[index]);
  }
  return result;
}

function makeTask(id: string, title: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title,
    status: 'todo',
    priority: 'medium',
    notes: '',
    dependencies: [],
    comments: [],
    created: '2026-06-04T00:00:00.000Z',
    updated: '2026-06-04T00:00:00.000Z',
    ...overrides,
  };
}
