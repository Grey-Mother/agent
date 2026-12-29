// The Job template contract: what whoever starts a run (the launcher here, a controller in a
// factory) fills in. The template itself is published by the Helm chart as a ConfigMap; see
// docs/job-template.md.
import { randomBytes } from 'node:crypto';
import { fail } from './log.ts';
import { AGENT_TYPE, GITHUB_ORG, MODEL, RUN_ID, TICKET_ID } from './settings.ts';
import type { OutputDocument } from './types.ts';

export const TEMPLATE_CONFIGMAP = 'agent-job-template';
export const TEMPLATE_KEY = 'job.yaml';
export const DEFAULT_MODEL_KEY = 'default-model';

export interface RunValues {
  runId: string;
  agentType: string;
  model: string;
  /** Empty when the run has no ticket. */
  ticketId: string;
  /**
   * The GitHub organization the run works in: its login in lower case. Needed by a template that
   * has __GITHUB_ORG__, which is one of a chart with several organizations; refused by any other.
   */
  githubOrg?: string;
}

const GITHUB_ORG_PLACEHOLDER = '__GITHUB_ORG__';

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REPOSITORY_AT_BASE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*)(?:@([A-Za-z0-9][A-Za-z0-9._/-]*))?$/;
const PR_URL = /^https:\/\/([A-Za-z0-9.-]+(?::[0-9]+)?)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*)\/pull\/([0-9]+)$/;

/** <type>-<UTC date>-<UTC time>-<4 hex>, for example code-20261205-101500-a3f2. Also the Job's name. */
export function newRunId(agentType: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${agentType}-${stamp}-${randomBytes(2).toString('hex')}`;
}

/**
 * Fills the template's placeholders. Every value is checked first: they are pasted into
 * YAML as text, so nothing that could change the document's structure may get through.
 * __GITHUB_ORG__ is only in the template of a chart with several organizations: such a template
 * needs the organization, and any other template refuses one, which could not take effect.
 */
export function renderJob(template: string, values: RunValues): string {
  const githubOrg = values.githubOrg ?? '';
  const severalOrgs = template.includes(GITHUB_ORG_PLACEHOLDER);
  if (!AGENT_TYPE.test(values.agentType)) fail(`invalid agent type '${values.agentType}'`);
  if (!RUN_ID.test(values.runId)) fail(`invalid run id '${values.runId}' (lowercase letters, digits and dashes, at most 63 characters)`);
  if (!MODEL.test(values.model)) fail(`invalid model name '${values.model}'`);
  if (values.ticketId && !TICKET_ID.test(values.ticketId)) fail(`invalid ticket id '${values.ticketId}' (letters, digits, . _ -, at most 63 characters)`);
  if (githubOrg && !GITHUB_ORG.test(githubOrg)) fail(`invalid organization '${githubOrg}' (a GitHub login in lower case: letters, digits and dashes, at most 39 characters)`);
  if (!githubOrg && severalOrgs) fail('the Job template is for several GitHub organizations: name the one this run works in (--org <login>)');
  if (githubOrg && !severalOrgs) fail('the Job template is for one GitHub organization, so --org would have no effect: leave it out, or set github.organizations in the Helm chart');
  const rendered = template
    .replaceAll('__RUN_ID__', values.runId)
    .replaceAll('__AGENT_TYPE__', values.agentType)
    .replaceAll('__MODEL__', values.model)
    .replaceAll('__TICKET_ID__', values.ticketId)
    .replaceAll(GITHUB_ORG_PLACEHOLDER, githubOrg)
    // NOTE: only forge gives out the codes of a run, so a run started by hand has none
    .replaceAll('__RUN_CODE__', '')
    .replaceAll('__MCP_CODE__', '');
  const left = /__[A-Z][A-Z0-9_]*__/.exec(rendered);
  if (left) fail(`the Job template has a placeholder this launcher does not know: ${left[0]}`);
  return rendered;
}

function manualDocument(agentType: string, task: string, result: unknown): OutputDocument {
  const now = new Date().toISOString();
  return { version: 1, run_id: 'manual', ticket_id: null, agent_type: agentType, status: 'succeeded', task, summary: '', result, started_at: now, finished_at: now };
}

/**
 * No plan: a minimal one that just names the repositories. For `code --repo org/name[@base]`.
 * A base branch and a repository to read only exist for a run started by hand: forge's ticket has neither.
 */
export function manualPlan(task: string, specs: string[], references: string[]): OutputDocument {
  const repositories: string[] = [];
  const bases: Record<string, string> = {};
  for (const spec of specs) {
    const match = REPOSITORY_AT_BASE.exec(spec);
    if (!match) return fail(`--repo must look like org/name or org/name@branch: ${spec}`);
    repositories.push(match[1] as string);
    if (match[2]) bases[match[1] as string] = match[2];
  }
  for (const spec of references) {
    if (!REPOSITORY.test(spec)) return fail(`--context-repo must look like org/name: ${spec}`);
  }
  return manualDocument('manual', task, { title: '', repositories, bases, reference_repositories: references });
}

/** No code run: a minimal output that just names the pull requests. For `review --pr <url>`. */
export function manualPullRequests(task: string, urls: string[]): OutputDocument {
  const pullRequests = urls.map((url) => {
    const match = PR_URL.exec(url);
    if (!match) return fail(`--pr must look like https://github.com/org/name/pull/123: ${url}`);
    return { repository: match[2] as string, number: Number(match[3]), url };
  });
  return manualDocument('manual', task, { branch: '', pull_requests: pullRequests, unpublished: [] });
}
