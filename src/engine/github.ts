// Read-only GitHub REST calls with a short-lived token.
import { readFileSync } from 'node:fs';
import { fail } from './log.ts';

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

/** GET <apiUrl><path> with the token in `tokenFile`. Returns the parsed JSON body. */
export async function githubGet(apiUrl: string, tokenFile: string, path: string): Promise<any> {
  const token = readFileSync(tokenFile, 'utf8').trim();
  let res: Response;
  try {
    res = await fetch(`${apiUrl}${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return fail(`GitHub API not reachable (GET ${path}): ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) fail(`GitHub API error ${res.status} on GET ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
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
