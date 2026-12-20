// Agent type "review": review the pull requests the code agent opened.
//   GitHub access: read code, write on pull requests only (enough to post a review, not to push),
//                  on the repositories of those pull requests that are still open
//   Input:         the ticket's pull requests, which a code run opened (by hand: --from, --input or --pr)
//   Output:        result = { reviews: [{ repository, number, verdict }], details: [{ repository, number, url, summary, review_url }], missing: [...] }
//                  NOTE: forge refuses a report whose review has any other field, so the rest is in details.
// The agent only comments. Its verdict goes into the result, for whoever runs the factory to act
// on; it never approves or blocks a pull request on GitHub.
import { PULL_REQUEST_READ_PERMISSIONS, REVIEW_PERMISSIONS } from '../../src/index.ts';
import type { AgentType, PrepareContext, RepoRecord, RunContext, TicketPullRequest } from '../../src/index.ts';

export type Verdict = 'approve' | 'request_changes' | 'comment';

// NOTE: the verdict on one pull request; forge's contract fixes these three fields
export interface Review {
  repository: string;
  number: number;
  verdict: Verdict;
}

// NOTE: what forge's contract has no field for, per reviewed pull request; review_url is the review this run posted
export interface ReviewDetails {
  repository: string;
  number: number;
  url: string;
  summary: string;
  review_url: string;
}

export interface ReviewResult {
  reviews: Review[];
  details: ReviewDetails[];
  missing: { repository: string; url: string; problem: string }[];
}

interface Target {
  repository: string;
  number: number;
  url: string;
  dir: string;
  base: string;
  head_sha: string;
}

// NOTE: a pull request of the ticket, checked
interface Listed {
  repository: string;
  number: number;
  url: string;
}

// NOTE: the fields of GitHub's pull request that prepare reads
interface PullRequestOnGitHub {
  state?: string;
  merged?: boolean;
  base?: { ref?: string };
  head?: { sha?: string };
}

interface Checked {
  pr: Listed;
  details: PullRequestOnGitHub;
}

