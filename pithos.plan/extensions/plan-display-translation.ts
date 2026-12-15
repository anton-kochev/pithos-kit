import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const DISPLAY_TRANSLATION_CHANNEL = 'pithos.translate.display';
const MAX_TRANSLATED_PLAN_BYTES = 256 * 1024;
const MAX_LANGUAGE_LABEL_LENGTH = 120;

type DisplayBus = Pick<ExtensionAPI['events'], 'emit'>;

type DisplayTranslator = {
  version: 1;
  translate(sections: readonly string[], signal: AbortSignal): Promise<unknown>;
};

export type PlanPreviewTranslation = { language: string; markdown: string };
export type PlanPreviewTranslator = (
  content: string,
  signal: AbortSignal,
  onStart: () => void,
) => Promise<PlanPreviewTranslation | undefined>;

function discoverTranslator(events: DisplayBus): DisplayTranslator | undefined {
  let candidate: unknown;
  let replies = 0;
  let accepting = true;
  try {
    // Translate replies synchronously. Checkpoint text goes only to the returned provider, not the bus.
    events.emit(DISPLAY_TRANSLATION_CHANNEL, {
      version: 1,
      reply(provider: unknown) {
        if (accepting && ++replies === 1) candidate = provider;
      },
    });
  } finally {
    accepting = false;
  }
  if (replies !== 1 || candidate === null || typeof candidate !== 'object') return;
  const provider = candidate as Partial<DisplayTranslator>;
  if (provider.version === 1 && typeof provider.translate === 'function') {
    return provider as DisplayTranslator;
  }
}

function readTranslation(result: unknown): PlanPreviewTranslation | undefined {
  if (result === null || typeof result !== 'object') return;
  const { language, sections } = result as { language?: unknown; sections?: unknown };
  if (
    typeof language !== 'string' ||
    language.length > MAX_LANGUAGE_LABEL_LENGTH ||
    !language.trim() ||
    /[\r\n\u2028\u2029]/.test(language) ||
    !Array.isArray(sections) ||
    sections.length !== 1
  )
    return;
  const [markdown] = sections;
  if (
    typeof markdown !== 'string' ||
    markdown.length > MAX_TRANSLATED_PLAN_BYTES ||
    Buffer.byteLength(markdown, 'utf8') > MAX_TRANSLATED_PLAN_BYTES ||
    !markdown.trim()
  )
    return;
  return { language: language.trim(), markdown };
}

export async function translatePlanPreview(
  events: DisplayBus,
  content: string,
  signal: AbortSignal,
  onStart?: () => void,
): Promise<PlanPreviewTranslation | undefined> {
  if (signal.aborted) return;
  try {
    const provider = discoverTranslator(events);
    if (!provider || signal.aborted) return;
    onStart?.();
    if (signal.aborted) return;
    const result = await provider.translate([content], signal);
    return signal.aborted ? undefined : readTranslation(result);
  } catch {
    // Optional translation must not change the preview or approval outcome on failure.
    return;
  }
}
