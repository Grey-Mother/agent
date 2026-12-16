// Agent type "code": implement a plan and open draft pull requests.
//   GitHub access: WRITE on the plan's "write" repositories only. Its "read" repositories are
//                  cloned for it; the agent gets no token for them.
//   Input:         the plan agent's output (or a minimal one the launcher builds from --repo).
//                  Fix mode: forge adds result.fix = { branch, pull_requests: [{ repo, url }] }, the
//                  pull requests an earlier code run opened. The run then pushes to that branch and
//                  fixes the pull requests' unresolved review threads instead of opening new ones.
//   Output:        result = { branch, pull_requests: [{ repo, number, url }], unpublished: [...] }
//                  NOTE: forge refuses a report whose pull request has any other field.
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from '../../src/index.ts';
import type { AgentType, PermissionRule, PrepareContext, RunContext } from '../../src/index.ts';

// NOTE: a pull request as the run reports it; forge's contract fixes these three fields
export interface PullRequest {
  repo: string;
  number: number;
  url: string;
}

// NOTE: what GitHub says about the pull request now; draft and state change after the run, so they only go to the log
interface PullRequestOnGitHub {
  pr: PullRequest;
  headSha: string;
  draft: boolean;
  state: 'open' | 'closed' | 'merged';
}

function isOpenAndReady(found: PullRequestOnGitHub): boolean {
  const ready: boolean = found.state === 'open' && !found.draft;

  return ready;
}

export interface CodeResult {
  branch: string;
  pull_requests: PullRequest[];
  unpublished: { repo: string; problem: string }[];
}