// NOTE: one reviewed pull request; the result's reviews and details are both built from this list
interface Judged extends ReviewDetails {
  verdict: Verdict;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VERDICTS: Verdict[] = ['approve', 'request_changes', 'comment'];

const isUnmerged = (pr: TicketPullRequest): boolean => !pr.merged;

/**
 * The ticket's pull requests decide which repositories get a token, so every entry is checked
 * strictly. One forge has seen merged is not reviewed again, so it is left out before the checks:
 * a repository can then have a merged pull request and an open one.
 */
function validatePullRequests(ctx: PrepareContext): Listed[] {
  const list = Array.isArray(ctx.ticket.pull_requests) ? ctx.ticket.pull_requests.filter(isUnmerged) : [];
  if (list.length === 0) return ctx.fail('nothing to review: the ticket has no pull request that is not merged (a code run opens them; by hand: --from, --input or --pr)');
  const errors: string[] = [];
  const targets: Listed[] = [];
  for (const pr of list) {
    const repository: unknown = pr?.repository;
    const url: unknown = pr?.url;
    if (typeof repository !== 'string' || !REPOSITORY.test(repository)) {
      errors.push(`bad repository name: ${JSON.stringify(repository)}`);
      continue;
    }
    if ((repository.split('/')[0] as string).toLowerCase() !== ctx.owner.toLowerCase()) {
      errors.push(`${repository} is not in the ${ctx.owner} organization`);
      continue;
    }
    const prefix = `https://${ctx.settings.githubHost}/${repository}/pull/`.toLowerCase();
    const number = typeof url === 'string' && url.toLowerCase().startsWith(prefix) ? Number(url.slice(prefix.length)) : NaN;
    if (!Number.isInteger(number) || number <= 0 || number !== pr.number) {
      errors.push(`${repository}: the pull request URL must look like https://${ctx.settings.githubHost}/${repository}/pull/<its number>`);
      continue;
    }
    if (targets.some((t) => t.repository.toLowerCase() === repository.toLowerCase())) errors.push(`${repository}: more than one pull request in the same repository`);
    else targets.push({ repository, number, url: url as string });
  }
  if (errors.length) ctx.fail(`cannot review the ticket's pull requests: ${errors.join('; ')}`);
  return targets;
}

function repositoryNames(list: Listed[]): string[] {
  const names: string[] = list.map((pr) => pr.repository.split('/')[1] ?? '');

  return names;
}

function isOpen({ details }: Checked): boolean {
  const open: boolean = details.state === 'open';

  return open;
}

function stateOf({ details }: Checked): string {
  const state: string = details.merged ? 'merged' : String(details.state);

  return state;
}

async function readPullRequest(ctx: PrepareContext, tokenFile: string, pr: Listed): Promise<Checked> {
  const details: PullRequestOnGitHub = await ctx.github(tokenFile, `/repos/${pr.repository}/pulls/${pr.number}`);
  const checked: Checked = { pr, details };

  return checked;
}

// NOTE: only GitHub knows which pull requests are merged or closed; the token that asks reads pull requests only and never reaches the agent
async function openPullRequests(ctx: PrepareContext, listed: Listed[]): Promise<Checked[]> {
  const token: string = await ctx.mintToken(PULL_REQUEST_READ_PERMISSIONS, repositoryNames(listed));
  const all: Checked[] = await ctx.withTempToken(token, (tokenFile) => Promise.all(listed.map((pr) => readPullRequest(ctx, tokenFile, pr))));
  const open: Checked[] = all.filter(isOpen);
  const skipped: Checked[] = all.filter((one) => !isOpen(one));

  for (const one of skipped) ctx.log(`${one.pr.url} is ${stateOf(one)}: not reviewing it`);

  if (!open.length) ctx.fail('nothing to review: no pull request of the ticket is open');

  return open;
}

// NOTE: the clone is checked out at the pull request's head, so the agent reads the code as proposed
async function checkOut(ctx: PrepareContext, tokenFile: string, { pr, details }: Checked): Promise<Target> {
  const base: string = details.base?.ref ?? '';

  if (!base) ctx.fail(`${pr.url}: GitHub did not return the base branch`);

  const record: RepoRecord = await ctx.cloneRepo({ tokenFile, repository: pr.repository, access: 'read', base });
  const cwd: string = `${ctx.settings.workspace}/${record.dir}`;
  const target: Target = { ...pr, dir: record.dir, base, head_sha: details.head?.sha ?? '' };

  await ctx.git(['fetch', '--quiet', '--depth', '50', 'origin', `pull/${pr.number}/head:pr-${pr.number}`], { cwd, tokenFile });
  await ctx.git(['checkout', '--quiet', `pr-${pr.number}`], { cwd });

  return target;
}

function toReview({ repository, number, verdict }: Judged): Review {
  const review: Review = { repository, number, verdict };

  return review;
}

function toDetails({ repository, number, url, summary, review_url }: Judged): ReviewDetails {
  const details: ReviewDetails = { repository, number, url, summary, review_url };

  return details;
}

// NOTE: matched on the pull request, never on the position in the list
function urlOf(details: ReviewDetails[], review: Review): string {
  const found: ReviewDetails | undefined = details.find((one) => one.repository === review.repository && one.number === review.number);
  const url: string = found?.url ?? `${review.repository}#${review.number}`;

  return url;
}

async function latestReview(ctx: RunContext, target: Target, appLogin: string): Promise<any | null> {
  // A review counts when the App posted it during this run (one minute of clock drift allowed).
  // Other bots review pull requests too, so the author must be the App itself.
  const since = Date.parse(ctx.startedAt) - 60_000;
  let found: any | null = null;
  for (let page = 1; page <= 10; page++) {
    const reviews = await ctx.github(`/repos/${target.repository}/pulls/${target.number}/reviews?per_page=100&page=${page}`);
    if (!Array.isArray(reviews)) break;
    for (const review of reviews) {
      const byApp = typeof review?.user?.login === 'string' && review.user.login.toLowerCase() === appLogin;
      if (byApp && review.submitted_at && Date.parse(review.submitted_at) >= since) found = review;
    }
    if (reviews.length < 100) break;
  }
  return found;
}

// NOTE: an entry of _output/review.json as the model wrote it; its fields are checked before they are used
type Written = Record<string, unknown>;

function isWritten(value: unknown): value is Written {
  const written: boolean = typeof value === 'object' && value !== null && !Array.isArray(value);

  return written;
}

function isVerdict(value: unknown): value is Verdict {
  const verdict: boolean = typeof value === 'string' && VERDICTS.some((known) => known === value);

  return verdict;
}

// NOTE: the model names the repository as its instructions say: `repository`, or `repo` in forge's reviewer prompt
function isFor(written: Written, target: Target): boolean {
  const names: unknown[] = [written.repository, written.repo];
  const matches: boolean = names.some((name) => typeof name === 'string' && name.toLowerCase() === target.repository.toLowerCase());

  return matches;
}

function writtenFor(reviews: unknown[], target: Target): Written | undefined {
  const written: Written | undefined = reviews.filter(isWritten).find((entry) => isFor(entry, target));

  return written;
}

function summaryOf(written: Written): string {
  const summary: string = typeof written.summary === 'string' ? written.summary : '';

  return summary;
}

const review: AgentType = {
  async prepare(ctx) {
    const listed: Listed[] = validatePullRequests(ctx);
    const login: string = await ctx.appLogin();
    const open: Checked[] = await openPullRequests(ctx, listed);
    const names: string[] = repositoryNames(open.map(({ pr }) => pr));

    // NOTE: who the agent's reviews will be posted as, kept where the agent cannot edit it
    ctx.writeMeta('app-login', login);
    ctx.log(`minting a review token (read code, write pull requests) for: ${names.join(' ')}`);

    const token: string = await ctx.mintToken(REVIEW_PERMISSIONS, names);
    const tokenFile: string = await ctx.writeRunToken(token);
    const targets: Target[] = [];

    // NOTE: one at a time, because every clone adds itself to the same repos.json
    for (const one of open) {
      const target: Target = await checkOut(ctx, tokenFile, one);

      targets.push(target);
    }

    const json: string = JSON.stringify(targets, null, 2);

    ctx.writeMeta('pull-requests.json', json);
    ctx.writeInputFile('pull-requests.json', json);
  },

  permissions() {
    // The token cannot push. These rules keep the agent to commenting: it must not approve,
    // block, merge, close or edit a pull request.
    return [
      { action: 'shell', resource: '*git push*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr merge*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr close*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr ready*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr edit*', effect: 'deny' },
      // Reviews go through gh api, which can carry inline comments; gh pr review cannot.
      { action: 'shell', resource: '*gh pr review*', effect: 'deny' },
      { action: 'shell', resource: '*gh repo *', effect: 'deny' },
      // gh api only for review threads (skills/review-threads): post a review, reply, resolve.
      { action: 'shell', resource: '*gh api *', effect: 'deny' },
      { action: 'shell', resource: '*gh api graphql *', effect: 'allow' },
      { action: 'shell', resource: '*gh api repos/*/pulls/*/reviews *', effect: 'allow' },
      // A seat belt only: a query or review body read from a file hides these words, and the
      // App can't approve a pull request it opened anyway. The token is the real control.
      { action: 'shell', resource: '*mergePullRequest*', effect: 'deny' },
      { action: 'shell', resource: '*closePullRequest*', effect: 'deny' },
      { action: 'shell', resource: '*markPullRequestReadyForReview*', effect: 'deny' },
      { action: 'shell', resource: '*updatePullRequest*', effect: 'deny' },
      { action: 'shell', resource: '*APPROVE*', effect: 'deny' },
      { action: 'shell', resource: '*REQUEST_CHANGES*', effect: 'deny' },
    ];
  },

  prompt(ctx) {
    const targets = JSON.parse(ctx.readMeta('pull-requests.json') ?? '[]') as Target[];
    const lines = [
      'The text above says what the pull requests are supposed to achieve.',
      '',
      'Run context (automated, no human is watching):',
      `- You are in ${ctx.settings.workspace}. The pull requests to review, each checked out at its head commit:`,
      ...targets.map((t) => `    ${t.dir}/   ${t.url}   (into ${t.base})`),
      '- See the change of a pull request with:  gh pr diff <url>',
      '  Read its description and discussion with:  gh pr view <url> --comments',
      '- Use the checkout to read the surrounding code and to run the build and tests. Do not change code.',
      '- Your review-threads skill has every gh api call below. Use it.',
      '- Before reviewing, list each pull request\'s review threads. Earlier review rounds opened threads as',
      `  ${(ctx.readMeta('app-login') ?? '').trim()}; the coding agent replies on them when it fixes one. For each unresolved thread you opened`,
      '  that has a reply: resolve it if the fix holds, otherwise reply saying why it does not (it stays a',
      '  finding). Never resolve a thread a person opened.',
      '- Post exactly one review on each pull request: event COMMENT, your findings as inline comments on the',
      '  lines they are about. Never approve, request changes, merge, close or edit a pull request.',
      '- Write your verdicts to _output/review.json, in the format your instructions describe.',
      '  The run is incomplete if a pull request has no review on GitHub or no verdict in that file.',
      '- Nobody can answer questions. Make reasonable decisions and say what you assumed.',
      '- End with a short final message: one line per pull request with your verdict.',
    ];
    return lines.join('\n');
  },

  async result(ctx) {
    const targets = JSON.parse(ctx.readMeta('pull-requests.json') ?? '[]') as Target[];
    const appLogin = (ctx.readMeta('app-login') ?? '').trim().toLowerCase();
    if (!appLogin) ctx.fail('prepare did not record the GitHub App\'s login');
    const text = ctx.readOutputFile('review.json');
    if (!text?.trim()) ctx.fail('the agent did not write _output/review.json');
    let parsed: any;
    try {
      parsed = JSON.parse(text as string);
    } catch {
      ctx.fail('_output/review.json is not valid JSON');
    }
    if (!Array.isArray(parsed?.reviews)) ctx.fail('_output/review.json: "reviews" must be a list');

    const judged: Judged[] = [];
    const missing: ReviewResult['missing'] = [];
    for (const target of targets) {
      const written = writtenFor(parsed.reviews, target);
      const verdict: unknown = written?.verdict;
      const posted = await latestReview(ctx, target, appLogin);
      let problem = '';
      if (!posted) problem = 'has no review on GitHub from this run';
      else if (!written) problem = 'has no entry in _output/review.json';
      else if (!isVerdict(verdict)) problem = `has an unknown verdict in _output/review.json (use: ${VERDICTS.join(', ')})`;
      if (problem || !written || !isVerdict(verdict)) {
        missing.push({ repository: target.repository, url: target.url, problem });
        ctx.log(`WARNING: ${target.url} ${problem}`);
        continue;
      }
      judged.push({ repository: target.repository, number: target.number, url: target.url, verdict, summary: summaryOf(written), review_url: String(posted.html_url ?? '') });
      ctx.log(`review: ${target.url} -> ${verdict}`);
    }

    const result: ReviewResult = { reviews: judged.map(toReview), details: judged.map(toDetails), missing };
    if (missing.length) {
      return { result, status: 'incomplete', message: `review missing: ${missing.map((m) => `${m.url} ${m.problem}`).join('; ')}` };
    }
    const verdicts: string = judged.map((one) => `${one.url} ${one.verdict}`).join(' ');

    return { result, message: verdicts };
  },

  show(_ctx, result) {
    const { reviews, details } = result as ReviewResult;
    return ['Reviews:', ...reviews.map((r) => `  [${r.verdict}] ${urlOf(details, r)}`)].join('\n');
  },
};

export default review;
