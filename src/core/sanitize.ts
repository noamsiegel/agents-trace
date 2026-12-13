import { safeReadJsonl, isPromptRow, extractPromptText, extractAssistantText, isPlanCommandRow, isAnyUserRow, type SessionMeta } from './session.ts';
import { type Scrubber, loadScrubbers } from './scrubbers.ts';

export type ScrubRule = Scrubber;
export type SanitizeMode = 'audit-block' | 'handoff-inline';
export type ScrubberConfig = Scrubber[] | { scrubbers?: Scrubber[]; includeCode?: boolean; maxLength?: number } | undefined;


export function sanitize(rawText: string, mode: SanitizeMode, scrubberConfig?: ScrubberConfig): string {
  const rules = getRules(scrubberConfig);
  const includeCode = !Array.isArray(scrubberConfig) && scrubberConfig?.includeCode === true;
  let text = rawText;

  if (mode === 'audit-block' && !includeCode) text = stripCodeBlocks(text);
  text = applyScrubbers(text, rules);
  text = neutralizeUntrustedText(text);
  text = escapeMarkdownFences(text);

  if (mode === 'handoff-inline') {
    const maxLength = !Array.isArray(scrubberConfig) && scrubberConfig?.maxLength ? scrubberConfig.maxLength : 300;
    text = text.replaceAll(/\s+/g, ' ').slice(0, maxLength);
  }

  return text;
}

interface CollectOptions {
  includeCode: boolean;
  scrubbers: Scrubber[];
}

/** `subject` names what the trace covers, e.g. `PR #12` or `commits main@abc1234..def5678`. */
export function collectMarkdown(repoRoot: string, subject: string, baseRef: string, sessions: SessionMeta[], opts: CollectOptions): string {
  const lines: string[] = [];
  lines.push(`# agents-trace for ${subject}`);
  lines.push('');
  lines.push(`Captured: ${new Date().toISOString()}`);
  lines.push(`Repo: ${sanitize(repoRoot, 'audit-block', { scrubbers: opts.scrubbers, includeCode: true })}`);
  lines.push(`Base ref: ${baseRef}`);
  lines.push(`Sessions: ${sessions.length}`);
  const totalPrompts = sessions.reduce((s, x) => s + x.promptCount, 0);
  lines.push(`Total prompts: ${totalPrompts}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]!;
    lines.push(`## Session ${i + 1}`);
    lines.push('');
    lines.push(`- First message: ${new Date(s.firstTs).toISOString()}`);
    lines.push(`- Last message:  ${new Date(s.lastTs).toISOString()}`);
    lines.push(`- Prompts: ${s.promptCount}`);
    lines.push('');
    const sessionContent = safeReadJsonl(s.path);
    if (sessionContent === null) continue;

    // First pass: walk the rows once, collecting both prompts and plans.
    // Plan-capture state: when a /plan command row appears, collect subsequent
    // assistant rows until the next user row (any kind) is seen.
    interface Plan { ts: string; text: string }
    const prompts: { ts: string; text: string }[] = [];
    const plans: Plan[] = [];
    let planCollect: { ts: string; chunks: string[] } | null = null;
    for (const row of sessionContent) {
      const time = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
      const ts = Number.isNaN(time) ? '' : new Date(time).toISOString().slice(11, 19);

      // Plan-mode termination: any user row (filtered or raw) ends the plan capture.
      if (planCollect !== null && isAnyUserRow(row)) {
        plans.push({ ts: planCollect.ts, text: planCollect.chunks.join('\n').trim() });
        planCollect = null;
      }

      // Plan-mode entry: /plan invocation row.
      if (isPlanCommandRow(row)) {
        planCollect = { ts, chunks: [] };
        continue; // do NOT also render as a prompt
      }

      // Plan-mode body: collect assistant text.
      if (planCollect !== null) {
        const txt = extractAssistantText(row).trim();
        if (txt) planCollect.chunks.push(txt);
        continue;
      }

      // Normal prompt path.
      if (!isPromptRow(row)) continue;
      prompts.push({
        ts,
        text: sanitize(extractPromptText(row).trim(), 'audit-block', {
          scrubbers: opts.scrubbers,
          includeCode: opts.includeCode,
        }),
      });
    }
    // Flush a plan still in progress at end-of-session.
    if (planCollect !== null && planCollect.chunks.length > 0) {
      plans.push({ ts: planCollect.ts, text: planCollect.chunks.join('\n').trim() });
    }

    lines.push('### Prompts');
    lines.push('');
    let n = 0;
    for (const p of prompts) {
      n++;
      lines.push(`**Prompt ${n}** (${p.ts}):`);
      lines.push('');
      lines.push('```text');
      lines.push(p.text);
      lines.push('```');
      lines.push('');
    }

    if (plans.length > 0) {
      lines.push('### Plans');
      lines.push('');
      for (let pi = 0; pi < plans.length; pi++) {
        const p = plans[pi]!;
        const txt = sanitize(p.text, 'audit-block', {
          scrubbers: opts.scrubbers,
          includeCode: opts.includeCode,
        });
        lines.push(`**Plan ${pi + 1}** (${p.ts}):`);
        lines.push('');
        lines.push('```text');
        lines.push(txt);
        lines.push('```');
        lines.push('');
      }
    }
  }

  return lines.join('\n');
}

export function applyScrubbers(s: string, rules: Scrubber[]): string {
  let out = s;
  for (const r of rules) out = out.replaceAll(r.pattern, r.replacement);
  return out;
}

export function neutralizeUntrustedText(s: string): string {
  return s
    .replaceAll(/!\[([^\]]*)\]\(([^)]*)\)/g, '[image: $2]')
    .replaceAll(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replaceAll(/<\/?[a-zA-Z][^>]*>/g, '');
}

export function stripCodeBlocks(s: string): string {
  return s.replaceAll(/```[\s\S]*?```/g, '[code block stripped]');
}

export function escapeMarkdownFences(s: string): string {
  return s.replaceAll(/```/g, '` ` `');
}

export { loadScrubbers };

function getRules(config: ScrubberConfig): ScrubRule[] {
  if (Array.isArray(config)) return config;
  return config?.scrubbers ?? loadScrubbers();
}
