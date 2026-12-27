import type { FallbackReason } from './types.ts';
import type { OpenCodeRun } from './opencode.ts';

// NOTE: Claude Code's own words, because OpenCode gives both cases the same error type. Try them again when the pinned version changes
const PLAN_PROBLEMS: readonly { reason: FallbackReason; text: RegExp }[] = [
  { reason: 'refused', text: /^Failed to authenticate\b/ },
  { reason: 'limit', text: /^You['’]ve (hit|reached) your\b.*\blimit\b/ },
  { reason: 'limit', text: /^You['’]re out of (extra )?usage\b/ },
  { reason: 'limit', text: /^(Your org(anization)?|The organization you['’]re using) is out of usage\b/ },
  { reason: 'limit', text: /^You['’]ve used your included\b.*\busage\b/ },
  { reason: 'limit', text: /^Claude (AI usage|usage|Code subscription) limit reached\b/ },
  { reason: 'limit', text: /^Credit balance is too low\b/ },
  // NOTE: OpenCode ends every refusal over a limit with the time it resets, also one whose words are not listed
  { reason: 'limit', text: /\. Resets at \d.+\.$/ },
];

const HIDDEN_TOKEN: string = '[token]';

export function planProblemOf(run: OpenCodeRun): FallbackReason | undefined {
  if (run.timedOut) return undefined;

  const reason: FallbackReason | undefined = PLAN_PROBLEMS.find(({ text }) => text.test(run.lastError))?.reason;

  return reason;
}

export function hideToken(token: string, text: string): string {
  const hidden: string = token ? text.replaceAll(token, HIDDEN_TOKEN) : text;

  return hidden;
}

// NOTE: for what leaves the pod; a model can put the token in anything it writes
export function hideTokenIn<T>(token: string, value: T): T {
  if (!token) return value;

  const text: string = JSON.stringify(value);
  const hiddenText: string = hideToken(token, text);
  const hidden: T = JSON.parse(hiddenText);

  return hidden;
}
