import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { translatePlanPreview } from '../extensions/plan-display-translation.ts';

type Discovery = { version: number; reply: (provider: unknown) => void };

function displayBus(reply: (request: Discovery) => void) {
  return {
    emit(channel: string, data: unknown) {
      assert.equal(channel, 'pithos.translate.display');
      reply(data as Discovery);
    },
  };
}

describe('translatePlanPreview', () => {
  it('discovers without sharing content, then sends one exact Markdown section to the provider', async () => {
    const content =
      '\n# Original checkpoint\r\n\r\nRun `npm test` and read [docs](https://example.test).\n';
    const signal = new AbortController().signal;
    const markdown =
      '# Plan d’origine\n\nLancer `npm test` et lire [la doc](https://example.test).';
    const calls: Array<{ sections: readonly string[]; signal: AbortSignal; receiver: unknown }> =
      [];
    const requests: Discovery[] = [];
    const provider = {
      version: 1,
      async translate(sections: readonly string[], signal: AbortSignal) {
        calls.push({ sections, signal, receiver: this });
        return { language: 'French', sections: [markdown] };
      },
    };
    const events = displayBus((request) => {
      requests.push(request);
      request.reply(provider);
    });

    assert.deepEqual(await translatePlanPreview(events, content, signal), {
      language: 'French',
      markdown,
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], { version: 1, reply: requests[0]?.reply });
    assert.deepEqual(calls, [{ sections: [content], signal, receiver: provider }]);
  });

  it('falls back when discovery is missing, malformed, incompatible, ambiguous, or late', async () => {
    let starts = 0;
    let calls = 0;
    const onStart = () => {
      starts += 1;
    };
    const provider = {
      version: 1,
      translate: async () => {
        calls += 1;
      },
    };
    const signal = new AbortController().signal;
    for (const discover of [
      () => {},
      ({ reply }: Discovery) => reply({ version: 1, translate: 'not a function' }),
      ({ reply }: Discovery) => reply({ ...provider, version: 2 }),
      ({ reply }: Discovery) => {
        reply(provider);
        reply(provider);
      },
      ({ reply }: Discovery) => queueMicrotask(() => reply(provider)),
      ({ reply }: Discovery) => {
        reply(provider);
        throw new Error('Discovery failed');
      },
    ]) {
      assert.equal(
        await translatePlanPreview(displayBus(discover), 'Original', signal, onStart),
        undefined,
      );
    }
    assert.equal(starts, 0);
    assert.equal(calls, 0);
  });

  it('treats synchronous throws and rejected provider calls as unavailable translation', async () => {
    const signal = new AbortController().signal;
    for (const translate of [
      () => {
        throw new Error('Synchronous failure');
      },
      async () => {
        throw new Error('Provider failure');
      },
    ]) {
      const events = displayBus(({ reply }) => reply({ version: 1, translate }));
      assert.equal(await translatePlanPreview(events, 'Original', signal), undefined);
    }
  });

  it('rejects malformed or oversized reading copies rather than rendering a partial plan', async () => {
    const signal = new AbortController().signal;
    for (const response of [
      undefined,
      { language: 'French', sections: ['Copie', 'unexpected second section'] },
      { language: 'French', sections: ['  \n\t '] },
      { language: 'French', sections: [42] },
      { language: '  ', sections: ['Copie'] },
      { language: 'French\nOriginal', sections: ['Copie'] },
      { language: 'F'.repeat(121), sections: ['Copie'] },
      { language: 'Chinese', sections: ['字'.repeat(90_000)] },
    ]) {
      const events = displayBus(({ reply }) =>
        reply({ version: 1, translate: async () => response }),
      );
      assert.equal(await translatePlanPreview(events, 'Original', signal), undefined);
    }
  });

  it('does not discover after cancellation or return a copy from a cancelled request', async () => {
    let discoveries = 0;
    let starts = 0;
    const onStart = () => {
      starts += 1;
    };
    const response = Promise.withResolvers<unknown>();
    const controller = new AbortController();
    const events = displayBus(({ reply }) => {
      discoveries += 1;
      reply({ version: 1, translate: () => response.promise });
    });

    const pending = translatePlanPreview(events, 'Original', controller.signal, onStart);
    controller.abort();
    response.resolve({ language: 'French', sections: ['Copie tardive'] });

    assert.equal(await pending, undefined);
    assert.equal(
      await translatePlanPreview(events, 'Original', controller.signal, onStart),
      undefined,
    );
    assert.equal(discoveries, 1);
    assert.equal(starts, 1);
  });
});
