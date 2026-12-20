// Agent type "code": implement a plan and open draft pull requests.
//   GitHub access: WRITE on the ticket's repositories only: the ones its plan run named.
//                  A repository to read only (fix mode, or one named by hand) is cloned for it;
//                  the agent gets no token for that one.
//   Input:         the ticket: its repositories and, once a code run opened them, its pull requests.
//                  The plan is in the task, and among the ticket's artifacts.
//                  Fix mode: the ticket has pull requests that are not merged, so an earlier code run
//                  opened them and this run was asked for changes. It pushes to their branches and
//                  fixes their unresolved review threads instead of opening new ones.
//   Output:        result = { branch, pull_requests: [{ repository, number, url }], unpublished: [...] }
//                  NOTE: forge refuses a report whose pull request has any other field.
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from '../../src/index.ts';
import type { AgentType, PermissionRule, PrepareContext, RepoRecord, RunContext, TicketArtifact, TicketPullRequest } from '../../src/index.ts';

// NOTE: a pull request as the run reports it; forge's contract fixes these three fields
export interface PullRequest {
  repository: string;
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
  unpublished: { repository: string; problem: string }[];
}

// NOTE: a repository to clone: `base` is the branch to start from, null for its default branch
interface Target {
  repo: string;
  base: string | null;
}

