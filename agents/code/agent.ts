// Agent type "code": implement a plan and open draft pull requests.
//   GitHub access: WRITE on the ticket's repositories only: the ones its plan run named.
//                  A repository to read only (fix mode, or one named by hand) is cloned for it;
//                  the agent gets no token for that one.
//   Input:         the ticket: its repositories and, once a code run opened them, its pull requests.
//                  The plan is in the task, and among the ticket's artifacts.
//                  Fix mode: the ticket has pull requests that are still open on GitHub, so an earlier
//                  code run opened them and this run was asked for changes. It pushes to their
//                  branches and fixes their unresolved review threads instead of opening new ones.
//   Output:        result = { branch, pull_requests: [{ repository, number, url }], unpublished: [...] }
//                  NOTE: forge refuses a report whose pull request has any other field.
import { PULL_REQUEST_READ_PERMISSIONS, READ_PERMISSIONS, WRITE_PERMISSIONS } from '../../src/index.ts';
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
  repository: string;
  base: string | null;
}

// NOTE: the repositories of a list that can be used, and why the others cannot
interface Targets {
  accepted: Target[];
  errors: string[];
}

// NOTE: a pull request of the ticket that forge has not seen merged; `repository` is spelled as the ticket's repositories spell it
interface ListedPullRequest {
  repository: string;
  number: number;
  url: string;
}

