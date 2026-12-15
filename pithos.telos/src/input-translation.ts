import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { types } from 'node:util';

const INPUT_TRANSLATION_CHANNEL = 'pithos.translate.input';
type InputTranslator = {
  version: 1;
  translate(text: string, signal: AbortSignal): Promise<unknown>;
};

// The optional synchronous contract carries only discovery metadata. Never
// send the comment itself over a shared event bus.
export function discoverInputTranslator(
  events: ExtensionAPI['events'] | undefined,
): InputTranslator | undefined {
  if (!events) return undefined;
  const replies: unknown[] = [];
  let open = true;
  try {
    events.emit(INPUT_TRANSLATION_CHANNEL, {
      version: 1,
      reply(value: unknown) {
        if (open) replies.push(value);
        if (value instanceof Promise) void value.catch(() => undefined);
      },
    });
  } catch {
    throw new Error('Translate input integration is unavailable');
  } finally {
    open = false;
  }
  if (!replies.length) return undefined;
  const provider = replies[0];
  if (
    replies.length !== 1 ||
    !provider ||
    typeof provider !== 'object' ||
    types.isProxy(provider) ||
    Array.isArray(provider)
  ) {
    throw new Error('Translate input integration is unavailable');
  }
  const version = Object.getOwnPropertyDescriptor(provider, 'version');
  const translate = Object.getOwnPropertyDescriptor(provider, 'translate');
  if (version?.value !== 1 || typeof translate?.value !== 'function')
    throw new Error('Translate input integration is incompatible');
  return { version: 1, translate: translate.value.bind(provider) };
}

export const INPUT_TRANSLATION_NOTICE =
  'Input translation is on. Submitting sends comment text to your configured translation provider and posts the English result.';
export const INPUT_TRANSLATION_UNAVAILABLE =
  'Input translation integration is unavailable; comments cannot be posted until it is resolved.';

export async function translateComment(
  translator: InputTranslator,
  text: string,
  signal: AbortSignal,
): Promise<string> {
  const cancelled = () => new Error('Comment translation cancelled');
  if (signal.aborted) throw cancelled();
  let onAbort: (() => void) | undefined;
  let failure = 'Comment translation returned an invalid result';
  try {
    const interruption = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(cancelled());
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const translation = Promise.resolve().then(() => {
      if (signal.aborted) throw cancelled();
      return translator.translate(text, signal);
    });
    const result = await Promise.race([translation, interruption]);
    if (signal.aborted) throw cancelled();
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const reply = result as { ok?: unknown; text?: unknown; kind?: unknown };
      if (reply.ok === true && typeof reply.text === 'string' && reply.text.trim())
        return reply.text;
      if (reply.ok === false) {
        switch (reply.kind) {
          case 'cancelled':
            failure = 'Comment translation cancelled';
            break;
          case 'timeout':
            failure = 'Comment translation timed out';
            break;
          case 'model-unavailable':
          case 'unauthenticated':
            failure = 'The configured input translation model is unavailable';
            break;
          default:
            failure = 'Comment translation failed';
        }
      }
    }
  } catch {
    if (signal.aborted) throw cancelled();
    // Neither a provider exception nor malformed output may silently fall
    // back to the original, or leak response/source text into diagnostics.
    throw new Error('Comment translation failed');
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  throw new Error(failure);
}