interface PlanEntry {
  repo: string;
  access: 'read' | 'write';
  base: string | null;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** The plan decides which repositories get a write token, so every entry is checked strictly. */
function validatePlan(ctx: PrepareContext): PlanEntry[] {
  const repos = (ctx.input?.result as any)?.repos;
  if (!Array.isArray(repos) || repos.length === 0) return ctx.fail('cannot use this plan: it lists no repositories (result.repos)');
  const errors: string[] = [];
  const entries: PlanEntry[] = [];
  for (const entry of repos) {
    const repo: unknown = entry?.repo;
    if (typeof repo !== 'string' || !REPO.test(repo)) errors.push(`bad repository name: ${JSON.stringify(repo)}`);
    else if ((repo.split('/')[0] as string).toLowerCase() !== ctx.owner.toLowerCase()) errors.push(`${repo} is not in the ${ctx.owner} organization`);
    else if (entry.access !== 'write' && entry.access !== 'read') errors.push(`${repo}: access must be "write" or "read"`);
    else if (entry.base != null && (typeof entry.base !== 'string' || !BRANCH.test(entry.base))) errors.push(`${repo}: bad base branch`);
    else if (entries.some((e) => e.repo.toLowerCase() === repo.toLowerCase())) errors.push(`${repo} is listed more than once`);
    else entries.push({ repo, access: entry.access, base: entry.base ?? null });
  }
  if (!errors.length && !entries.some((e) => e.access === 'write')) errors.push('the plan has no repository to change (access "write")');
  if (errors.length) ctx.fail(`cannot use this plan: ${errors.join('; ')}`);
  return entries;
}

const repoName = (repo: string): string => repo.split('/')[1] as string;

interface Fix {
  branch: string;
  /** Lowercased owner/name of the repositories that have a pull request to fix. */
  repos: Set<string>;
}

/** Fix mode's input decides which branch gets pushed to, so it is checked as strictly as the plan. */
function fixOf(ctx: PrepareContext | RunContext): Fix | null {
  const fix = (ctx.input?.result as any)?.fix;
  if (fix == null) return null;
  const errors: string[] = [];
  if (typeof fix.branch !== 'string' || !BRANCH.test(fix.branch)) errors.push(`bad branch: ${JSON.stringify(fix.branch)}`);
  const list: unknown[] = Array.isArray(fix.pull_requests) ? fix.pull_requests : [];
  if (!list.length) errors.push('it lists no pull requests');
  const repos = new Set<string>();
  for (const pr of list as any[]) {
    const repo: unknown = pr?.repo;
    const prefix = typeof repo === 'string' ? `https://${ctx.settings.githubHost}/${repo}/pull/`.toLowerCase() : '';
    if (typeof repo !== 'string' || !REPO.test(repo)) errors.push(`bad repository name: ${JSON.stringify(repo)}`);
    else if (typeof pr.url !== 'string' || !pr.url.toLowerCase().startsWith(prefix)) errors.push(`${repo}: bad pull request URL`);
    else repos.add(repo.toLowerCase());
  }
  if (errors.length) ctx.fail(`cannot use this fix input: ${errors.join('; ')}`);
  return { branch: fix.branch, repos };
}

/** The branch this run pushes to: the pull requests' branch in fix mode, else agent/<run-id>. */
const branchOf = (ctx: RunContext): string => fixOf(ctx)?.branch ?? ctx.settings.branch;

// NOTE: the pull request of the run's branch as GitHub has it, not as the model reported it
async function pullRequestFor(ctx: RunContext, repo: string): Promise<PullRequestOnGitHub | null> {
  const owner = repo.split('/')[0] as string;
  const list = await ctx.github(`/repos/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branchOf(ctx)}`)}&state=all&per_page=1`);
  const pr = Array.isArray(list) ? list[0] : undefined;
  if (!pr) return null;
  const found: PullRequestOnGitHub = {
    pr: { repo, number: pr.number, url: pr.html_url },
    headSha: String(pr.head?.sha ?? ''),
    draft: Boolean(pr.draft),
    state: pr.merged_at ? 'merged' : pr.state,
  };

  return found;
}

const code: AgentType = {
  input: 'previous',

  async prepare(ctx) {
    if (!ctx.task.trim()) ctx.fail('no task: the plan has none and the request gave none');
    const entries = validatePlan(ctx);
    const fix = fixOf(ctx);
    if (fix) {
      const unknown = [...fix.repos].filter((repo) => !entries.some((e) => e.access === 'write' && e.repo.toLowerCase() === repo));
      if (unknown.length) ctx.fail(`cannot use this fix input: not a repository the plan changes: ${unknown.join(', ')}`);
      ctx.log(`fix mode: pushing to ${fix.branch}`);
    }
    // In fix mode only the repositories with a pull request are changed; the rest are for reference.
    const writable = (e: PlanEntry): boolean => e.access === 'write' && (!fix || fix.repos.has(e.repo.toLowerCase()));
    const write = entries.filter(writable);
    const read = entries.filter((e) => !writable(e));

    // One write token for exactly the repositories to change. The agent container gets this one.
    ctx.log(`minting a write token for: ${write.map((e) => repoName(e.repo)).join(' ')}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(WRITE_PERMISSIONS, write.map((e) => repoName(e.repo))));
    for (const entry of write) {
      // Fix mode checks out the pull request's branch itself: its commits are where the run starts.
      if (fix) await ctx.cloneRepo({ tokenFile, repo: entry.repo, access: 'write', base: fix.branch, createBranch: false });
      else await ctx.cloneRepo({ tokenFile, repo: entry.repo, access: 'write', base: entry.base ?? undefined });
    }

    // A read-only token for the reference repositories. It never reaches the agent container.
    if (read.length) {
      ctx.log(`minting a read-only token for: ${read.map((e) => repoName(e.repo)).join(' ')}`);
      const readToken = await ctx.mintToken(READ_PERMISSIONS, read.map((e) => repoName(e.repo)));
      await ctx.withTempToken(readToken, async (readTokenFile) => {
        for (const entry of read) await ctx.cloneRepo({ tokenFile: readTokenFile, repo: entry.repo, access: 'read', base: entry.base ?? undefined });
      });
    }

    // The plan, as files for the agent.
    const { plan_md: planMd, ...rest } = (ctx.input?.result ?? {}) as Record<string, unknown>;
    ctx.writeInputFile('plan.md', typeof planMd === 'string' ? planMd : '');
    ctx.writeInputFile('plan.json', JSON.stringify(rest, null, 2));
  },

  permissions(ctx) {
    // The agent pushes and opens pull requests itself. These rules are a seat belt, not the real
    // control: that is the token (only this run's repositories, 1 hour) plus branch protection.
    const rules: PermissionRule[] = [
      { action: 'shell', resource: '*git push*--force*', effect: 'deny' },
      { action: 'shell', resource: '*git push* -f*', effect: 'deny' },
      { action: 'shell', resource: '*git push*--delete*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr merge*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr ready*', effect: 'deny' },
      { action: 'shell', resource: '*gh repo *', effect: 'deny' },
      { action: 'shell', resource: '*gh api *', effect: 'deny' },
    ];
    if (!fixOf(ctx)) return rules;
    // Fix mode reads review threads and replies on them, so only those two calls are allowed.
    // Resolving is the next review's call, and merging is a person's. The last rule that matches wins.
    return [
      ...rules,
      { action: 'shell', resource: '*gh api graphql *reviewThreads*', effect: 'allow' },
      { action: 'shell', resource: '*gh api graphql *addPullRequestReviewThreadReply*', effect: 'allow' },
      // A query read from a file or stdin hides what it does.
      { action: 'shell', resource: '*gh api *query=@*', effect: 'deny' },
      { action: 'shell', resource: '*gh api *--input*', effect: 'deny' },
      { action: 'shell', resource: '*AutoMerge*', effect: 'deny' },
      { action: 'shell', resource: '*enqueuePullRequest*', effect: 'deny' },
      { action: 'shell', resource: '*resolveReviewThread*', effect: 'deny' },
      { action: 'shell', resource: '*mergePullRequest*', effect: 'deny' },
      { action: 'shell', resource: '*closePullRequest*', effect: 'deny' },
      { action: 'shell', resource: '*markPullRequestReadyForReview*', effect: 'deny' },
    ];
  },

  prompt(ctx) {
    const { workspace, runId } = ctx.settings;
    const branch = branchOf(ctx);
    const fix = fixOf(ctx);
    const lines = ['Run context (automated, no human is watching):', `- You are in ${workspace}. Run id: ${runId}. The repositories for this task are cloned here:`];
    for (const r of ctx.repos) {
      lines.push(
        r.access !== 'write'
          ? `    ${r.dir}/   ${r.repo}   READ ONLY: for reference. You cannot push to it.`
          : fix
            ? `    ${r.dir}/   ${r.repo}   CHANGE IT: you are on branch ${branch}, the branch of its open pull request.`
            : `    ${r.dir}/   ${r.repo}   CHANGE IT: you are on branch ${branch} (created from ${r.base}). Open a pull request into ${r.base}.`,
      );
    }
    if ((ctx.input?.result as any)?.plan_md) {
      lines.push(
        '- The plan to implement is in _input/plan.md (repository list: _input/plan.json). Read it first and follow it.',
        '  If the code shows the plan is wrong somewhere, do what is right and explain it in the pull request.',
      );
    }
    lines.push('- Each repository may have its own AGENTS.md, CONTRIBUTING.md or README. Follow them.');
    if (fix) {
      lines.push(
        '- FIX MODE. An earlier run implemented the plan and opened the pull requests; reviewers (an agent and',
        '  people) left review threads on them. Your job is the unresolved threads, not the plan again.',
        '  If the task has a "Changes requested at code review" section, a person asked for those changes at',
        '  forge\'s code review gate: make them as well, and say in your final message what you changed.',
        '  1. List each pull request\'s review threads:',
        '       gh api graphql -f owner=<owner> -f name=<name> -F number=<number> -f query=\'query($owner: String!, $name: String!, $number: Int!) {',
        '         repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) {',
        '         nodes { id isResolved path line comments(first: 50) { nodes { author { login } body } } } } } } }\'',
        '  2. Fix every unresolved thread tagged [blocker] or [should-fix], and every unresolved thread a person',
        '     opened. A [nit] is up to you. Don\'t change anything that no thread and no such section asks for.',
        `  3. Commit and push ${branch}. Don't open another pull request.`,
        '  4. Reply on every thread you handled: what you changed and the commit, or why you did not change it.',
        '     Write the reply to a file under /tmp and post it:',
        '       gh api graphql -f thread=<thread id> -F body=@/tmp/reply.md -f query=\'mutation($thread: ID!, $body: String!) {',
        '         addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { url } } }\'',
        '  Never resolve a thread: the next review checks your fix and resolves it.',
        `- Push only to ${branch}.`,
      );
    } else {
      lines.push(
        `- You publish your own work: commit, push branch ${branch} and open a DRAFT pull request in every`,
        `  repository you changed, as your instructions describe. Push only to ${branch}.`,
      );
    }
    lines.push(
      '- You have no access to any other repository. If you need one, say so in the pull requests.',
      '- Nobody can answer questions. Make reasonable decisions and list them under Notes.',
      '- End with a final message that lists every pull request URL and the order to merge them.',
    );
    return lines.join('\n');
  },

  async result(ctx) {
    const { workspace } = ctx.settings;
    const branch = branchOf(ctx);
    const fix = fixOf(ctx);
    const pullRequests: PullRequest[] = [];
    const unpublished: CodeResult['unpublished'] = [];

    for (const r of ctx.repos.filter((repo) => repo.access === 'write')) {
      const dir = `${workspace}/${r.dir}`;
      const found = await pullRequestFor(ctx, r.repo);
      const pr = found?.pr;
      const dirty = (await ctx.git(['status', '--porcelain'], dir)).stdout.trim() !== '';
      const head = (await ctx.git(['rev-parse', 'HEAD'], dir)).stdout.trim();
      let problem = '';
      if (dirty) {
        problem = 'has changes that were not committed';
      } else if (!found && head !== r.baseSha) {
        problem = 'has commits but no pull request';
      } else if (found && found.headSha !== head) {
        // "Pushed" is what GitHub has at the pull request's head. Asking the clone's remote
        // would go through .git/config, which the model can edit.
        problem = 'has commits that were not pushed';
      }
      // Reported, not enforced: a run may answer every thread without a change worth making.
      if (fix && !problem && head === r.baseSha) ctx.log(`WARNING: fix mode pushed nothing to ${r.repo}`);
      if (found && pr) {
        const draft: string = found.draft ? ', draft' : '';

        pullRequests.push(pr);
        ctx.log(`pull request: ${pr.url} (${found.state}${draft})`);
        // NOTE: logged, not enforced: some repositories cannot have draft pull requests at all
        if (isOpenAndReady(found)) ctx.log(`WARNING: ${pr.url} is not a draft`);
      }
      if (problem) {
        unpublished.push({ repo: r.repo, problem });
        ctx.log(`WARNING: ${r.repo} ${problem}`);
      }
    }

    const result: CodeResult = { branch, pull_requests: pullRequests, unpublished };
    if (unpublished.length) {
      return { result, status: 'incomplete', message: `work left unpublished: ${unpublished.map((u) => `${u.repo} ${u.problem}`).join('; ')}` };
    }
    return { result, message: pullRequests.length ? pullRequests.map((pr) => pr.url).join(' ') : 'no changes' };
  },

  show(_ctx, result) {
    const { pull_requests: prs } = result as CodeResult;
    return ['Pull requests:', ...(prs.length ? prs.map((pr) => `  ${pr.repo}: ${pr.url}`) : ['  (none)'])].join('\n');
  },
};

export default code;
