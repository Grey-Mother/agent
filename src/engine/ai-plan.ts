import type { FallbackReason } from './types.ts';
import type { OpenCodeRun } from './opencode.ts';
import { isRecord, isText } from './output.ts';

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
// NOTE: a shorter value is as likely an ordinary word, and hiding it would garble the log and the result
const SECRET_MIN_LENGTH: number = 8;

export function planProblemOf(run: OpenCodeRun): FallbackReason | undefined {
  if (run.timedOut) return undefined;

  const reason: FallbackReason | undefined = PLAN_PROBLEMS.find(({ text }) => text.test(run.lastError))?.reason;

  return reason;
}

function isSecret(value: string): boolean {
  const secret: boolean = value.length >= SECRET_MIN_LENGTH;

  return secret;
}

// NOTE: OpenCode's lines are hidden before they are parsed, so a value is also looked for as JSON writes it
export function formsOf(secret: string): string[] {
  const inJson: string = JSON.stringify(secret).slice(1, -1);
  const forms: string[] = [secret, inJson];

  return forms;
}

function knownForms(secrets: readonly string[]): string[] {
  const forms: string[] = secrets.filter(isSecret).flatMap(formsOf);

  return forms;
}

// NOTE: takes bytes, so a binary file is searched as well
export function hasSecret(secrets: readonly string[], content: Buffer): boolean {
  const forms: string[] = knownForms(secrets);
  const found: boolean = forms.some((form) => content.includes(form));

  return found;
}

export function hideSecrets(secrets: readonly string[], text: string): string {
  // NOTE: the longest first, or a secret that holds another one would keep the rest of itself
  const forms: string[] = knownForms(secrets).sort((a, b) => b.length - a.length);
  const hidden: string = forms.reduce((left, form) => left.replaceAll(form, HIDDEN_TOKEN), text);

  return hidden;
}

function withHiddenKeys(secrets: readonly string[], item: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = Object.entries(item).map(([key, field]) => [hideSecrets(secrets, key), field]);
  const hidden: Record<string, unknown> = Object.fromEntries(entries);

  return hidden;
}

// NOTE: for what leaves the pod; a model can put a secret in anything it writes, the names of fields included
export function hideSecretsIn<T>(secrets: readonly string[], value: T): T {
  const hide = (_key: string, item: unknown): unknown => {
    if (!isText(item) && !isRecord(item)) return item;
    const hiddenItem: unknown = isText(item) ? hideSecrets(secrets, item) : withHiddenKeys(secrets, item);

    return hiddenItem;
  };

  const text: string = JSON.stringify(value);
  const hidden: T = JSON.parse(text, hide);

  return hidden;
}
