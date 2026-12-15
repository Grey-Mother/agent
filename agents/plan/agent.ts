// Agent type "plan": design a solution and say which repositories need changes. Changes no code.
//   GitHub access: READ-ONLY on every repository the App is installed on (it clones what it needs itself)
//   Input:         the task
//   Output:        result = { title, repos: [{ repo, access, base, changes }], plan_md }
//                  A plan that changes no repository makes the run incomplete: the code agent has
//                  nothing to implement, and its prepare would refuse such a plan.
import { READ_PERMISSIONS } from '../../src/index.ts';
import type { AgentType, CatalogEntry } from '../../src/index.ts';

export interface PlanRepo {
  repo: string;
  access: 'read' | 'write';
  /** Left out for the repository's default branch. */
  base?: string;
  changes: string;
}

export interface PlanResult {
  title: string;
  repos: PlanRepo[];
  plan_md: string;
}

const plan: AgentType = {
  input: 'task',

  async prepare(ctx) {
    if (!ctx.task.trim()) ctx.fail('the plan agent needs a task');
    ctx.log(`minting a read-only token for all repositories of ${ctx.owner}`);
    const tokenFile = await ctx.writeRunToken(await ctx.mintToken(READ_PERMISSIONS));
    const catalog = await ctx.writeRepoCatalog(tokenFile);
    // A copy the agent cannot edit: its plan is checked against it afterwards.
    ctx.writeMeta('repo-catalog.json', JSON.stringify(catalog));
  },

  permissions() {
    // The token is read-only anyway; this just stops the agent wasting steps on trying.
    return [
      { action: 'shell', resource: '*git push*', effect: 'deny' },
      { action: 'shell', resource: '*gh pr create*', effect: 'deny' },
    ];
  },

  prompt(ctx) {
    const { workspace, githubHost } = ctx.settings;
    return `Run context (automated, no human is watching):
- You are in ${workspace}. Organization: ${ctx.owner} on ${githubHost}.
- _context/REPOS.md lists every repository of the organization. Any other file in _context/
  is the organization's own documentation (architecture, conventions). Read them first.
- You have read-only access to all repositories. Clone the ones you need into this folder:
    git clone --depth 1 https://${githubHost}/${ctx.owner}/<name>.git
  To find where something is used across the organization:
    gh search code --owner ${ctx.owner} "<text>"
- You cannot change any repository. Do not edit the cloned code.
- Write your result to _output/plan.md and _output/plan.json, in the format your instructions
  describe. The run fails if either file is missing or plan.json lists an unknown repository.
- Nobody can answer questions. Make reasonable decisions and record them in the plan.
- End with a short final message (5-10 lines): what the plan is and which repositories it changes.`;
  },

  async result(ctx) {
    const planMd = ctx.readOutputFile('plan.md');
    const planJson = ctx.readOutputFile('plan.json');
    if (!planMd?.trim()) return ctx.fail('the agent did not write _output/plan.md');
    if (!planJson?.trim()) return ctx.fail('the agent did not write _output/plan.json');

    let parsed: any;
    try {
      parsed = JSON.parse(planJson);
    } catch {
      ctx.fail('_output/plan.json is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) ctx.fail('_output/plan.json is not a JSON object');

    // The catalog prepare saved: repository names exactly as GitHub spells them.
    const catalog = JSON.parse(ctx.readMeta('repo-catalog.json') ?? '[]') as CatalogEntry[];
    const known = new Map(catalog.map((entry) => [entry.repo.toLowerCase(), entry]));
    const errors: string[] = [];
    const repos: PlanRepo[] = [];
    if (!Array.isArray(parsed.repos)) {
      errors.push('"repos" must be a list');
    } else {
      const listed = new Set<string>();
      for (const entry of parsed.repos) {
        const found = typeof entry?.repo === 'string' ? known.get(entry.repo.toLowerCase()) : undefined;
        if (typeof entry?.repo !== 'string') errors.push('an entry in "repos" has no "repo"');
        else if (!found) errors.push(`unknown repository: ${entry.repo}`);
        else if (listed.has(found.repo)) errors.push(`${found.repo} is listed more than once`);
        else if (entry.access !== 'write' && entry.access !== 'read') errors.push(`${found.repo}: "access" must be "write" or "read"`);
        // GitHub refuses every push to an archived repository, so the code agent could not deliver.
        else if (entry.access === 'write' && found.archived) errors.push(`${found.repo} is archived and cannot be changed`);
        else repos.push({ repo: found.repo, access: entry.access, ...(typeof entry.base === 'string' && entry.base && { base: entry.base }), changes: typeof entry.changes === 'string' ? entry.changes : '' });
        if (found) listed.add(found.repo);
      }
    }
    if (errors.length) ctx.fail(`_output/plan.json is not valid: ${errors.join('; ')}`);

    const result: PlanResult = { title: typeof parsed.title === 'string' ? parsed.title : '', repos, plan_md: planMd };
    const toChange = repos.filter((r) => r.access === 'write').map((r) => r.repo);
    if (!toChange.length) {
      // The plan itself is kept: it says why nothing changes. But the run must not count as a
      // success, or the next agent would be started on a plan its prepare refuses.
      return { result, status: 'incomplete', message: 'the plan changes no repository, so there is nothing for the code agent to implement' };
    }
    return { result, message: `plan ready: ${toChange.length} repo(s) to change: ${toChange.join(', ')}` };
  },

  show(_ctx, result) {
    const plan = result as PlanResult;
    return [plan.plan_md.trimEnd(), '', 'Repositories:', ...plan.repos.map((r) => `  [${r.access}] ${r.repo}`)].join('\n');
  },
};

export default plan;
