// Agent type "plan": design a solution and say which repositories need changes. Changes no code.
//   GitHub access: READ-ONLY on every repository the App is installed on (it clones what it needs itself)
//   Input:         the task
//   Output:        result = { title, repositories: ["owner/name"] }, and the plan itself as an artifact
//                  of type plan. Forge sets the ticket's repositories from result.repositories, so
//                  they are what the code run after this one may change, and gives that run the plan.
//                  A plan that changes no repository makes the run incomplete and has no
//                  `repositories`: the code agent has nothing to implement.
//                  A plan that changes files under .github/workflows/ makes the run incomplete too and
//                  names them in `workflow_files`: no agent can push them, so a person has to.
import { READ_PERMISSIONS } from '../../src/index.ts';
import type { AgentResult, AgentType, CatalogEntry, RunArtifact, RunContext } from '../../src/index.ts';

export interface PlanResult {
  title: string;
  // NOTE: left out when the plan changes none: forge refuses an empty list, and keeps the ticket's own without one
  repositories?: string[];
  // NOTE: left out when the plan changes none
  workflow_files?: WorkflowFile[];
}

// NOTE: a file under .github/workflows/ that the plan creates, changes or deletes
export interface WorkflowFile {
  repository: string;
  path: string;
}

const PLAN_NAME: string = 'Plan';

const hasRepositories = (repositories: string[]): boolean => repositories.length > 0;
// NOTE: forge's limit on an artifact's name
const MAX_NAME: number = 300;
// NOTE: forge's limits on result.workflow_files
const MAX_WORKFLOW_FILES: number = 100;
const MAX_PATH: number = 1000;
const WORKFLOW_PATH: RegExp = /^\.github\/workflows\/[^\\]+$/;
// NOTE: the same words as forge's own reason for such a plan
const WORKFLOW_REASON: string = 'the plan changes workflow files, which agents cannot change; a person must make this change by hand';

const hasWorkflowFiles = (files: WorkflowFile[]): boolean => files.length > 0;

function isWorkflowFile(value: unknown): value is WorkflowFile {
  const file: boolean =
    typeof value === 'object' && value !== null && 'repository' in value && typeof value.repository === 'string' && 'path' in value && typeof value.path === 'string';

  return file;
}

function isWorkflowPath(path: string): boolean {
  const workflow: boolean = WORKFLOW_PATH.test(path) && path.length <= MAX_PATH && !path.split('/').includes('..');

  return workflow;
}

// NOTE: every repository prepare saw, by its name in lower case, as GitHub spells it
function readCatalog(ctx: RunContext): Map<string, CatalogEntry> {
  const entries: CatalogEntry[] = JSON.parse(ctx.readMeta('repo-catalog.json') ?? '[]');
  const catalog: Map<string, CatalogEntry> = new Map(entries.map((entry) => [entry.repository.toLowerCase(), entry]));

  return catalog;
}

// NOTE: the plan's repositories as GitHub spells them, or the problems that make the plan unusable
function checkRepositories(ctx: RunContext, listed: unknown): string[] {
  const known: Map<string, CatalogEntry> = readCatalog(ctx);
  const errors: string[] = [];
  const repositories: string[] = [];
  // No list at all is how the plan says that no repository changes.
  if (listed !== undefined && !Array.isArray(listed)) ctx.fail('_output/plan.json is not valid: "repositories" must be a list');
  for (const name of (listed ?? []) as unknown[]) {
    const found = typeof name === 'string' ? known.get(name.toLowerCase()) : undefined;
    if (typeof name !== 'string') errors.push('an entry in "repositories" is not an owner/name');
    else if (!found) errors.push(`unknown repository: ${name}`);
    else if (repositories.includes(found.repository)) errors.push(`${found.repository} is listed more than once`);
    // GitHub refuses every push to an archived repository, so the code agent could not deliver.
    else if (found.archived) errors.push(`${found.repository} is archived and cannot be changed`);
    else repositories.push(found.repository);
  }
  if (errors.length) ctx.fail(`_output/plan.json is not valid: ${errors.join('; ')}`);
  return repositories;
}

const nameFile = ({ repository, path }: WorkflowFile): string => `${repository} ${path}`;

// NOTE: why an entry of "workflow_files" cannot be used, or '' when it can; an archived repository is fine, as no agent pushes there
function workflowFileProblem({ repository, path }: WorkflowFile, taken: WorkflowFile[]): string {
  if (!isWorkflowPath(path)) return `not a file under .github/workflows/: ${path}`;
  if (taken.some((file) => file.repository === repository && file.path === path)) return `${repository} ${path} is listed more than once`;
  return '';
}

