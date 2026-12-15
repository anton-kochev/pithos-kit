import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AFTER_COMPACTION_CHECK,
  LEDGER_ENTRY,
  LEDGER_HEADING,
  ledgerSection,
  registerLedger,
  stripLedger,
  SUMMARY_FOCUS,
} from '../extensions/ledger.ts';

type Handler = (event: any, context: any) => unknown;

function harness(
  compactImpl: (...args: any[]) => Promise<any>,
  auth: any = { ok: true, apiKey: 'k', headers: { h: '1' } },
) {
  const handlers = new Map<string, Handler>();
  const entries: Array<{ type: string; customType: string; data: any }> = [];
  const sent: any[] = [];
  const calls: any[][] = [];
  registerLedger(
    {
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      appendEntry: (customType: string, data: unknown) =>
        entries.push({ type: 'custom', customType, data }),
      sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
      getThinkingLevel: () => 'medium',
    } as never,
    async () =>
      async (...args: any[]) => {
        calls.push(args);
        return compactImpl(...args);
      },
  );
  const ctx = { model: { id: 'm' }, modelRegistry: { getApiKeyAndHeaders: async () => auth } };
  const emit = (event: string, payload: object = {}) =>
    handlers.get(event)?.({ type: event, ...payload }, ctx);
  const compactEvent = (previousSummary?: string) => ({
    preparation: {
      firstKeptEntryId: 'e9',
      tokensBefore: 250_000,
      previousSummary,
      messagesToSummarize: [],
    },
    branchEntries: entries,
    customInstructions: undefined,
    signal: new AbortController().signal,
  });
  return { emit, entries, sent, calls, compactEvent };
}

describe('Compass user-words ledger', () => {
  it('records what the user typed, including steering, but not extension input', async () => {
    const h = harness(async () => ({ summary: 's' }));
    await h.emit('input', { text: 'make /commit work in a worktree', source: 'interactive' });
    await h.emit('input', {
      text: 'keep it simple',
      source: 'interactive',
      streamingBehavior: 'steer',
    });
    await h.emit('input', { text: 'auto', source: 'extension' });
    assert.deepEqual(
      h.entries.map((entry) => entry.data.text),
      ['make /commit work in a worktree', 'keep it simple'],
    );
    assert.equal(h.entries[0].customType, LEDGER_ENTRY);
  });

  it("puts the user's words above Pi's summary and asks Pi's summarizer to tag constraints", async () => {
    const h = harness(async () => ({
      summary: '## Goal\nship it',
      firstKeptEntryId: 'e9',
      tokensBefore: 250_000,
    }));
    await h.emit('input', { text: 'make /commit work in a worktree', source: 'interactive' });
    await h.emit('input', {
      text: 'Why are we spending so much time on this?',
      source: 'interactive',
    });
    const result: any = await h.emit('session_before_compact', h.compactEvent());
    const summary: string = result.compaction.summary;
    assert.ok(summary.startsWith(LEDGER_HEADING));
    assert.match(summary, /1\. make \/commit work in a worktree/);
    assert.match(summary, /2\. Why are we spending so much time on this\?/);
    assert.match(summary, /## Goal\nship it$/);
    assert.equal(result.compaction.firstKeptEntryId, 'e9');
    const [, model, apiKey, headers, focus, , thinking] = h.calls[0];
    assert.deepEqual([model.id, apiKey, headers, thinking], ['m', 'k', { h: '1' }, 'medium']);
    assert.equal(focus, SUMMARY_FOCUS);
  });

  it('removes the old quoted block before Pi updates the previous summary', async () => {
    const h = harness(async () => ({ summary: 'new' }));
    await h.emit('input', { text: 'first', source: 'interactive' });
    const previous = `${ledgerSection(h.entries)}\n\n## Goal\nold`;
    await h.emit('session_before_compact', h.compactEvent(previous));
    assert.equal(h.calls[0][0].previousSummary, '## Goal\nold');
  });

  it("falls back to Pi's own compaction when anything goes wrong", async () => {
    const failing = harness(async () => {
      throw new Error('provider down');
    });
    await failing.emit('input', { text: 'x', source: 'interactive' });
    assert.equal(await failing.emit('session_before_compact', failing.compactEvent()), undefined);

    const noAuth = harness(async () => ({ summary: 's' }), { ok: false, error: 'no key' });
    await noAuth.emit('input', { text: 'x', source: 'interactive' });
    assert.equal(await noAuth.emit('session_before_compact', noAuth.compactEvent()), undefined);

    const empty = harness(async () => ({ summary: 's' }));
    assert.equal(await empty.emit('session_before_compact', empty.compactEvent()), undefined);
  });

  it('asks for a proportionality check on the turn after compaction', async () => {
    const h = harness(async () => ({ summary: 's' }));
    await h.emit('session_compact', {});
    assert.equal(h.sent[0].message.content, AFTER_COMPACTION_CHECK);
    assert.deepEqual(h.sent[0].options, { deliverAs: 'nextTurn' });
  });

  it('keeps the first message and the latest ones when the ledger is too long', () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      type: 'custom',
      customType: LEDGER_ENTRY,
      data: { text: `message ${i + 1} ${'x'.repeat(400)}` },
    }));
    const section = ledgerSection(entries)!;
    assert.match(section, /^## The user's own words/);
    assert.match(section, /\n1\. message 1 /);
    assert.match(section, /\n60\. message 60 /);
    assert.match(section, /earlier messages omitted/);
    assert.ok(section.length < 13_000);
    assert.equal(stripLedger(`${section}\n\nrest`), 'rest');
    assert.equal(stripLedger('plain summary'), 'plain summary');
  });
});
