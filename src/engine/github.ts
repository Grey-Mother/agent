// GitHub REST calls with a short-lived token.
import { setTimeout } from 'timers/promises';
import { readFileSync } from 'node:fs';
import { fail } from './log.ts';

const PATCH_ATTEMPTS: number = 3;
const PATCH_WAIT_MS: number = 1_000;
const SERVER_ERROR: number = 500;

export interface CatalogEntry {
  /** owner/name */
  repository: string;
  description: string | null;
  language: string | null;
  topics: string[];
  default_branch: string;
  archived: boolean;
  pushed_at: string | null;
}

// NOTE: one call takes at most 30 seconds, and ends earlier when the caller's own limit does
function signalWithin(limit?: AbortSignal): AbortSignal {
  const timeout: AbortSignal = AbortSignal.timeout(30_000);
  const signal: AbortSignal = limit ? AbortSignal.any([limit, timeout]) : timeout;

  return signal;
}

/** GET <apiUrl><path> with the token in `tokenFile`. Returns the parsed JSON body. */
export async function githubGet(apiUrl: string, tokenFile: string, path: string, limit?: AbortSignal): Promise<any> {
  const token = readFileSync(tokenFile, 'utf8').trim();
  let res: Response;
  try {
    res = await fetch(`${apiUrl}${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      signal: signalWithin(limit),
    });
  } catch (err) {
    return fail(`GitHub API not reachable (GET ${path}): ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) fail(`GitHub API error ${res.status} on GET ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function isServerError(res: Response): boolean {
  const serverError: boolean = res.status >= SERVER_ERROR;

  return serverError;
}

function isLastAttempt(attempt: number): boolean {
  const last: boolean = attempt === PATCH_ATTEMPTS;

  return last;
}

// NOTE: '' when GitHub took it, else why it may take it on another try; a refusal (4xx) will not get better, so it fails at once
async function patchOnce(url: string, tokenFile: string, body: object, limit: AbortSignal): Promise<string> {
  const token: string = readFileSync(tokenFile, 'utf8').trim();
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const sent: string = JSON.stringify(body);
  let answer: string = '';
  try {
    const res: Response = await fetch(url, { method: 'PATCH', headers, body: sent, signal: signalWithin(limit) });
    const text: string = await res.text();
    if (res.ok) return '';

    answer = `GitHub API error ${res.status}: ${text.slice(0, 300)}`;
    if (isServerError(res)) return answer;
  } catch (err) {
    const problem: string = `GitHub API not reachable: ${err instanceof Error ? err.message : String(err)}`;

    return problem;
  }

  fail(answer);
}

/** PATCH <apiUrl><path> with the token in `tokenFile`, in up to 3 tries. Fails when GitHub does not take it. */
export async function githubPatch(apiUrl: string, tokenFile: string, path: string, body: object, limit: AbortSignal): Promise<void> {
  const url: string = `${apiUrl}${path}`;
  let problem: string = '';
  for (let attempt: number = 1; attempt <= PATCH_ATTEMPTS; attempt++) {
    const failed: string = await patchOnce(url, tokenFile, body, limit);
    if (!failed) return;
    // NOTE: a try the limit cut off says nothing about GitHub, so what an earlier one said is kept
    problem = limit.aborted && problem ? problem : failed;
    if (limit.aborted) fail(`PATCH ${path} stopped after ${attempt} attempt(s): ${problem}`);
    const wait: number = attempt * PATCH_WAIT_MS;
    if (!isLastAttempt(attempt)) await setTimeout(wait);
  }

  fail(`PATCH ${path} failed after ${PATCH_ATTEMPTS} attempts: ${problem}`);
}

/** Every repository the token can see, sorted by name. */
export async function listInstallationRepos(apiUrl: string, tokenFile: string): Promise<CatalogEntry[]> {
  const entries: CatalogEntry[] = [];
  for (let page = 1; page <= 50; page++) {
    const body = await githubGet(apiUrl, tokenFile, `/installation/repositories?per_page=100&page=${page}`);
    const repositories: any[] = body.repositories ?? [];
    for (const r of repositories) {
      entries.push({
        repository: r.full_name,
        description: r.description ?? null,
        language: r.language ?? null,
        topics: r.topics ?? [],
        default_branch: r.default_branch,
        archived: Boolean(r.archived),
        pushed_at: r.pushed_at ?? null,
      });
    }
    if (repositories.length < 100) break;
  }
  return entries.sort((a, b) => a.repository.toLowerCase().localeCompare(b.repository.toLowerCase()));
}

/** The catalog as a Markdown table. Archived repositories are left out. */
export function catalogMarkdown(owner: string, entries: CatalogEntry[]): string {
  const cell = (value: string): string => value.replace(/[|\r\n]/g, ' ');
  const rows = entries
    .filter((e) => !e.archived)
    .map((e) => `| ${e.repository} | ${e.language ?? ''} | ${cell(e.description ?? '')} | ${e.topics.join(', ')} | ${(e.pushed_at ?? '').slice(0, 10)} |`);
  return [
    `# Repositories in ${owner}`,
    '',
    'Generated at the start of this run. Archived repositories are left out. Full data: repos.json',
    '',
    '| Repository | Language | Description | Topics | Last push |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}
