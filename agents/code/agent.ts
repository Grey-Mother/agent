// Agent type "code": implement a plan and open draft pull requests.
//   GitHub access: WRITE on the plan's "write" repositories only. Its "read" repositories are
//                  cloned for it; the agent gets no token for them.
//   Input:         the plan agent's output (or a minimal one the launcher builds from --repo)
//   Output:        result = { branch, pull_requests: [{ repo, number, url, title, draft, state }], unpublished: [...] }
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from '../../src/index.ts';
import type { AgentType, PrepareContext, RunContext } from '../../src/index.ts';

export interface PullRequest {
  repo: string;
  number: number;
  url: string;
  title: string;
  draft: boolean;
  state: 'open' | 'closed' | 'merged';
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

/** The pull request of the run's branch as GitHub has it, with the commit GitHub has at its head. */
async function pullRequestFor(ctx: RunContext, repo: string): Promise<{ pr: PullRequest; headSha: string } | null> {
  const owner = repo.split('/')[0] as string;
  const list = await ctx.github(`/repos/${repo}/pulls?head=${encodeURIComponent(`${owner}:${ctx.settings.branch}`)}&state=all&per_page=1`);
  const pr = Array.isArray(list) ? list[0] : undefined;
  if (!pr) return null;
  return {
    pr: { repo, number: pr.number, url: pr.html_url, title: pr.title, draft: Boolean(pr.draft), state: pr.merged_at ? 'merged' : pr.state },
    headSha: String(pr.head?.sha ?? ''),
  };
}

const code: AgentType = {
  input: 'previous',

  async prepare(ctx) {
    if (!ctx.task.trim()) ctx.fail('no task: the plan has none and the request gave none');
    const entries = validatePlan(ctx);
    const write = entries.filter((e) => e.access === 'write');
    const read = entries.filter((e) => e.access === 'read');

    // One write token for exactly the repositories to change. The agent container gets this one.
    ctx.log(`minting a write token for: ${write.map((e) => repoName(e.repo)).join(' ')}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(WRITE_PERMISSIONS, write.map((e) => repoName(e.repo))));
    for (const entry of write) await ctx.cloneRepo({ tokenFile, repo: entry.repo, access: 'write', base: entry.base ?? undefined });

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
    const { workspace, branch, runId } = ctx.settings;
    const lines = ['Run context (automated, no human is watching):', `- You are in ${workspace}. Run id: ${runId}. The repositories for this task are cloned here:`];
    for (const r of ctx.repos) {
      lines.push(
        r.access === 'write'
          ? `    ${r.dir}/   ${r.repo}   CHANGE IT: you are on branch ${branch} (created from ${r.base}). Open a pull request into ${r.base}.`
          : `    ${r.dir}/   ${r.repo}   READ ONLY: for reference. You cannot push to it.`,
      );
    }
    if ((ctx.input?.result as any)?.plan_md) {
      lines.push(
        '- The plan to implement is in _input/plan.md (repository list: _input/plan.json). Read it first and follow it.',
        '  If the code shows the plan is wrong somewhere, do what is right and explain it in the pull request.',
      );
    }
    lines.push(
      '- Each repository may have its own AGENTS.md, CONTRIBUTING.md or README. Follow them.',
      `- You publish your own work: commit, push branch ${branch} and open a DRAFT pull request in every`,
      `  repository you changed, as your instructions describe. Push only to ${branch}.`,
      '- You have no access to any other repository. If you need one, say so in the pull requests.',
      '- Nobody can answer questions. Make reasonable decisions and list them under Notes.',
      '- End with a final message that lists every pull request URL and the order to merge them.',
    );
    return lines.join('\n');
  },

  async result(ctx) {
    const { workspace, branch } = ctx.settings;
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
      if (pr) {
        pullRequests.push(pr);
        ctx.log(`pull request: ${pr.url}`);
        // Reported, not enforced: some repositories cannot have draft pull requests at all.
        if (pr.state === 'open' && !pr.draft) ctx.log(`WARNING: ${pr.url} is not a draft`);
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
    return ['Pull requests:', ...(prs.length ? prs.map((pr) => `  ${pr.repo}: ${pr.url}${pr.draft ? ' (draft)' : ''}`) : ['  (none)'])].join('\n');
  },
};

export default code;
