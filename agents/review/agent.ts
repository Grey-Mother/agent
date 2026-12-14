// Agent type "review": review the pull requests the code agent opened.
//   GitHub access: read code, write on pull requests only (enough to post a review, not to push),
//                  on the repositories of those pull requests that are still open
//   Input:         the code agent's output (or a minimal one the launcher builds from --pr)
//   Output:        result = { reviews: [{ repo, number, verdict }], details: [{ repo, number, url, summary, review_url }], missing: [...] }
//                  A review has exactly these three fields: forge checks the list and refuses a
//                  report whose items carry anything else. The rest is in `details`, and each
//                  review on GitHub is reported as an artifact, a link forge puts on the ticket.
// The agent only comments. Its verdict goes into the result, for whoever runs the factory to act
// on; it never approves or blocks a pull request on GitHub.
import { READ_PERMISSIONS, REVIEW_PERMISSIONS } from '../../src/index.ts';
import type { AgentType, PrepareContext, RunArtifact, RunContext } from '../../src/index.ts';

export type Verdict = 'approve' | 'request_changes' | 'comment';

/** The verdict on one pull request. Forge's contract fixes these fields. */
export interface Review {
  repo: string;
  number: number;
  verdict: Verdict;
}

/** What forge's contract has no field for, per reviewed pull request. */
export interface ReviewDetails {
  repo: string;
  number: number;
  url: string;
  summary: string;
  /** The review this run posted on GitHub. */
  review_url: string;
}

export interface ReviewResult {
  reviews: Review[];
  details: ReviewDetails[];
  missing: { repo: string; url: string; problem: string }[];
}