// NOTE: the workflow files the plan changes, their repositories as GitHub spells them. A bad entry fails the run: dropped, it would let the ticket reach build
function checkWorkflowFiles(ctx: RunContext, listed: unknown = []): WorkflowFile[] {
  if (!Array.isArray(listed)) return ctx.fail('_output/plan.json is not valid: "workflow_files" must be a list');
  if (listed.length > MAX_WORKFLOW_FILES) return ctx.fail(`_output/plan.json is not valid: "workflow_files" has more than ${MAX_WORKFLOW_FILES} entries`);

  const known: Map<string, CatalogEntry> = readCatalog(ctx);
  const errors: string[] = [];
  const files: WorkflowFile[] = [];
  for (const entry of listed) {
    if (!isWorkflowFile(entry)) {
      errors.push('an entry in "workflow_files" has no repository and path');
      continue;
    }

    const found: CatalogEntry | undefined = known.get(entry.repository.toLowerCase());
    if (!found) {
      errors.push(`unknown repository: ${entry.repository}`);
      continue;
    }

    const file: WorkflowFile = { repository: found.repository, path: entry.path };
    const problem: string = workflowFileProblem(file, files);
    if (problem) errors.push(problem);
    else files.push(file);
  }

  if (errors.length) return ctx.fail(`_output/plan.json is not valid: ${errors.join('; ')}`);
  return files;
}

function readPlanJson(ctx: RunContext): Record<string, unknown> {
  const planJson: string | null = ctx.readOutputFile('plan.json');
  if (!planJson?.trim()) return ctx.fail('the agent did not write _output/plan.json');

  let parsed: any;
  try {
    parsed = JSON.parse(planJson);
  } catch {
    ctx.fail('_output/plan.json is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) ctx.fail('_output/plan.json is not a JSON object');

  return parsed;
}

function readTitle({ title }: Record<string, unknown>): string {
  const line: string = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';

  return line;
}

// NOTE: the plan is kept, but a success would start a build that cannot push these files
function workflowStop(result: PlanResult, artifacts: RunArtifact[], files: WorkflowFile[]): AgentResult {
  const names: string = files.map(nameFile).join(', ');
  const stopped: AgentResult = { result, artifacts, status: 'incomplete', message: `${WORKFLOW_REASON}: ${names}` };

  return stopped;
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
- No agent can change files under .github/workflows/. If the change needs that, list those files as
  "workflow_files" in plan.json ([{ "repository": "<org>/<name>", "path": ".github/workflows/<file>" }]):
  the ticket then stops at this plan, and a person makes that change by hand.
- Nobody can answer questions. Make reasonable decisions and record them in the plan.
- End with a short final message (5-10 lines): what the plan is and which repositories it changes.`;
  },

  async result(ctx) {
    const planMd = ctx.readOutputFile('plan.md');
    if (!planMd?.trim()) return ctx.fail('the agent did not write _output/plan.md');

    const parsed: Record<string, unknown> = readPlanJson(ctx);
    const repositories = checkRepositories(ctx, parsed.repositories);
    const title: string = readTitle(parsed);
    const workflowFiles: WorkflowFile[] = checkWorkflowFiles(ctx, parsed.workflow_files);
    const result: PlanResult = {
      title,
      ...(hasRepositories(repositories) && { repositories }),
      ...(hasWorkflowFiles(workflowFiles) && { workflow_files: workflowFiles }),
    };

    // The plan is what the run made: forge keeps its content and gives it to the runs after this one.
    const artifacts: RunArtifact[] = [{ type: 'plan', name: (title || PLAN_NAME).slice(0, MAX_NAME), content: planMd }];
    if (hasWorkflowFiles(workflowFiles)) {
      const stopped: AgentResult = workflowStop(result, artifacts, workflowFiles);

      return stopped;
    }

    if (!hasRepositories(repositories)) {
      // The plan itself is kept: it says why nothing changes. But the run must not count as a
      // success, or the next agent would be started with nothing to implement.
      return { result, artifacts, status: 'incomplete', message: 'the plan changes no repository, so there is nothing for the code agent to implement' };
    }
    return { result, artifacts, message: `plan ready, repositories to change: ${repositories.join(', ')}` };
  },

  show(ctx, result) {
    const { repositories = [] } = result as PlanResult;
    return [(ctx.readOutputFile('plan.md') ?? '').trimEnd(), '', 'Repositories:', ...repositories.map((name) => `  ${name}`)].join('\n');
  },
};

export default plan;
