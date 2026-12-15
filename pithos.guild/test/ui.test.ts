import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import {
  createGuildPanel,
  phaseMarker,
  SPINNER_FRAMES,
  spinnerFrame,
  renderGuildCall,
  renderGuildLifecycleMessage,
  renderGuildResult,
} from '../src/ui';

initTheme();

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
} as any;

it('labels completed TDD handovers as phase reports rather than accepted behavior', () => {
  for (const phase of ['red', 'green']) {
    const rendered = renderGuildResult(
      {
        content: [{ type: 'text', text: 'Phase observation' }],
        details: {
          role: 'coder',
          profile: 'general',
          status: 'completed',
          taskOutcome: 'succeeded',
          practices: [{ id: 'tdd', policy: 'required', phase }],
        },
      },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(rendered, new RegExp(`${phase.toUpperCase()} phase reported`));
    assert.doesNotMatch(rendered, /✓ Completed/);
  }
});

describe('Guild visual presentation', () => {
  it('renders canonical queued and running entries distinctly with balanced half-row edges', () => {
    const backgrounds: string[] = [];
    const panelTheme = {
      name: 'auric-light',
      fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
      bg: (color: string, text: string) => {
        backgrounds.push(color);
        return text;
      },
      bold: (_text: string) => {
        throw new Error('the aggregate dashboard should not request bold text');
      },
      getBgAnsi: () => '\u001b[48;2;223;236;243m',
      getColorMode: () => 'truecolor',
    } as any;
    const panel = createGuildPanel(
      [
        'Guild · 2 active',
        '⏳ architect/dotnet · queued · 5s · 2 turns',
        '⏳ coder/angular · running · 49m 38s',
      ],
      panelTheme,
    );

    const lines = panel.render(400);
    const rendered = lines.join('\n');
    assert.equal(lines.length, 5);
    assert.match(lines[0] ?? '', /^\u001b\[38;2;233;221;242m▄+/);
    assert.match(
      lines[1] ?? '',
      /^\u001b\[48;2;233;221;242m <accent>Guild<\/accent><muted> · 2 active<\/muted>/,
    );
    assert.match(
      lines[2] ?? '',
      /^\u001b\[48;2;233;221;242m <muted>○<\/muted> <accent>architect\/dotnet<\/accent><dim> · queued · 5s · 2 turns<\/dim>/,
    );
    assert.match(
      lines[3] ?? '',
      /^\u001b\[48;2;233;221;242m <warning>●<\/warning> <accent>coder\/angular<\/accent><dim> · running · 49m 38s<\/dim>/,
    );
    assert.match(lines[4] ?? '', /^\u001b\[38;2;233;221;242m▀+/);
    assert.deepEqual(backgrounds, []);
    assert.doesNotMatch(
      rendered,
      /Design order cancellation|openai-codex|read, grep|built-in|read only/,
    );
  });

  // Selection behavior: identity-only inversion, queued/running dots,
  // unselected rows, clipped widths, and navigation release (inline tests).
  it('inverts only the selected dot and identity instead of adding a pointer', () => {
    const rows = [
      'Guild · 2 active',
      '⏳ explorer/typescript · running · 5s · Inspect sources',
      '⏳ reviewer/general · queued · 0s · Review sources',
    ];
    for (const selected of [0, 1]) {
      const lines = createGuildPanel(rows, theme, undefined, undefined, selected).render(100);
      const identity = selected === 0 ? '● explorer/typescript' : '○ reviewer/general';
      const metadata =
        selected === 0 ? 'running · 5s · Inspect sources' : 'queued · 0s · Review sources';
      assert.ok(lines[selected + 2].includes(` \x1b[7m${identity}\x1b[27m · ${metadata}`));
      assert.doesNotMatch(lines[3 - selected], /\x1b\[7m/);
      assert.doesNotMatch(lines.join('\n'), /›/);
      assert.ok(lines.every((line) => visibleWidth(line) === 100));
    }
    assert.doesNotMatch(createGuildPanel(rows, theme).render(100).join('\n'), /\x1b\[7m|›/);
  });

  it('closes selected styling when narrow widths clip the identity or Unicode preview', () => {
    const rows = ['Guild · 1 active', '⏳ explorer/typescript · running · Inspect 中文🧪'];
    const panel = createGuildPanel(rows, theme, undefined, undefined, 0);
    for (const width of [1, 2, 4, 5, 10, 20, 22, 25, 40, 80]) {
      const lines = panel.render(width);
      assert.ok(lines.every((line) => visibleWidth(line) === width));
      let inverted = false;
      for (const match of lines[2].matchAll(/\x1b\[(\d+)m/g)) {
        if (match[1] === '7') inverted = true;
        if (match[1] === '27' || match[1] === '0') inverted = false;
      }
      assert.equal(inverted, false, `selection must close at ${width} columns`);
      assert.doesNotMatch(lines.join('\n'), /›/);
    }
  });

  it('uses a dedicated Guild background for dark themes', () => {
    const panelTheme = {
      name: 'auric-dark',
      fg: (_color: string, text: string) => text,
      bg: () => {
        throw new Error('the Guild panel should not use a standard theme background');
      },
      getBgAnsi: () => '\u001b[48;2;30;30;36m',
      getColorMode: () => 'truecolor',
    } as any;

    const lines = createGuildPanel(['Guild · 1 active', '⏳ csharp-coder · 3s'], panelTheme).render(
      80,
    );
    assert.match(lines[0] ?? '', /^\u001b\[38;2;45;37;56m▄+/);
    assert.match(lines[1] ?? '', /^\u001b\[48;2;45;37;56m Guild · 1 active/);
    assert.match(lines[2] ?? '', /^\u001b\[48;2;45;37;56m ● csharp-coder · 3s/);
    assert.match(lines[3] ?? '', /^\u001b\[38;2;45;37;56m▀+/);
  });

  it('renders a fancy, width-capped lifecycle card with real Markdown', () => {
    const details = {
      runId: 'guild-command-123',
      initiatedBy: 'user',
      role: 'architect',
      profile: 'dotnet',
      source: 'package',
      task: 'Explore the repository and report any .NET artifacts',
      inheritedModel: 'openai-codex/gpt-5.6-sol',
      thinkingLevel: 'xhigh',
      elapsedMs: 40_800,
      usage: { turns: 4, cost: 0.1121 },
      status: 'completed',
      output: '### Summary\n\nI found **no actual .NET artifacts**.',
    };

    const lines = renderGuildLifecycleMessage(
      { content: 'lifecycle', details },
      { expanded: false },
      theme,
    ).render(180);
    const rendered = lines.join('\n');

    assert.ok(lines.every((line) => visibleWidth(line) <= 110));
    assert.match(rendered, /╭─.*Guild Relay.*\[✓ Completed\].*─╮/);
    assert.match(rendered, /architect\/dotnet.*package.*read-only/i);
    assert.match(rendered, /Request.*Explore the repository/);
    assert.doesNotMatch(rendered, /USER|MISSION|dotnet-architect|built-in/i);
    assert.match(rendered, /REPORT/);
    assert.match(rendered, /Summary/);
    assert.match(rendered, /no actual \.NET artifacts/);
    assert.match(rendered, /expand report/);
    assert.doesNotMatch(rendered, /###|\*\*|◇|◆/);
  });

  it('labels reviewer handovers as read-only review', () => {
    const rendered = renderGuildLifecycleMessage(
      {
        content: 'lifecycle',
        details: {
          role: 'reviewer',
          profile: 'general',
          source: 'package',
          status: 'completed',
          task: 'Review the current change',
          output: 'No findings.',
        },
      },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');

    assert.match(rendered, /reviewer\/general.*package.*read-only review/i);
    assert.doesNotMatch(rendered, /code-reviewer/i);
    assert.doesNotMatch(rendered, /write enabled/i);
  });

  it('shows canonical queued and running phases in lifecycle and result presentations', () => {
    const base = {
      role: 'explorer',
      profile: 'general',
      source: 'package',
      task: 'Inspect repository facts',
    };
    const queuedLifecycle = renderGuildLifecycleMessage(
      { content: 'lifecycle', details: { ...base, status: 'started', phase: 'queued' } },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(queuedLifecycle, /\[○ Queued\]/);
    assert.match(queuedLifecycle, /explorer\/general.*package.*read-only/i);

    const runningLifecycle = renderGuildLifecycleMessage(
      { content: 'lifecycle', details: { ...base, status: 'started', phase: 'running' } },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(runningLifecycle, /\[● Running\]/);

    const queuedResult = renderGuildResult(
      { details: { ...base, status: 'queued', phase: 'queued' } },
      { expanded: false, isPartial: true },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(queuedResult, /○ Queued.*explorer\/general/);
    assert.match(queuedResult, /package.*READ-ONLY/i);

    const runningResult = renderGuildResult(
      { details: { ...base, status: 'running', phase: 'running' } },
      { expanded: false, isPartial: true },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(runningResult, /● Running.*explorer\/general/);
  });

  it('uses compact framed treatments for failed and cancelled handovers', () => {
    const base = {
      runId: 'guild-command-123',
      initiatedBy: 'user',
      role: 'coder',
      profile: 'dotnet',
      source: 'package',
      task: 'Implement validation',
      elapsedMs: 2500,
    };
    const failed = renderGuildLifecycleMessage(
      { content: 'lifecycle', details: { ...base, status: 'failed', error: 'Provider failed' } },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(failed, /\[✗ Failed\]/);
    assert.match(failed, /DIAGNOSTICS/);
    assert.match(failed, /Provider failed/);

    const cancelled = renderGuildLifecycleMessage(
      { content: 'lifecycle', details: { ...base, status: 'cancelled' } },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(cancelled, /\[■ Cancelled\]/);
    assert.match(cancelled, /Request.*Implement validation/);
    assert.ok(cancelled.split('\n').length <= 5);
  });

  it('uses color and spacing instead of bold direct-handover chrome', () => {
    const lightweightTheme = {
      ...theme,
      bold: (_text: string) => {
        throw new Error('direct handover chrome should not request bold text');
      },
    } as any;
    const details = {
      status: 'completed',
      role: 'architect',
      profile: 'typescript',
      source: 'package',
      task: 'Inspect repository',
      elapsedMs: 1000,
      output: 'Inspection complete.',
    };

    assert.doesNotThrow(() =>
      renderGuildLifecycleMessage(
        { content: 'lifecycle', details },
        { expanded: false },
        lightweightTheme,
      ).render(90),
    );
  });

  it('renders legacy persisted identities and calls as compatibility fallbacks', () => {
    const legacyDetails = {
      member: 'dotnet-architect',
      memberSource: 'builtin',
      role: 'architect',
    };
    const lifecycle = renderGuildLifecycleMessage(
      { content: 'persisted lifecycle', details: legacyDetails },
      { expanded: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(lifecycle, /dotnet-architect.*built-in.*read-only/i);

    const result = renderGuildResult(
      { details: legacyDetails },
      { expanded: false, isPartial: false },
      theme,
    )
      .render(100)
      .join('\n');
    assert.match(result, /Completed.*dotnet-architect/i);
    assert.match(result, /built-in.*READ-ONLY/i);

    const call = renderGuildCall({ member: 'dotnet-architect', task: 'Resume history' }, theme)
      .render(100)
      .join('\n');
    assert.match(call, /Guild.*dotnet-architect/);
    assert.match(call, /Resume history/);
  });

  it('renders canonical calls and expandable completion cards without legacy member fields', () => {
    const call = renderGuildCall(
      {
        role: 'coder',
        profile: 'dotnet',
        task: 'Implement order validation',
      },
      theme,
    );
    const renderedCall = call.render(100).join('\n');
    assert.match(renderedCall, /✦ Guild.*coder\/dotnet.*package.*write-enabled/i);
    assert.match(renderedCall, /Implement order validation/);
    assert.doesNotMatch(renderedCall, /csharp-coder|selecting/);

    const details = {
      status: 'completed',
      phase: 'running',
      role: 'coder',
      profile: 'dotnet',
      source: 'package',
      tools: ['read', 'edit', 'bash'],
      inheritedModel: 'openai-codex/gpt-5.6-sol',
      thinkingLevel: 'xhigh',
      elapsedMs: 2500,
      usage: { turns: 2, cost: 0.01 },
      output: '## Status\nCompleted successfully.',
    };
    const result = renderGuildResult(
      { content: [{ type: 'text', text: details.output }], details },
      { expanded: true, isPartial: false },
      theme,
    );
    const rendered = result.render(100).join('\n');
    assert.match(rendered, /✓ Completed.*coder\/dotnet/);
    assert.match(rendered, /package.*WRITE-ENABLED/i);
    assert.match(rendered, /2 turns/);
    assert.match(rendered, /Completed successfully/);
    assert.doesNotMatch(rendered, /csharp-coder/);
  });
});

it('shows blocked warning and only selected skill IDs, preserving historical v1 display', () => {
  const details = {
    status: 'completed',
    taskOutcome: 'blocked',
    role: 'coder',
    profile: 'general',
    output: 'Missing red',
    selectedSkills: [
      { id: 'tdd', source: 'package', path: 'secret/path', bytes: 42, sha256: 'privatehash' },
    ],
  };
  const tool = renderGuildResult({ details }, { expanded: true }, theme).render(100).join('\n');
  const direct = renderGuildLifecycleMessage({ details }, { expanded: true }, theme)
    .render(100)
    .join('\n');
  for (const text of [tool, direct]) {
    assert.match(text, /Blocked/);
    assert.match(text, /tdd/);
    assert.doesNotMatch(text, /secret\/path|privatehash|✓ Completed/);
  }
  const historical = renderGuildResult(
    {
      details: {
        status: 'completed',
        member: 'dotnet-architect',
        memberSource: 'builtin',
        output: 'Legacy',
      },
    },
    {},
    theme,
  )
    .render(100)
    .join('\n');
  assert.match(historical, /✓ Completed.*dotnet-architect/);
  assert.doesNotMatch(historical, /Blocked|tdd/);
});

it('renders cancelled tool results distinctly even when Pi marks the tool result as an error', () => {
  const rendered = renderGuildResult(
    {
      content: [{ type: 'text', text: 'Stopped' }],
      details: { status: 'cancelled', role: 'coder', profile: 'general', usageKnown: false },
    },
    {},
    theme,
    { isError: true },
  )
    .render(100)
    .join('\n');
  assert.match(rendered, /■ Cancelled/);
  assert.match(rendered, /usage unknown/);
  assert.doesNotMatch(rendered, /Completed|Failed/);
});

it('keeps compact edges and an inline selection hint while fullscreen dashboard clicks use run IDs', () => {
  const clicked: string[] = [];
  const panel = createGuildPanel(
    ['Guild · 2 active', '⏳ coder/typescript · running · 1s', '⏳ coder/typescript · queued · 0s'],
    { ...theme, name: 'dark' },
    { runIds: ['first', 'second'], inspect: (id) => clicked.push(id) },
  );
  const lines = panel.render(80);
  assert.equal(lines.length, 5);
  assert.match(lines[1], /↑ select · → expand/);
  assert.deepEqual(panel.handleMouse!({ type: 'click', button: 'left', y: 3 } as any), {
    handled: true,
    render: false,
  });
  assert.deepEqual(clicked, ['second']);
  assert.equal(panel.handleMouse!({ type: 'wheel', button: 'none', y: 2 } as any), undefined);
});

it('shows code-comments receipts by ID only in tool and direct results', () => {
  const details = {
    status: 'completed',
    taskOutcome: 'succeeded',
    role: 'coder',
    profile: 'typescript',
    output: 'Done',
    selectedSkills: [
      { id: 'tdd', source: 'package', path: 'private/tdd', bytes: 12, sha256: 'privatehash' },
      {
        id: 'code-comments',
        source: 'package',
        path: 'private/comments',
        bytes: 34,
        sha256: 'privatehash',
      },
      { id: 'unrecognized', source: 'package' },
    ],
  };
  for (const expanded of [false, true]) {
    const tool = renderGuildResult({ details }, { expanded }, theme).render(120).join('\n');
    const direct = renderGuildLifecycleMessage({ details }, { expanded }, theme)
      .render(120)
      .join('\n');
    for (const text of [tool, direct]) {
      assert.match(text, /tdd, code-comments/);
      assert.doesNotMatch(text, /private\/|privatehash|unrecognized/);
    }
  }
});

describe('Guild panel phase markers', () => {
  const tagged = {
    fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    inverse: (text: string) => `[${text}]`,
  } as any;
  const rows = [
    'Guild · 4 occupied · 1 queued · 1 waiting · 1 stopping',
    '• reviewer/typescript • running #1 • 1m 53s • 22 turns',
    '• reviewer/typescript • queued #2 • 1m 53s • 0 turns',
    '• coder/dotnet • waiting #3 • 4s • 2 turns',
    '• writer/general • stopping #4 • 9s • 3 turns',
  ];

  it('gives each tracker phase its own marker and spins running rows when a frame is supplied', () => {
    const lines = createGuildPanel(rows, tagged, undefined, undefined, undefined, '⠙').render(200);
    assert.match(
      lines[2] ?? '',
      /<warning>⠙<\/warning> <accent>reviewer\/typescript<\/accent><dim> • running #1 • 1m 53s • 22 turns<\/dim>/,
    );
    assert.match(
      lines[3] ?? '',
      /<muted>○<\/muted> <accent>reviewer\/typescript<\/accent><dim> • queued #2/,
    );
    assert.match(
      lines[4] ?? '',
      /<accent>◐<\/accent> <accent>coder\/dotnet<\/accent><dim> • waiting #3/,
    );
    assert.match(
      lines[5] ?? '',
      /<dim>◌<\/dim> <accent>writer\/general<\/accent><dim> • stopping #4/,
    );
  });

  it('shows a static dot for running rows without a frame and keeps the marker inside selection', () => {
    const still = createGuildPanel(rows, tagged).render(200);
    assert.match(still[2] ?? '', /<warning>●<\/warning> <accent>reviewer\/typescript/);
    const selected = createGuildPanel(rows, tagged, undefined, undefined, 1, '⠙').render(200);
    assert.match(
      selected[3] ?? '',
      /\[<accent>○ reviewer\/typescript<\/accent>\]<dim> • queued #2/,
    );
    assert.doesNotMatch(selected[2] ?? '', /\[<accent>/);
  });

  it('falls back to a neutral bullet for unknown phases and keeps legacy rows without a phase as running', () => {
    assert.deepEqual(phaseMarker('mystery'), { glyph: '•', color: 'accent' });
    const legacy = createGuildPanel(
      ['Guild · 1 active', '⏳ csharp-coder · 3s'],
      tagged,
      undefined,
      undefined,
      undefined,
      '⠼',
    ).render(100);
    assert.match(
      legacy[2] ?? '',
      /<warning>⠼<\/warning> <accent>csharp-coder<\/accent><dim> · 3s<\/dim>/,
    );
  });

  it("cycles pi's loader frames every 80ms, identically for every caller", () => {
    assert.equal(SPINNER_FRAMES.length, 10);
    assert.equal(spinnerFrame(0), '⠋');
    assert.equal(spinnerFrame(79), '⠋');
    assert.equal(spinnerFrame(80), '⠙');
    assert.equal(spinnerFrame(800), '⠋');
  });
});

describe('Guild panel usage column', () => {
  const plain = { fg: (_: string, text: string) => text, inverse: (text: string) => text } as any;
  const rows = [
    'Guild · 1 occupied',
    '• explorer/typescript • running #1 • 44s • Ctx: 2%\t↻ 10 • ↓ 184k tokens · $0.42',
  ];
  it('aligns usage to the right edge and sheds it in steps when the run needs the room', () => {
    const row = (width: number) =>
      stripTerminalSequences(createGuildPanel(rows, plain).render(width)[2] ?? '');
    assert.match(
      row(100),
      /^ ● explorer\/typescript • running #1 • 44s • Ctx: 2% +↻ 10 • ↓ 184k tokens · \$0\.42 $/,
    );
    assert.equal(visibleWidth(row(100)), 100);
    assert.match(row(80), /Ctx: 2% +↻ 10 • ↓ 184k · \$0\.42 $/);
    assert.match(row(70), /Ctx: 2% +↻ 10 $/);
    assert.match(row(52), /Ctx: 2% *$/);
    for (const width of [52, 60, 70, 80, 100]) assert.equal(visibleWidth(row(width)), width);
  });

  it('splits only tracker rows and keeps the usage column clear of a selected identity', () => {
    const ansi = {
      fg: (_: string, text: string) => `\x1b[2m${text}\x1b[22m`,
      inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
    } as any;
    const lines = createGuildPanel(
      [...rows, '  Task: a\tb'],
      ansi,
      undefined,
      undefined,
      0,
      '⠙',
    ).render(120);
    // Inverse ends with the identity; the gap and usage column stay on the panel background.
    assert.match(
      lines[2] ?? '',
      /explorer\/typescript\x1b\[22m\x1b\[27m.* • Ctx: 2%\x1b\[22m {20,}\x1b\[2m↻ 10 • ↓ 184k tokens · \$0\.42\x1b\[22m /,
    );
    assert.equal(visibleWidth(lines[2] ?? ''), 120);
    assert.match(stripTerminalSequences(lines[3] ?? ''), /Task: a\tb/);
  });
});