interface Target {
  repo: string;
  number: number;
  url: string;
  dir: string;
  base: string;
  head_sha: string;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VERDICTS: Verdict[] = ['approve', 'request_changes', 'comment'];

/** The code agent's output decides which repositories get a token, so every entry is checked strictly. */
function validatePullRequests(ctx: PrepareContext): { repo: string; number: number; url: string }[] {
  const list = (ctx.input?.result as any)?.pull_requests;
  if (!Array.isArray(list) || list.length === 0) return ctx.fail('nothing to review: the input lists no pull requests (result.pull_requests)');
  const errors: string[] = [];
  const targets: { repo: string; number: number; url: string }[] = [];
  for (const pr of list) {
    const repo: unknown = pr?.repo;
    const url: unknown = pr?.url;
    if (typeof repo !== 'string' || !REPO.test(repo)) {
      errors.push(`bad repository name: ${JSON.stringify(repo)}`);
      continue;
    }
    if ((repo.split('/')[0] as string).toLowerCase() !== ctx.owner.toLowerCase()) {
      errors.push(`${repo} is not in the ${ctx.owner} organization`);
      continue;
    }
    const prefix = `https://${ctx.settings.githubHost}/${repo}/pull/`.toLowerCase();
    const number = typeof url === 'string' && url.toLowerCase().startsWith(prefix) ? Number(url.slice(prefix.length)) : NaN;
    if (!Number.isInteger(number) || number <= 0) {
      errors.push(`${repo}: the pull request URL must look like https://${ctx.settings.githubHost}/${repo}/pull/<number>`);
      continue;
    }
    if (targets.some((t) => t.repo.toLowerCase() === repo.toLowerCase())) errors.push(`${repo}: more than one pull request in the same repository`);
    else targets.push({ repo, number, url: url as string });
  }
  if (errors.length) ctx.fail(`cannot review this input: ${errors.join('; ')}`);
  return targets;
}

async function latestReview(ctx: RunContext, target: Target, appLogin: string): Promise<any | null> {
  // A review counts when the App posted it during this run (one minute of clock drift allowed).
  // Other bots review pull requests too, so the author must be the App itself.
  const since = Date.parse(ctx.startedAt) - 60_000;
  let found: any | null = null;
  for (let page = 1; page <= 10; page++) {
    const reviews = await ctx.github(`/repos/${target.repo}/pulls/${target.number}/reviews?per_page=100&page=${page}`);
    if (!Array.isArray(reviews)) break;
    for (const review of reviews) {
      const byApp = typeof review?.user?.login === 'string' && review.user.login.toLowerCase() === appLogin;
      if (byApp && review.submitted_at && Date.parse(review.submitted_at) >= since) found = review;
    }
    if (reviews.length < 100) break;
  }
  return found;
}

const review: AgentType = {
  input: 'previous',

  async prepare(ctx) {
    const listed = validatePullRequests(ctx);
    // Who the agent's reviews will be posted as, kept where the agent cannot edit it.
    ctx.writeMeta('app-login', await ctx.appLogin());
    const names = (list: { repo: string }[]): string[] => list.map((pr) => pr.repo.split('/')[1] as string);

    // Merged and closed pull requests need no review. GitHub knows which those are; the input
    // does not say. A read-only token asks, and never reaches the agent container.
    const open: { pr: (typeof listed)[number]; details: any }[] = [];
    await ctx.withTempToken(await ctx.mintToken(READ_PERMISSIONS, names(listed)), async (readTokenFile) => {
      for (const pr of listed) {
        const details = await ctx.github(readTokenFile, `/repos/${pr.repo}/pulls/${pr.number}`);
        if (typeof details?.state === 'string' && details.state !== 'open') ctx.log(`${pr.url} is ${details.merged ? 'merged' : details.state}: not reviewing it`);
        else open.push({ pr, details });
      }
    });
    if (!open.length) ctx.fail('nothing to review: no pull request in the input is open');

    const reviewed = names(open.map(({ pr }) => pr));
    ctx.log(`minting a review token (read code, write pull requests) for: ${reviewed.join(' ')}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(REVIEW_PERMISSIONS, reviewed));

    const targets: Target[] = [];
    for (const { pr, details } of open) {
      const base: unknown = details?.base?.ref;
      if (typeof base !== 'string' || !base) ctx.fail(`${pr.url}: GitHub did not return the base branch`);
      const record = await ctx.cloneRepo({ tokenFile, repo: pr.repo, access: 'read', base: base as string });
      const cwd = `${ctx.settings.workspace}/${record.dir}`;
      // Check out the pull request's head, so the agent reads the code as proposed.
      await ctx.git(['fetch', '--quiet', '--depth', '50', 'origin', `pull/${pr.number}/head:pr-${pr.number}`], { cwd, tokenFile });
      await ctx.git(['checkout', '--quiet', `pr-${pr.number}`], { cwd });
      targets.push({ ...pr, dir: record.dir, base: base as string, head_sha: String(details?.head?.sha ?? '') });
    }
    ctx.writeMeta('pull-requests.json', JSON.stringify(targets, null, 2));
    ctx.writeInputFile('pull-requests.json', JSON.stringify(targets, null, 2));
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
      'The text above is the task the pull requests were written for.',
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

    const reviews: Review[] = [];
    const details: ReviewDetails[] = [];
    const artifacts: RunArtifact[] = [];
    const missing: ReviewResult['missing'] = [];
    for (const target of targets) {
      const written = (parsed.reviews as any[]).find((r) => typeof r?.repo === 'string' && r.repo.toLowerCase() === target.repo.toLowerCase());
      const posted = await latestReview(ctx, target, appLogin);
      let problem = '';
      if (!posted) problem = 'has no review on GitHub from this run';
      else if (!written) problem = 'has no entry in _output/review.json';
      else if (!VERDICTS.includes(written.verdict)) problem = `has an unknown verdict in _output/review.json (use: ${VERDICTS.join(', ')})`;
      if (problem) {
        missing.push({ repo: target.repo, url: target.url, problem });
        ctx.log(`WARNING: ${target.url} ${problem}`);
        continue;
      }
      const reviewUrl = String(posted.html_url ?? '');
      reviews.push({ repo: target.repo, number: target.number, verdict: written.verdict });
      details.push({ repo: target.repo, number: target.number, url: target.url, summary: String(written.summary ?? ''), review_url: reviewUrl });
      // The review itself, as a link on the ticket. The name is built here, not from the model's text.
      artifacts.push({ type: 'link', name: `Review of ${target.repo}#${target.number}: ${written.verdict}`, url: reviewUrl });
      ctx.log(`review: ${target.url} -> ${written.verdict}`);
    }

    const result: ReviewResult = { reviews, details, missing };
    if (missing.length) {
      return { result, artifacts, status: 'incomplete', message: `review missing: ${missing.map((m) => `${m.url} ${m.problem}`).join('; ')}` };
    }
    return { result, artifacts, message: details.map((d, i) => `${d.url} ${reviews[i]?.verdict}`).join(' ') };
  },

  show(_ctx, result) {
    const { reviews, details } = result as ReviewResult;
    return ['Reviews:', ...reviews.map((r, i) => `  [${r.verdict}] ${details[i]?.url}`)].join('\n');
  },
};

export default review;
