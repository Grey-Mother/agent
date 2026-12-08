// The Job template contract: what whoever starts a run (the launcher here, a controller in a
// factory) fills in. The template itself is published by the Helm chart as a ConfigMap; see
// docs/job-template.md.
import { randomBytes } from 'node:crypto';
import { fail } from './log.ts';
import { AGENT_TYPE, RUN_ID, TICKET_ID } from './settings.ts';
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
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REPO_AT_BASE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*)(?:@([A-Za-z0-9][A-Za-z0-9._/-]*))?$/;
const PR_URL = /^https:\/\/([A-Za-z0-9.-]+(?::[0-9]+)?)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9][A-Za-z0-9_.-]*)\/pull\/([0-9]+)$/;

/** <type>-<UTC date>-<UTC time>-<4 hex>, for example code-20261205-101500-a3f2. Also the Job's name. */
export function newRunId(agentType: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${agentType}-${stamp}-${randomBytes(2).toString('hex')}`;
}

/**
 * Fills the template's four placeholders. Every value is checked first: they are pasted into
 * YAML as text, so nothing that could change the document's structure may get through.
 */
export function renderJob(template: string, values: RunValues): string {
  if (!AGENT_TYPE.test(values.agentType)) fail(`invalid agent type '${values.agentType}'`);
  if (!RUN_ID.test(values.runId)) fail(`invalid run id '${values.runId}' (lowercase letters, digits and dashes, at most 63 characters)`);
  if (!MODEL.test(values.model)) fail(`invalid model name '${values.model}'`);
  if (values.ticketId && !TICKET_ID.test(values.ticketId)) fail(`invalid ticket id '${values.ticketId}' (letters, digits, . _ -, at most 63 characters)`);
  const rendered = template
    .replaceAll('__RUN_ID__', values.runId)
    .replaceAll('__AGENT_TYPE__', values.agentType)
    .replaceAll('__MODEL__', values.model)
    .replaceAll('__TICKET_ID__', values.ticketId);
  const left = /__[A-Z][A-Z0-9_]*__/.exec(rendered);
  if (left) fail(`the Job template has a placeholder this launcher does not know: ${left[0]}`);
  return rendered;
}

function manualDocument(agentType: string, task: string, result: unknown): OutputDocument {
  const now = new Date().toISOString();
  return { version: 1, run_id: 'manual', ticket_id: null, agent_type: agentType, status: 'succeeded', error: null, task, summary: '', result, artifacts: [], usage: null, started_at: now, finished_at: now };
}

/** No plan: a minimal one that just names the repositories. For `code --repo org/name[@base]`. */
export function manualPlan(task: string, repos: string[], contextRepos: string[]): OutputDocument {
  const entries: { repo: string; access: 'read' | 'write'; base: string | null; changes: string }[] = [];
  for (const spec of repos) {
    const match = REPO_AT_BASE.exec(spec);
    if (!match) return fail(`--repo must look like org/name or org/name@branch: ${spec}`);
    entries.push({ repo: match[1] as string, access: 'write', base: match[2] ?? null, changes: '' });
  }
  for (const spec of contextRepos) {
    if (!REPO.test(spec)) return fail(`--context-repo must look like org/name: ${spec}`);
    entries.push({ repo: spec, access: 'read', base: null, changes: '' });
  }
  return manualDocument('manual', task, { title: '', repos: entries, plan_md: '' });
}

/** No code run: a minimal output that just names the pull requests. For `review --pr <url>`. */
export function manualPullRequests(task: string, urls: string[]): OutputDocument {
  const pullRequests = urls.map((url) => {
    const match = PR_URL.exec(url);
    if (!match) return fail(`--pr must look like https://github.com/org/name/pull/123: ${url}`);
    return { repo: match[2] as string, number: Number(match[3]), url, title: '', draft: false, state: 'open' };
  });
  return manualDocument('manual', task, { branch: '', pull_requests: pullRequests, unpublished: [] });
}
