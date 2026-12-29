// Agent type "plan": design a solution and say which repositories need changes. Changes no code.
//   GitHub access: READ-ONLY on every repository the App is installed on (it clones what it needs itself)
//   Input:         the task
//   Output:        result = { title, repositories: ["owner/name"], parts? }, and the plan itself as an artifact
//                  of type plan. Forge sets the ticket's repositories from result.repositories, so
//                  they are what the code run after this one may change, and gives that run the plan.
//                  A plan that changes no repository makes the run incomplete and has no
//                  `repositories`: the code agent has nothing to implement.
import { READ_PERMISSIONS, isRecord, isText } from '../../src/index.ts';
import type { AgentType, CatalogEntry, RunArtifact, RunContext } from '../../src/index.ts';

export interface PlanResult {
  title: string;
  // NOTE: left out when the plan changes none: forge refuses an empty list, and keeps the ticket's own without one
  repositories?: string[];
  // NOTE: the tasks the plan proposes, in order; left out when it proposes none
  parts?: PlanPart[];
}

// NOTE: only `repositories` is checked here: forge owns the rules of the other fields, so they are passed on as they are
export interface PlanPart {
  repositories?: string[];
  [field: string]: unknown;
}

const PLAN_NAME: string = 'Plan';
const NO_TITLE: string = '(no title)';

const hasRepositories = (repositories: string[]): boolean => repositories.length > 0;
const hasParts = (parts: PlanPart[]): boolean => parts.length > 0;
// NOTE: forge's limit on an artifact's name
const MAX_NAME: number = 300;

// NOTE: the plan's repositories as GitHub spells them, or the problems that make the plan unusable
function checkRepositories(ctx: RunContext, listed: unknown, where: string = ''): string[] {
  // The catalog prepare saved: repository names exactly as GitHub spells them.
  const catalog = JSON.parse(ctx.readMeta('repo-catalog.json') ?? '[]') as CatalogEntry[];
  const known = new Map(catalog.map((entry) => [entry.repository.toLowerCase(), entry]));
  const errors: string[] = [];
  const repositories: string[] = [];
  // No list at all is how the plan says that no repository changes.
  if (listed !== undefined && !Array.isArray(listed)) ctx.fail(`_output/plan.json is not valid: ${where}"repositories" must be a list`);
  for (const name of (listed ?? []) as unknown[]) {
    const found = typeof name === 'string' ? known.get(name.toLowerCase()) : undefined;
    if (typeof name !== 'string') errors.push('an entry in "repositories" is not an owner/name');
    else if (!found) errors.push(`unknown repository: ${name}`);
    else if (repositories.includes(found.repository)) errors.push(`${found.repository} is listed more than once`);
    // GitHub refuses every push to an archived repository, so the code agent could not deliver.
    else if (found.archived) errors.push(`${found.repository} is archived and cannot be changed`);
    else repositories.push(found.repository);
  }
  if (errors.length) ctx.fail(`_output/plan.json is not valid: ${where}${errors.join('; ')}`);
  return repositories;
}

// NOTE: a part's number is its place in the list, from 1, as in its `waits_for`
function checkPart(ctx: RunContext, part: unknown, index: number): PlanPart {
  const where: string = `parts[${index + 1}]: `;
  if (!isRecord(part)) ctx.fail(`_output/plan.json is not valid: ${where}must be an object`);
  const { repositories: listed, ...fields }: Record<string, unknown> = part;
  // NOTE: forge says which fields a part needs, so a part without repositories is passed on without them
  if (listed === undefined) return fields;

  const repositories: string[] = checkRepositories(ctx, listed, where);
  const checked: PlanPart = { ...fields, repositories };

  return checked;
}

function checkParts(ctx: RunContext, listed: unknown = []): PlanPart[] {
  if (!Array.isArray(listed)) ctx.fail('_output/plan.json is not valid: "parts" must be a list');
  const parts: PlanPart[] = listed.map((part: unknown, index: number): PlanPart => checkPart(ctx, part, index));

  return parts;
}

function readTitle(value: unknown): string {
  const title: string = isText(value) ? value.replace(/\s+/g, ' ').trim() : '';

  return title;
}

function showPart({ title, repositories = [] }: PlanPart, index: number): string {
  const where: string = hasRepositories(repositories) ? ` (${repositories.join(', ')})` : '';
  const line: string = `  ${index + 1}. ${readTitle(title) || NO_TITLE}${where}`;

  return line;
}

const plan: AgentType = {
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
  The repositories in plan.json are the only ones the coding agent after you gets access to.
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

    const repositories = checkRepositories(ctx, parsed.repositories);
    const parts: PlanPart[] = checkParts(ctx, parsed.parts);
    const title: string = readTitle(parsed.title);
    const result: PlanResult = { title, ...(hasRepositories(repositories) && { repositories }), ...(hasParts(parts) && { parts }) };
    // The plan is what the run made: forge keeps its content and gives it to the runs after this one.
    const artifacts: RunArtifact[] = [{ type: 'plan', name: (title || PLAN_NAME).slice(0, MAX_NAME), content: planMd }];
    if (!hasRepositories(repositories)) {
      // The plan itself is kept: it says why nothing changes. But the run must not count as a
      // success, or the next agent would be started with nothing to implement.
      return { result, artifacts, status: 'incomplete', message: 'the plan changes no repository, so there is nothing for the code agent to implement' };
    }
    return { result, artifacts, message: `plan ready, repositories to change: ${repositories.join(', ')}` };
  },

  show(ctx, result) {
    const { repositories = [], parts = [] } = result as PlanResult;
    // NOTE: people read "task"; the JSON and the code say "part", as a task is something else in forge
    const tasks: string[] = hasParts(parts) ? ['', 'Tasks:', ...parts.map(showPart)] : [];
    const lines: string[] = [(ctx.readOutputFile('plan.md') ?? '').trimEnd(), '', 'Repositories:', ...repositories.map((name) => `  ${name}`), ...tasks];
    const text: string = lines.join('\n');

    return text;
  },
};

export default plan;
