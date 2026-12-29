// Agent type "code": implement a plan and open draft pull requests.
//   GitHub access: WRITE on the ticket's repositories only: the ones its plan run named.
//                  A repository to read only (fix mode, or one named by hand) is cloned for it;
//                  the agent gets no token for that one.
//   Input:         the ticket: its repositories and, once a code run opened them, its pull requests.
//                  The plan is in the task, and among the ticket's artifacts.
//                  Fix mode: the ticket has pull requests that are still open on GitHub, so an earlier
//                  code run opened them and this run was asked for changes. It pushes to their
//                  branches and fixes what their reviews ask for instead of opening new ones.
//                  Continued build: an earlier build of the ticket stopped, and its work is on the branch
//                  agent/<ticket-id>. This run starts from it in each repository that has it.
//   Output:        result = { branch, pull_requests: [{ repository, number, url }], unpublished: [...] }
//                  NOTE: forge refuses a report whose pull request has any other field.
//                  A first build that finds the plan's change already made changes nothing and says why in
//                  _output/nothing-to-change.md. The run is then incomplete, with result.nothing_to_change.
import { BRANCH_PREFIX, PULL_REQUEST_READ_PERMISSIONS, READ_PERMISSIONS, UNFINISHED_TITLE, WRITE_PERMISSIONS } from '../../src/index.ts';
import type { AgentResult, AgentType, CloneRequest, ExecResult, PrepareContext, RepoRecord, RunContext, Settings, TicketArtifact, TicketPullRequest } from '../../src/index.ts';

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
  // NOTE: only of a first build without work or a pull request, when the agent said why; forge then stops the ticket
  nothing_to_change?: { reason: string };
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
  // NOTE: the last commit is what the engine saved of a run that stopped
  unfinished?: boolean;
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// NOTE: prepare's decision on fix mode, where the agent container reads it and the model cannot change it
const FIX_FILE: string = 'fix-pull-requests.json';
// NOTE: in _output/, where the agent says why nothing is left to change
const NOTHING_FILE: string = 'nothing-to-change.md';
// NOTE: leaves room for the prefix within the 2,000 characters forge keeps of a reason
const MAX_NOTHING_REASON: number = 1500;
// NOTE: for a build that starts from earlier work, after the lines that list it
const CONTINUE_LINES: readonly string[] = [
  '- Do not start over. In each repository with earlier work (<base> is the branch its pull request goes into):',
  '  1. Read the status the earlier build left in its commits: git log origin/<base>..HEAD. The newest commit with a',
  '     "Done:" line has the full status. If several repositories have one, the newest of them all counts.',
  '     Work committed after it is not in it. If there is no status, compare the diff with the plan and run every check.',
  '  2. Read the diff (git diff origin/<base>...HEAD) and compare it with the plan. "Done" is a claim: check it',
  '     against the diff and the plan. Keep what is right, and do only what is missing.',
  '  3. The plan may have changed since: the current plan wins. Remove what it no longer asks for.',
  '  4. Fix the status\'s open findings first, without waiting for the checks to find them again. Then do what is left.',
  '  5. If origin/<base> has newer commits, merge it in before you test. Do not rebase: force push is not allowed.',
  '  6. Earlier work is not proven: always run the tests, on the whole diff. Run every check that has no valid pass, also on',
  '     the whole diff. A pass in the status is valid only when the code is unchanged since the commit the check',
  '     read: when you are about to start the checks, git diff <commit> HEAD works and is empty, in every repository',
  '     the check read. This rule wins over an instruction to start all the checks. It never covers a check that looks',
  '     for security problems or silent failures: always run those again, whatever a "Passed:" line says.',
  '  7. It counts as a repository you changed when it differs from origin/<base>, also when you add no commit. If the',
  '     branch has an open pull request (gh pr list --head <branch> --state open), push to it and update it. Do not',
  '     open a second one. Otherwise open one.',
];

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

// NOTE: what the choice of a build's branch reads of a pull request
interface BranchPullRequest {
  state: string;
  head: { ref: string };
}

function isOpenState(state: string): boolean {
  const open: boolean = state === 'open';

  return open;
}

// NOTE: false when the deployment set the branch (BRANCH) or the run has no ticket: nothing is continued then
function isOnTicketBranch({ branch, ticketId }: Settings): boolean {
  const onTicketBranch: boolean = branch === `${BRANCH_PREFIX}${ticketId}`;

  return onTicketBranch;
}

// NOTE: GitHub lists the newest first
function pullsPath(repository: string, branch: string, count: number): string {
  const [owner]: string[] = repository.split('/');
  const head: string = encodeURIComponent(`${owner}:${branch}`);
  const path: string = `/repos/${repository}/pulls?head=${head}&state=all&per_page=${count}`;

  return path;
}

