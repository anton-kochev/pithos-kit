import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';

const stubModules: Record<string, string> = {
  '@earendil-works/pi-ai': 'export const StringEnum = () => ({});',
  '@earendil-works/pi-ai/compat': `
    export async function complete() {
      return {
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            name: 'extract_questions',
            arguments: {
              questions: [
                {
                  id: 'q1',
                  question: 'Which option do you prefer?',
                  selection: 'none',
                  options: [],
                },
              ],
            },
          },
        ],
      };
    }
  `,
  '@earendil-works/pi-coding-agent': `
    export class BorderedLoader {
      constructor() {
        this.signal = new AbortController().signal;
      }
    }
  `,
  '@earendil-works/pi-tui': `
    export const CURSOR_MARKER = '';
    export const Key = {};
    export const matchesKey = () => false;
    export const truncateToWidth = (text) => text;
    export const visibleWidth = (text) => text.length;
    export const wrapTextWithAnsi = (text) => [text];
  `,
  typebox: `
    export const Type = {
      Object: (props) => props,
      String: (opts) => opts,
      Optional: (schema) => schema,
      Array: (schema, opts) => ({ schema, opts }),
    };
  `,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in stubModules) {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      const specifier = url.slice('stub:'.length);
      return { format: 'module', source: stubModules[specifier], shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { default: answerExtension } = await import('../extensions/index.ts');

describe('/answer OSC 7501 blocked status', () => {
  it('reports OSC 7501 question status when opening the collectAnswers form', async () => {
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    answerExtension({
      registerCommand: (name: string, definition: any) => commands.set(name, definition),
      sendUserMessage: () => {},
    } as never);

    const customCalls: Array<{ options: unknown }> = [];
    const ctx = {
      hasUI: true,
      model: { id: 'test-model', provider: 'test', api: 'openai-responses' },
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key', headers: {}, env: {} }),
      },
      waitForIdle: async () => {},
      sessionManager: {
        getBranch: () => [
          {
            type: 'message',
            message: {
              role: 'assistant',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'Which option do you prefer?' }],
            },
          },
        ],
      },
      ui: {
        notify: () => {},
        custom: async (factory: any, options?: unknown) => {
          customCalls.push({ options });
          // First custom() is the extraction loader; wait for done(questions).
          if (customCalls.length === 1) {
            return await new Promise((resolve) => {
              factory({ requestRender() {} }, {}, {}, resolve);
            });
          }
          // Second custom() is collectAnswers; cancel immediately after capturing options.
          return null;
        },
      },
    };

    await commands.get('answer')!.handler('', ctx);

    assert.equal(customCalls.length, 2);
    assert.equal(customCalls[0]?.options, undefined);
    assert.deepEqual(customCalls[1]?.options, {
      blocked: { kind: 'question', message: 'Answer assistant questions' },
    });
  });
});
