import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** Custom entry holding one message the user typed, verbatim. */
export const LEDGER_ENTRY = 'pithos.compass.ledger';
export const LEDGER_HEADING = "## The user's own words (verbatim, authoritative)";
const LEDGER_END = "<!-- end of the user's own words -->";
const MAX_LEDGER_CHARS = 12_000;

/**
 * Appended to Pi's default summary prompt. Pi's update prompt says "PRESERVE all existing information", so
 * without this, constraints the agent proposed pile up and read like user requirements, and pushback gets lost.
 */
export const SUMMARY_FOCUS = [
  "Under Constraints & Preferences, tag every item [user] or [agent]. Use [user] only when the user's own words",
  '(quoted at the top of the previous summary or in the new messages) state it, and quote them. Keep an [agent]',
  'item only if the user explicitly approved it; otherwise drop it, even if an earlier summary listed it.',
  'Record user pushback about cost, time or scope as a [user] constraint, never as a completed item.',
  'Under Done, keep only the 10 most recent items. Start Goal with what the user originally asked for,',
  "then the size of the work so far. Do not repeat the user's quoted words; they are kept separately.",
].join(' ');

export const AFTER_COMPACTION_CHECK =
  "Context was just compacted. Before your next step, re-read the user's own words at the top of the summary. " +
  'Is the remaining work proportionate to what they asked? If the plan has grown beyond it, stop and ask them.';

type Entry = { type?: string; customType?: string; data?: unknown };
type Compact = (...args: any[]) => Promise<{ summary: string } & Record<string, unknown>>;

export function registerLedger(
  pi: ExtensionAPI,
  loadCompact: () => Promise<Compact> = defaultCompact,
) {
  pi.on('input', async (event) => {
    if (event.source !== 'extension' && event.text.trim())
      pi.appendEntry(LEDGER_ENTRY, { text: event.text, at: Date.now() });
    return { action: 'continue' };
  });

  pi.on('session_before_compact', async (event, ctx) => {
    const words = ledgerSection(event.branchEntries as Entry[]);
    if (!words || !ctx.model) return undefined;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
      if (!auth.ok) return undefined;
      const preparation = {
        ...event.preparation,
        previousSummary: stripLedger(event.preparation.previousSummary),
      };
      const focus = [event.customInstructions, SUMMARY_FOCUS].filter(Boolean).join('\n\n');
      const compact = await loadCompact();
      const result = await compact(
        preparation,
        ctx.model,
        auth.apiKey,
        auth.headers,
        focus,
        event.signal,
        pi.getThinkingLevel(),
        undefined,
        auth.env,
      );
      return { compaction: { ...result, summary: `${words}\n\n${result.summary}` } };
    } catch {
      return undefined; // Fall back to Pi's own compaction rather than lose context.
    }
  });

  pi.on('session_compact', async () => {
    pi.sendMessage(
      { customType: 'pithos.compass.check', content: AFTER_COMPACTION_CHECK, display: false },
      { deliverAs: 'nextTurn' },
    );
  });
}

/** The first message plus as many of the latest as fit, so both the original ask and recent corrections survive. */
export function ledgerSection(entries: Entry[]): string | undefined {
  const texts = entries
    .filter((entry) => entry.type === 'custom' && entry.customType === LEDGER_ENTRY)
    .map((entry) => String((entry.data as { text?: unknown } | undefined)?.text ?? '').trim())
    .filter(Boolean);
  if (texts.length === 0) return undefined;
  const quote = (text: string, n: number) => `${n}. ${text.replace(/\n/g, '\n   ')}`;
  const first = quote(texts[0], 1);
  const recent: string[] = [];
  let used = first.length;
  for (let i = texts.length - 1; i > 0; i--) {
    const line = quote(texts[i], i + 1);
    if (used + line.length > MAX_LEDGER_CHARS) break;
    recent.unshift(line);
    used += line.length;
  }
  const skipped = texts.length - 1 - recent.length;
  const gap =
    skipped > 0 ? [`   (${skipped} earlier message${skipped === 1 ? '' : 's'} omitted)`] : [];
  return [LEDGER_HEADING, '', first, ...gap, ...recent, LEDGER_END].join('\n');
}

export function stripLedger(summary: string | undefined): string | undefined {
  if (!summary?.startsWith(LEDGER_HEADING)) return summary;
  const end = summary.indexOf(LEDGER_END);
  return end < 0 ? summary : summary.slice(end + LEDGER_END.length).trimStart();
}

async function defaultCompact(): Promise<Compact> {
  const pi = await import('@earendil-works/pi-coding-agent');
  return pi.compact as Compact;
}