/**
 * The branch a build of a ticket works on: the ticket's own, or agent/<run-id> when the ticket's
 * has pull requests and none is open. That work was merged or turned down, and must not come back.
 */
async function ticketBranch(ctx: PrepareContext, tokenFile: string, repository: string): Promise<string> {
  const { branch, runId }: Settings = ctx.settings;
  const path: string = pullsPath(repository, branch, 100);
  const listed: unknown = await ctx.github(tokenFile, path);
  if (!Array.isArray(listed)) return ctx.fail(`GitHub did not list the pull requests of ${branch} in ${repository}`);

  const own: BranchPullRequest[] = listed.filter((pr) => pr?.head?.ref === branch);
  if (!own.length || own.some((pr) => isOpenState(pr.state))) return branch;

  const fresh: string = `${BRANCH_PREFIX}${runId}`;
  ctx.log(`${repository}: the pull request of ${branch} is merged or closed, so this build starts from the default branch on ${fresh}`);

  return fresh;
}

async function buildRequest(ctx: PrepareContext, tokenFile: string, { repository, base }: Target): Promise<CloneRequest> {
  const branch: string = isOnTicketBranch(ctx.settings) ? await ticketBranch(ctx, tokenFile, repository) : '';
  const request: CloneRequest = { tokenFile, repository, access: 'write', ...(base && { base }), ...(branch && { branch }) };

  return request;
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

const isContinued = ({ earlier = [] }: RepoRecord): boolean => earlier.length > 0;

function isUnfinishedTitle(title: string): boolean {
  const unfinished: boolean = title === UNFINISHED_TITLE;

  return unfinished;
}

function isUnfinished(commit: string): boolean {
  const title: string = commit.slice(commit.indexOf(' ') + 1);
  const unfinished: boolean = isUnfinishedTitle(title);

  return unfinished;
}

// NOTE: clones the pull request's branch itself: its commits are where a fix run starts
async function cloneToFix(ctx: PrepareContext, tokenFile: string, pr: OpenPullRequest): Promise<OpenPullRequest> {
  ctx.log(`fix mode: ${pr.url}, pushing to ${pr.branch}`);
  const { dir }: RepoRecord = await ctx.cloneRepo({ tokenFile, repository: pr.repository, access: 'write', base: pr.branch, createBranch: false });
  const cwd: string = `${ctx.settings.workspace}/${dir}`;
  const title: string = await ctx.git(['log', '-1', '--format=%s'], { cwd });
  const unfinished: boolean = isUnfinishedTitle(title);
  const cloned: OpenPullRequest = { ...pr, ...(unfinished && { unfinished }) };

  return cloned;
}

async function cloneFixes(ctx: PrepareContext, tokenFile: string, open: OpenPullRequest[]): Promise<void> {
  const cloned: OpenPullRequest[] = [];
  for (const pr of open) {
    const toFix: OpenPullRequest = await cloneToFix(ctx, tokenFile, pr);
    cloned.push(toFix);
  }

  // NOTE: what the agent container reads back: fix mode is prepare's decision, not the model's
  const saved: string = JSON.stringify(cloned);
  ctx.writeMeta(FIX_FILE, saved);
}

const hasUnfinished = ({ unfinished = false }: OpenPullRequest): boolean => unfinished;

// NOTE: what a fix run is told about a run before it that stopped; empty when no branch ends with such work
function unfinishedLines(ctx: RunContext): string[] {
  const stopped: OpenPullRequest[] = fixedPullRequests(ctx).filter(hasUnfinished);
  const lines: string[] = stopped.flatMap(({ repository }) => [
    `- UNFINISHED WORK in ${nameOf(repository)}/: an earlier run stopped, and the last commit of this branch is what the engine saved`,
    '  of it. Read it first (git show HEAD), and finish or remove that work, also when no review asks for it.',
  ]);

  return lines;
}

function earlierLines({ dir, earlier = [] }: RepoRecord): string[] {
  const last: string = earlier.at(-1) ?? '';
  const lines: string[] = [
    `- EARLIER WORK in ${dir}/: an earlier build of this ticket stopped before it finished, and its work is on this branch:`,
    ...earlier.map((commit) => `    ${commit}`),
    ...(isUnfinished(last) ? ['  The last commit is unfinished work: the engine saved what was not committed when the build stopped.'] : []),
  ];

  return lines;
}

// NOTE: what a build is told about the work it starts from; empty for a first build
function continueLines(ctx: RunContext): string[] {
  const continued: RepoRecord[] = ctx.repos.filter(isContinued);
  if (!continued.length) return [];
  const lines: string[] = [...continued.flatMap(earlierLines), ...CONTINUE_LINES];

  return lines;
}

function buildLine({ dir, repository, branch, base, earlier }: RepoRecord): string {
  const where: string = earlier
    ? `${branch}, with the work of an earlier build. Its pull request goes into ${base}.`
    : `${branch} (created from ${base}). Open a pull request into ${base}.`;

  const line: string = `    ${dir}/   ${repository}   CHANGE IT: you are on branch ${where}`;

  return line;
}

function isSameTree({ code }: ExecResult): boolean {
  const same: boolean = code === 0;

  return same;
}

// NOTE: exit code 1 says the trees differ; above it, git itself failed
function isBroken({ code }: ExecResult): boolean {
  const broken: boolean = code > 1;

  return broken;
}

// NOTE: compared with the default branch, as a continued build starts from commits of its own. An error counts as work
async function hasWork(ctx: RunContext, { repository, baseSha }: RepoRecord, dir: string): Promise<boolean> {
  const diff: ExecResult = await ctx.git(['diff', '--quiet', `${baseSha}...HEAD`], dir);
  if (isBroken(diff)) ctx.log(`WARNING: could not compare ${repository} with its default branch, so it counts as changed: ${diff.stderr.trim()}`);
  const work: boolean = !isSameTree(diff);

  return work;
}

const isPlan = (artifact: TicketArtifact): boolean => artifact.type === 'plan';

// NOTE: the latest plan of the ticket: forge lists artifacts oldest first
function latestPlan(ctx: RunContext): TicketArtifact | undefined {
  const plan: TicketArtifact | undefined = ctx.ticket.artifacts.filter(isPlan).at(-1);

  return plan;
}

// NOTE: the pull request of the run's branch as GitHub has it, not as the model reported it
async function pullRequestFor(ctx: RunContext, record: RepoRecord): Promise<PullRequestOnGitHub | null> {
  const { repository } = record;
  const path: string = pullsPath(repository, record.branch, 1);
  const list: unknown = await ctx.github(path);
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

// NOTE: why the agent says nothing is left to change, or '' when it does not say so
function nothingReason(ctx: RunContext): string {
  const text: string = ctx.readOutputFile(NOTHING_FILE) ?? '';
  const reason: string = text.trim().slice(0, MAX_NOTHING_REASON);

  return reason;
}

const hasNoWork = ({ pull_requests, unpublished }: CodeResult): boolean => !pull_requests.length && !unpublished.length;

// NOTE: how a first build without work ends when the agent said why, or undefined when the run ends another way
function nothingToChange(ctx: RunContext, fix: boolean, result: CodeResult): AgentResult | undefined {
  const reason: string = nothingReason(ctx);
  if (!reason) return undefined;

  const canStop: boolean = !fix && hasNoWork(result);
  if (!canStop) {
    ctx.log(`WARNING: _output/${NOTHING_FILE} ignored: only a first build without work or a pull request can use it`);

    return undefined;
  }

  const stopped: AgentResult = { result: { ...result, nothing_to_change: { reason } }, status: 'incomplete', message: `nothing to change: ${reason}` };

  return stopped;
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

    // One write token for exactly the repositories to change. The agent container gets this one.
    ctx.log(`minting a write token for: ${write.map((t) => nameOf(t.repository)).join(' ')}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(WRITE_PERMISSIONS, write.map((t) => nameOf(t.repository))));
    await cloneFixes(ctx, tokenFile, open);
    if (!fix) {
      // NOTE: every branch is decided before the first clone, so a GitHub that does not answer stops the run early
      const requests: CloneRequest[] = await Promise.all(write.map((target) => buildRequest(ctx, tokenFile, target)));
      for (const request of requests) await ctx.cloneRepo(request);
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

  permissions() {
    // The agent pushes and opens pull requests itself. These rules are a seat belt, not the real
    // control: that is the token (only this run's repositories, 1 hour) plus branch protection.
    return [
      { action: 'shell', resource: '*git push*--force*', effect: 'deny' },
      { action: 'shell', resource: '*git push* -f*', effect: 'deny' },
      { action: 'shell', resource: '*git push*--delete*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr merge*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr ready*', effect: 'deny' },
      { action: 'shell', resource: '*gh repo *', effect: 'deny' },
      { action: 'shell', resource: '*gh api *', effect: 'deny' },
    ];
  },

  prompt(ctx) {
    const { workspace, runId } = ctx.settings;
    const fix = isFix(ctx);
    const plan = latestPlan(ctx);
    // One branch per repository; they are the same unless an earlier pull request made one of them differ.
    const branches: string = [...new Set(writeRepos(ctx).map((r) => r.branch))].join(', ');
    const lines = ['Run context (automated, no human is watching):', `- You are in ${workspace}. Run id: ${runId}. The repositories for this task are cloned here:`];
    for (const r of ctx.repos) {
      lines.push(
        r.access !== 'write'
          ? `    ${r.dir}/   ${r.repository}   READ ONLY: for reference. You cannot push to it.`
          : fix
            ? `    ${r.dir}/   ${r.repository}   CHANGE IT: you are on branch ${r.branch}, the branch of its open pull request.`
            : buildLine(r),
      );
    }
    if (plan) {
      lines.push(
        `- The ticket's plan is in ${plan.file}. If the task above does not already carry it, read it first.`,
        '  Follow it. If the code shows the plan is wrong somewhere, do what is right and explain it in the pull request.',
      );
    }
    lines.push('- Each repository may have its own AGENTS.md, CONTRIBUTING.md or README. Follow them.', ...continueLines(ctx));
    if (fix) {
      lines.push(
        '- FIX MODE. An earlier run implemented the plan and opened the pull requests; since then their checks (CI)',
        '  failed, or reviewers (an agent and people) asked for changes. Your job is to fix that, not the plan again.',
        '  If the task has a "Changes requested at code review" section, a person asked for those changes at',
        '  forge\'s code review gate: make them as well, and say in your final message what you changed.',
        '  If the task has a "Failed checks" section, fix the cause of each check it lists. Read its log with',
        '  gh run view <run-id> --log-failed (the run id is in the check\'s link). A check of the pull request itself, such',
        '  as its title, may need no commit: change that with gh pr edit. You cannot push changes to .github/workflows:',
        '  if the cause is there, say so in your final message and change nothing for it.',
        '  1. Read each pull request\'s reviews and comments:  gh pr view <url> --comments',
        '  2. Fix every [blocker] and [should-fix] in the latest review agent review, and everything a person',
        '     asked for since. A [nit] is up to you. Don\'t change anything that no review and no such section asks for.',
        `  3. Commit and push the branch you are on (${branches}). Don't open another pull request.`,
        '  4. Post one comment on each pull request: for each finding, what you changed and the commit, or why',
        '     you did not change it. The next review checks it.',
        '       gh pr comment <url> --body-file /tmp/fixes.md',
        `- Push only to ${branches}.`,
        ...unfinishedLines(ctx),
      );
    } else {
      lines.push(
        '- You publish your own work, as your instructions describe: commit, and push the branch you are on once the',
        '  code is written, before you start the checks. At the end push again, and only then open a DRAFT pull request',
        `  in every repository you changed. Push only to ${branches}.`,
        '- If the plan\'s change is already on the default branch (for example someone merged it), so nothing is left to',
        '  change: verify it and run the plan\'s tests, change nothing, open no pull request, and write why to',
        `  _output/${NOTHING_FILE} (what is there, with the commit or pull request). Without that file a build`,
        '  that opens no pull request fails.',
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
    // NOTE: the first repository's: after a merged or closed pull request another repository can be on another branch
    const branch: string = changed[0]?.branch ?? ctx.settings.branch;
    const pullRequests: PullRequest[] = [];
    const unpublished: CodeResult['unpublished'] = [];

    for (const r of changed) {
      const dir = `${workspace}/${r.dir}`;
      const found = await pullRequestFor(ctx, r);
      const pr = found?.pr;
      const dirty = (await ctx.git(['status', '--porcelain'], dir)).stdout.trim() !== '';
      const head = (await ctx.git(['rev-parse', 'HEAD'], dir)).stdout.trim();
      const work: boolean = await hasWork(ctx, r, dir);
      let problem = '';
      if (dirty) {
        problem = 'has changes that were not committed';
      } else if (!found && work) {
        problem = 'has commits but no pull request';
      } else if (found && found.headSha !== head) {
        // "Pushed" is what GitHub has at the pull request's head. Asking the clone's remote
        // would go through .git/config, which the model can edit.
        problem = 'has commits that were not pushed';
      }
      // Reported, not enforced: a run may answer every finding without a change worth making.
      if (fix && !problem && head === r.baseSha) ctx.log(`WARNING: fix mode pushed nothing to ${r.repository}`);
      if (found && pr) {
        const draft: string = found.draft ? ', draft' : '';

        pullRequests.push(pr);
        ctx.log(`pull request: ${pr.url} (${found.state}${draft})`);
        // NOTE: logged, not enforced: some repositories cannot have draft pull requests at all. Forge marks them
        // ready after the first build, so a fix run finds no drafts
        if (!fix && isOpenAndReady(found)) ctx.log(`WARNING: ${pr.url} is not a draft`);
      }
      if (problem) {
        unpublished.push({ repository: r.repository, problem });
        ctx.log(`WARNING: ${r.repository} ${problem}`);
      }
    }

    const result: CodeResult = { branch, pull_requests: pullRequests, unpublished };
    const stopped: AgentResult | undefined = nothingToChange(ctx, fix, result);
    if (stopped) return stopped;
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