// NOTE: a pull request this run fixes: open on GitHub, with the branch the run pushes to
interface OpenPullRequest extends ListedPullRequest {
  branch: string;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
/** Fix mode's GitHub calls. In the image root owns it, so the model cannot change it. */
const REVIEW_THREADS = `${import.meta.dirname}/review-threads.mjs`;
// NOTE: prepare's decision on fix mode, where the agent container reads it and the model cannot change it
const FIX_FILE: string = 'fix-pull-requests.json';

const nameOf = (repository: string): string => repository.split('/')[1] as string;
const sameRepository = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function isRepositoryName(value: unknown): value is string {
  const name: boolean = typeof value === 'string' && REPOSITORY.test(value);

  return name;
}

// NOTE: why a repository name cannot be used, or '' when it can; `taken` are the names already accepted
function repositoryProblem(ctx: PrepareContext, repository: string, taken: Target[]): string {
  if (!sameRepository(repository.split('/')[0] as string, ctx.owner)) return `${repository} is not in the ${ctx.owner} organization`;
  if (taken.some((other) => sameRepository(other.repository, repository))) return `${repository} is listed more than once`;
  return '';
}

// NOTE: `taken` are the repositories other lists already claimed: a repository is cloned once
function targetsOf(ctx: PrepareContext, list: unknown[], bases: Record<string, string>, taken: Target[]): Targets {
  const accepted: Target[] = [];
  const errors: string[] = [];
  for (const repository of list) {
    if (!isRepositoryName(repository)) {
      errors.push(`bad repository name: ${JSON.stringify(repository)}`);
      continue;
    }
    const base: string | null = bases[repository] ?? null;
    const problem: string = repositoryProblem(ctx, repository, [...taken, ...accepted]);
    if (problem) errors.push(problem);
    else if (base !== null && !BRANCH.test(base)) errors.push(`${repository}: bad base branch`);
    else accepted.push({ repository, base });
  }
  const targets: Targets = { accepted, errors };

  return targets;
}

/** The ticket decides which repositories get a write token, so every entry is checked strictly. */
function validateRepositories(ctx: PrepareContext): { write: Target[]; read: Target[] } {
  const { repositories, bases = {}, reference_repositories: reference = [] } = ctx.ticket;
  if (!Array.isArray(repositories) || repositories.length === 0) {
    return ctx.fail('nothing to change: the ticket lists no repositories (its plan run names them; by hand: --from, --input or --repo)');
  }
  const write: Targets = targetsOf(ctx, repositories, bases, []);
  const read: Targets = targetsOf(ctx, reference, bases, write.accepted);
  const errors: string[] = [...write.errors, ...read.errors];
  if (errors.length) ctx.fail(`cannot use the ticket's repositories: ${errors.join('; ')}`);
  return { write: write.accepted, read: read.accepted };
}

const isUnmerged = (pr: TicketPullRequest): boolean => !pr.merged;

// NOTE: why a pull request of the ticket cannot be used, or '' when it can; `target` is the ticket's repository it is in
function pullRequestProblem(ctx: PrepareContext, pr: TicketPullRequest, target: Target | undefined, listed: ListedPullRequest[]): string {
  if (!target) return `not a repository of the ticket: ${JSON.stringify(pr.repository)}`;
  const url: string = `https://${ctx.settings.githubHost}/${target.repository}/pull/${pr.number}`.toLowerCase();
  if (typeof pr.url !== 'string' || pr.url.toLowerCase() !== url) return `${target.repository}: bad pull request URL`;
  if (listed.some((other) => other.repository === target.repository)) return `${target.repository}: more than one pull request that is not merged`;
  return '';
}

/**
 * The ticket's pull requests decide which branches get pushed to, so they are checked as
 * strictly as the repositories: each is in one of them, and its URL is that repository's.
 */
function validatePullRequests(ctx: PrepareContext, write: Target[]): ListedPullRequest[] {
  const errors: string[] = [];
  const listed: ListedPullRequest[] = [];
  for (const pr of ctx.ticket.pull_requests.filter(isUnmerged)) {
    const target: Target | undefined = write.find((t) => typeof pr.repository === 'string' && sameRepository(t.repository, pr.repository));
    const problem: string = pullRequestProblem(ctx, pr, target, listed);
    if (problem) errors.push(problem);
    else if (target) listed.push({ repository: target.repository, number: pr.number, url: pr.url });
  }
  if (errors.length) ctx.fail(`cannot use the ticket's pull requests: ${errors.join('; ')}`);
  return listed;
}

// NOTE: every run pushes to a branch under the same folder, agent/ unless the deployment set another; '' when it set a branch without one
function branchFolder(ctx: PrepareContext): string {
  const { branch } = ctx.settings;
  const folder: string = branch.slice(0, branch.lastIndexOf('/') + 1);

  return folder;
}

// NOTE: why the run must not push to the pull request's branch, or '' when it may; a fork's branch named main would be the repository's own
function branchProblem(ctx: PrepareContext, pr: ListedPullRequest, found: any): string {
  const branch: unknown = found?.head?.ref;
  const from: unknown = found?.head?.repo?.full_name;
  if (typeof branch !== 'string' || !BRANCH.test(branch)) return `bad branch: ${JSON.stringify(branch)}`;
  if (typeof from !== 'string' || !sameRepository(from, pr.repository)) return `its branch is in ${JSON.stringify(from)}, not in ${pr.repository}`;
  if (branch === found?.base?.ref) return `its branch ${branch} is the branch it merges into`;
  if (!branch.startsWith(branchFolder(ctx))) return `its branch ${branch} is not one an agent run pushed (${branchFolder(ctx)}...)`;
  return '';
}

// NOTE: only GitHub knows whether a pull request can still take a push, and its branch. One closed there, merged or not, is not fixed: undefined
async function openOnGitHub(ctx: PrepareContext, tokenFile: string, pr: ListedPullRequest): Promise<OpenPullRequest | undefined> {
  const found = await ctx.github(tokenFile, `/repos/${pr.repository}/pulls/${pr.number}`);
  if (found?.state !== 'open') {
    ctx.log(`${pr.url} is ${found?.merged ? 'merged' : String(found?.state)} on GitHub: not a pull request to fix`);
    return undefined;
  }
  const problem: string = branchProblem(ctx, pr, found);
  if (problem) return ctx.fail(`cannot push fixes to ${pr.url}: ${problem}`);
  const open: OpenPullRequest = { ...pr, branch: found.head.ref };

  return open;
}

const isOpen = (pr: OpenPullRequest | undefined): pr is OpenPullRequest => pr !== undefined;

// NOTE: the token that asks reads pull requests only and never reaches the agent: what it learns decides which repositories get the write token
async function openPullRequests(ctx: PrepareContext, listed: ListedPullRequest[]): Promise<OpenPullRequest[]> {
  if (!listed.length) return [];
  const names: string[] = listed.map((pr) => nameOf(pr.repository));
  const token: string = await ctx.mintToken(PULL_REQUEST_READ_PERMISSIONS, names);
  const asked: (OpenPullRequest | undefined)[] = await ctx.withTempToken(token, (tokenFile) => Promise.all(listed.map((pr) => openOnGitHub(ctx, tokenFile, pr))));
  const open: OpenPullRequest[] = asked.filter(isOpen);

  return open;
}

const hasOpen = (open: OpenPullRequest[]): boolean => open.length > 0;

// NOTE: the pull requests prepare found open on GitHub; empty for a first build
function fixedPullRequests(ctx: RunContext): OpenPullRequest[] {
  const open: OpenPullRequest[] = JSON.parse(ctx.readMeta(FIX_FILE) ?? '[]');

  return open;
}

/** Fix mode: prepare found pull requests of the ticket still open on GitHub, and cloned their branches. */
const isFix = (ctx: RunContext): boolean => hasOpen(fixedPullRequests(ctx));

/** The repositories this run changes. */
const writeRepos = (ctx: RunContext): RepoRecord[] => ctx.repos.filter((record) => record.access === 'write');

/** The branch this run pushes to: the pull request's own in fix mode (the clone started from it), else agent/<run-id>. */
const branchOf = (ctx: RunContext, record: RepoRecord): string => (isFix(ctx) ? record.base : ctx.settings.branch);

const isPlan = (artifact: TicketArtifact): boolean => artifact.type === 'plan';

// NOTE: the latest plan of the ticket: forge lists artifacts oldest first
function latestPlan(ctx: RunContext): TicketArtifact | undefined {
  const plan: TicketArtifact | undefined = ctx.ticket.artifacts.filter(isPlan).at(-1);

  return plan;
}

// NOTE: the pull request of the run's branch as GitHub has it, not as the model reported it
async function pullRequestFor(ctx: RunContext, record: RepoRecord): Promise<PullRequestOnGitHub | null> {
  const { repository } = record;
  const owner = repository.split('/')[0] as string;
  const list = await ctx.github(`/repos/${repository}/pulls?head=${encodeURIComponent(`${owner}:${branchOf(ctx, record)}`)}&state=all&per_page=1`);
  const pr = Array.isArray(list) ? list[0] : undefined;
  if (!pr) return null;
  const found: PullRequestOnGitHub = {
    pr: { repository, number: pr.number, url: pr.html_url },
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
    const unmerged = validatePullRequests(ctx, listed);
    const open = await openPullRequests(ctx, unmerged);
    const fix = hasOpen(open);
    // In fix mode only the repositories with an open pull request are changed; the rest are for reference.
    const write = fix ? listed.filter((t) => open.some((pr) => pr.repository === t.repository)) : listed;
    const read = [...listed.filter((t) => !write.includes(t)), ...reference];
    // What the agent container reads back: fix mode is prepare's decision, not the model's.
    ctx.writeMeta(FIX_FILE, JSON.stringify(open));

    // One write token for exactly the repositories to change. The agent container gets this one.
    ctx.log(`minting a write token for: ${write.map((t) => nameOf(t.repository)).join(' ')}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(WRITE_PERMISSIONS, write.map((t) => nameOf(t.repository))));
    for (const pr of open) {
      // Fix mode checks out the pull request's branch itself: its commits are where the run starts.
      ctx.log(`fix mode: ${pr.url}, pushing to ${pr.branch}`);
      await ctx.cloneRepo({ tokenFile, repository: pr.repository, access: 'write', base: pr.branch, createBranch: false });
    }
    if (!fix) {
      for (const target of write) await ctx.cloneRepo({ tokenFile, repository: target.repository, access: 'write', base: target.base ?? undefined });
    }

    // A read-only token for the reference repositories. It never reaches the agent container.
    if (read.length) {
      ctx.log(`minting a read-only token for: ${read.map((t) => nameOf(t.repository)).join(' ')}`);
      const readToken = await ctx.mintToken(READ_PERMISSIONS, read.map((t) => nameOf(t.repository)));
      await ctx.withTempToken(readToken, async (readTokenFile) => {
        for (const target of read) await ctx.cloneRepo({ tokenFile: readTokenFile, repository: target.repository, access: 'read', base: target.base ?? undefined });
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
    const branches = [...new Set(writeRepos(ctx).map((r) => branchOf(ctx, r)))].join(', ');
    const lines = ['Run context (automated, no human is watching):', `- You are in ${workspace}. Run id: ${runId}. The repositories for this task are cloned here:`];
    for (const r of ctx.repos) {
      lines.push(
        r.access !== 'write'
          ? `    ${r.dir}/   ${r.repository}   READ ONLY: for reference. You cannot push to it.`
          : fix
            ? `    ${r.dir}/   ${r.repository}   CHANGE IT: you are on branch ${branchOf(ctx, r)}, the branch of its open pull request.`
            : `    ${r.dir}/   ${r.repository}   CHANGE IT: you are on branch ${branchOf(ctx, r)} (created from ${r.base}). Open a pull request into ${r.base}.`,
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
    const changed = writeRepos(ctx);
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
      if (fix && !problem && head === r.baseSha) ctx.log(`WARNING: fix mode pushed nothing to ${r.repository}`);
      if (found && pr) {
        const draft: string = found.draft ? ', draft' : '';

        pullRequests.push(pr);
        ctx.log(`pull request: ${pr.url} (${found.state}${draft})`);
        // NOTE: logged, not enforced: some repositories cannot have draft pull requests at all
        if (isOpenAndReady(found)) ctx.log(`WARNING: ${pr.url} is not a draft`);
      }
      if (problem) {
        unpublished.push({ repository: r.repository, problem });
        ctx.log(`WARNING: ${r.repository} ${problem}`);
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
