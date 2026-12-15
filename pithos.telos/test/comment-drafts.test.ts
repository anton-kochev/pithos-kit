import assert from 'node:assert/strict';
import { it } from 'node:test';
import { commentDraftsFor, forgetCommentDraft } from '../src/comment-drafts.ts';
import type { TaskSession } from '../src/session-store.ts';

const owner: TaskSession = { cwd: '/project', sessionId: 'original', ephemeral: true };
const draft = { id: 'TSK-12345678', title: 'Verify', text: 'Original immutable draft' };
const signal = () => new AbortController().signal;

it("waits for an issued write's outcome and never recovers a committed comment for retry", async () => {
  const store = commentDraftsFor(owner);
  const outcome = Promise.withResolvers<boolean>();
  store.retain(draft, outcome.promise);
  let waiting = 0;
  const recovery = store.take(signal(), () => waiting++);
  assert.equal(waiting, 1);
  assert.equal(
    await commentDraftsFor({ ...owner, sessionId: 'replacement' }).take(signal(), () => {}),
    undefined,
  );
  outcome.resolve(true);
  assert.equal(await recovery, undefined);
  assert.equal(await store.take(signal(), () => {}), undefined);
});

it('restores one interrupted draft only for the original session and fences a released ephemeral owner', async () => {
  const store = commentDraftsFor(owner);
  const outcome = Promise.withResolvers<boolean>();
  store.retain(draft, outcome.promise);
  const stopped = new AbortController();
  const first = store.take(stopped.signal, () => {});
  stopped.abort();
  assert.equal(await first, undefined, 'leaving recovery must not consume the draft');
  outcome.resolve(false);
  assert.deepEqual(await commentDraftsFor(owner).take(signal(), () => {}), draft);
  assert.equal(
    await store.take(signal(), () => {}),
    undefined,
    'one view owns the recovered draft',
  );
  forgetCommentDraft(owner);
  store.retain(draft);
  assert.equal(
    await commentDraftsFor(owner).take(signal(), () => {}),
    undefined,
    'retired view cannot resurrect a draft',
  );
});