// NOTE: a pull request an earlier code run opened and this run fixes; `repo` is spelled as the ticket's repositories spell it
interface OpenPullRequest {
  repo: string;
  number: number;
  url: string;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
/** Fix mode's GitHub calls. In the image root owns it, so the model cannot change it. */
const REVIEW_THREADS = `${import.meta.dirname}/review-threads.mjs`;

const repoName = (repo: string): string => repo.split('/')[1] as string;
const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// NOTE: why a repository name cannot be used, or '' when it can; `taken` are the names already accepted
function repoProblem(ctx: PrepareContext, repo: unknown, taken: string[]): string {
  if (typeof repo !== 'string' || !REPO.test(repo)) return `bad repository name: ${JSON.stringify(repo)}`;
  if (!sameRepo(repo.split('/')[0] as string, ctx.owner)) return `${repo} is not in the ${ctx.owner} organization`;
  if (taken.some((other) => sameRepo(other, repo))) return `${repo} is listed more than once`;
  return '';
}

/** The ticket decides which repositories get a write token, so every entry is checked strictly. */
function validateRepositories(ctx: PrepareContext): { write: Target[]; read: Target[] } {
  const { repositories, bases = {}, reference_repositories: reference = [] } = ctx.ticket;
  if (!Array.isArray(repositories) || repositories.length === 0) {
    return ctx.fail('nothing to change: the ticket lists no repositories (its plan run names them; by hand: --from, --input or --repo)');
  }
  const errors: string[] = [];
  const taken: string[] = [];
  const targets = (list: unknown[]): Target[] => {
    const accepted: Target[] = [];
    for (const repo of list) {
      const problem = repoProblem(ctx, repo, taken);
      const base = typeof repo === 'string' ? (bases[repo] ?? null) : null;
      if (problem) errors.push(problem);
      else if (base !== null && !BRANCH.test(base)) errors.push(`${repo}: bad base branch`);
      else accepted.push({ repo: repo as string, base });
      if (!problem) taken.push(repo as string);
    }
    return accepted;
  };
  const write = targets(repositories);
  const read = targets(reference);
  if (errors.length) ctx.fail(`cannot use the ticket's repositories: ${errors.join('; ')}`);
  return { write, read };
}

const isUnmerged = (pr: TicketPullRequest): boolean => !pr.merged;

/**
 * Fix mode's input decides which branches get pushed to, so it is checked as strictly as the
 * repositories: each pull request is in one of them, and its URL is that repository's.
 */
function validatePullRequests(ctx: PrepareContext, write: Target[]): OpenPullRequest[] {
  const errors: string[] = [];
  const open: OpenPullRequest[] = [];
  for (const pr of ctx.ticket.pull_requests.filter(isUnmerged)) {
    const target = write.find((t) => typeof pr.repository === 'string' && sameRepo(t.repo, pr.repository));
    const prefix = `https://${ctx.settings.githubHost}/${target?.repo}/pull/`.toLowerCase();
    if (!target) errors.push(`not a repository of the ticket: ${JSON.stringify(pr.repository)}`);
    else if (typeof pr.url !== 'string' || pr.url.toLowerCase() !== `${prefix}${pr.number}`) errors.push(`${target.repo}: bad pull request URL`);
    else if (open.some((other) => other.repo === target.repo)) errors.push(`${target.repo}: more than one open pull request`);
    else open.push({ repo: target.repo, number: pr.number, url: pr.url });
  }
  if (errors.length) ctx.fail(`cannot use the ticket's pull requests: ${errors.join('; ')}`);
  return open;
}

// NOTE: only GitHub knows the branch of a pull request, and whether it can still take a push
async function branchOfPullRequest(ctx: PrepareContext, tokenFile: string, pr: OpenPullRequest): Promise<string> {
  const found = await ctx.github(tokenFile, `/repos/${pr.repo}/pulls/${pr.number}`);
  const branch: unknown = found?.head?.ref;
  if (found?.state !== 'open') ctx.fail(`${pr.url} is ${found?.merged ? 'merged' : String(found?.state)} on GitHub: there is no open pull request to push fixes to`);
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return ctx.fail(`${pr.url}: bad branch: ${JSON.stringify(branch)}`);
  return branch;
}

/** Fix mode: the ticket has pull requests that are not merged. */
const isFix = (ctx: RunContext): boolean => ctx.ticket.pull_requests.some(isUnmerged);

/** The branch this run pushes to: the pull request's own in fix mode (the clone started from it), else agent/<run-id>. */
const branchOf = (ctx: RunContext, repo: RepoRecord): string => (isFix(ctx) ? repo.base : ctx.settings.branch);

// NOTE: the latest plan of the ticket: forge lists artifacts oldest first
function latestPlan(ctx: RunContext): TicketArtifact | undefined {
  const plan: TicketArtifact | undefined = ctx.ticket.artifacts.filter((artifact) => artifact.type === 'plan').at(-1);

  return plan;
}

// NOTE: the pull request of the run's branch as GitHub has it, not as the model reported it
async function pullRequestFor(ctx: RunContext, record: RepoRecord): Promise<PullRequestOnGitHub | null> {
  const { repo } = record;
  const owner = repo.split('/')[0] as string;
  const list = await ctx.github(`/repos/${repo}/pulls?head=${encodeURIComponent(`${owner}:${branchOf(ctx, record)}`)}&state=all&per_page=1`);
  const pr = Array.isArray(list) ? list[0] : undefined;
  if (!pr) return null;
  const found: PullRequestOnGitHub = {
    pr: { repository: repo, number: pr.number, url: pr.html_url },
    headSha: String(pr.head?.sha ?? ''),
    draft: Boolean(pr.draft),
    state: pr.merged_at ? 'merged' : pr.state,
  };

  return found;
}

const code: AgentType = {
  async prepare(ctx) {
    if (!ctx.task.trim()) ctx.fail('no task: the request gave none and the run\'s input has none');
    const { write: listed, read: reference } = validateRepositories(ctx);
    const open = validatePullRequests(ctx, listed);
    const fix = open.length > 0;
    // In fix mode only the repositories with an open pull request are changed; the rest are for reference.
    const write = fix ? listed.filter((t) => open.some((pr) => pr.repo === t.repo)) : listed;
    const read = [...listed.filter((t) => !write.includes(t)), ...reference];

    // One write token for exactly the repositories to change. The agent container gets this one.
    ctx.log(`minting a write token for: ${write.map((t) => repoName(t.repo)).join(' ')}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(WRITE_PERMISSIONS, write.map((t) => repoName(t.repo))));
    for (const pr of open) {
      // Fix mode checks out the pull request's branch itself: its commits are where the run starts.
      const branch = await branchOfPullRequest(ctx, tokenFile, pr);
      ctx.log(`fix mode: ${pr.url}, pushing to ${branch}`);
      await ctx.cloneRepo({ tokenFile, repo: pr.repo, access: 'write', base: branch, createBranch: false });
    }
    if (!fix) {
      for (const target of write) await ctx.cloneRepo({ tokenFile, repo: target.repo, access: 'write', base: target.base ?? undefined });
    }

    // A read-only token for the reference repositories. It never reaches the agent container.
    if (read.length) {
      ctx.log(`minting a read-only token for: ${read.map((t) => repoName(t.repo)).join(' ')}`);
      const readToken = await ctx.mintToken(READ_PERMISSIONS, read.map((t) => repoName(t.repo)));
      await ctx.withTempToken(readToken, async (readTokenFile) => {
        for (const target of read) await ctx.cloneRepo({ tokenFile: readTokenFile, repo: target.repo, access: 'read', base: target.base ?? undefined });
      });
    }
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
    if (!isFix(ctx)) return rules;
    // Fix mode lists review threads and replies on them through a script with fixed queries, so
    // gh api stays denied. Resolving is the next review's call, and merging is a person's.
    return [...rules, { action: 'external_directory', resource: `${import.meta.dirname}/*`, effect: 'allow' }];
  },

  prompt(ctx) {
    const { workspace, runId } = ctx.settings;
    const fix = isFix(ctx);
    const plan = latestPlan(ctx);
    // Fix mode has one branch per pull request; they are the same when one earlier run opened them all.
    const branches = [...new Set(ctx.repos.filter((r) => r.access === 'write').map((r) => branchOf(ctx, r)))].join(', ');
    const lines = ['Run context (automated, no human is watching):', `- You are in ${workspace}. Run id: ${runId}. The repositories for this task are cloned here:`];
    for (const r of ctx.repos) {
      lines.push(
        r.access !== 'write'
          ? `    ${r.dir}/   ${r.repo}   READ ONLY: for reference. You cannot push to it.`
          : fix
            ? `    ${r.dir}/   ${r.repo}   CHANGE IT: you are on branch ${branchOf(ctx, r)}, the branch of its open pull request.`
            : `    ${r.dir}/   ${r.repo}   CHANGE IT: you are on branch ${branchOf(ctx, r)} (created from ${r.base}). Open a pull request into ${r.base}.`,
      );
    }
    if (plan) {
      lines.push(
        `- The ticket's plan is in ${plan.file}. If the task above does not already carry it, read it first.`,
        '  Follow it. If the code shows the plan is wrong somewhere, do what is right and explain it in the pull request.',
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
        `       node ${REVIEW_THREADS} list <pull request url>`,
        '  2. Fix every unresolved thread tagged [blocker] or [should-fix], and every unresolved thread a person',
        '     opened. A [nit] is up to you. Don\'t change anything that no thread and no such section asks for.',
        `  3. Commit and push the branch you are on (${branches}). Don't open another pull request.`,
        '  4. Reply on every thread you handled: what you changed and the commit, or why you did not change it.',
        '     Write the reply to a file under /tmp and post it:',
        `       node ${REVIEW_THREADS} reply <thread id> /tmp/reply.md`,
        '  Never resolve a thread: the next review checks your fix and resolves it.',
        `- Push only to ${branches}.`,
      );
    } else {
      lines.push(
        `- You publish your own work: commit, push branch ${branches} and open a DRAFT pull request in every`,
        `  repository you changed, as your instructions describe. Push only to ${branches}.`,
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
    const fix = isFix(ctx);
    const changed = ctx.repos.filter((repo) => repo.access === 'write');
    // NOTE: in fix mode, the branch of the pull requests: one earlier run opened them all from the same one
    const branch = changed[0] ? branchOf(ctx, changed[0]) : ctx.settings.branch;
    const pullRequests: PullRequest[] = [];
    const unpublished: CodeResult['unpublished'] = [];

    for (const r of changed) {
      const dir = `${workspace}/${r.dir}`;
      const found = await pullRequestFor(ctx, r);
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
        unpublished.push({ repository: r.repo, problem });
        ctx.log(`WARNING: ${r.repo} ${problem}`);
      }
    }

    const result: CodeResult = { branch, pull_requests: pullRequests, unpublished };
    if (unpublished.length) {
      return { result, status: 'incomplete', message: `work left unpublished: ${unpublished.map((u) => `${u.repository} ${u.problem}`).join('; ')}` };
    }
    return { result, message: pullRequests.length ? pullRequests.map((pr) => pr.url).join(' ') : 'no changes' };
  },

  show(_ctx, result) {
    const { pull_requests: prs } = result as CodeResult;
    return ['Pull requests:', ...(prs.length ? prs.map((pr) => `  ${pr.repository}: ${pr.url}`) : ['  (none)'])].join('\n');
  },
};

export default code;
