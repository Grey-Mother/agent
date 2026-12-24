#!/usr/bin/env node
// Start an agent run by hand and follow it. It does what a controller does in a factory: read
// the Job template the Helm chart published, fill in this run's values, create the Job.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DEFAULT_MODEL_KEY, TEMPLATE_CONFIGMAP, TEMPLATE_KEY, manualPlan, manualPullRequests, newRunId, renderJob } from './engine/job-template.ts';
import { Fatal, fail } from './engine/log.ts';
import { extractOutputDocument, parseOutputDocument } from './engine/output.ts';
import { AGENT_TYPE, DEFAULT_LLM_MODEL, RUN_ID } from './engine/settings.ts';
import type { OutputDocument } from './engine/types.ts';

const USAGE = `Start an agent run and follow it.

  agent-launch plan   --task "Add the ability to create new user types and audit what they do"
  agent-launch code   --from <plan-run-id>                 implement that plan, open draft pull requests
  agent-launch code   --repo acme/orders@main --task "..." no plan: you name the repositories
  agent-launch review --from <code-run-id>                 review the pull requests of that run
  agent-launch review --pr https://github.com/acme/orders/pull/12 --task "..."
  agent-launch <type> --ticket <id> --run-id <id>          with forge: a run it already knows;
                                                           what the run needs comes from it
  agent-launch output <run-id>                             print a finished run's output document

The first argument is the agent type: plan, code, review, or one you added.

Options:
  --task "text"            what to do (or --task-file <path>). Optional with --from and --input:
                           the run then continues the previous agent's task. With --ticket it
                           replaces forge's task for this run; leave it out to use forge's.
  --from <run-id>          give this run the output of an earlier run, read from its pod log
  --input <file>           the same, from a saved output document
  --repo org/name[@base]   code without a plan: change this repository (repeatable)
  --context-repo org/name  with --repo: a repository the agent may only read (repeatable)
  --pr <url>               review without a code run: this pull request (repeatable)
  --ticket <id>            the ticket this run belongs to
  --org <login>            the GitHub organization the run works in. Needed where the chart has
                           several (github.organizations), refused elsewhere: the run gets that
                           organization's GitHub App, docs and MCP servers
  --run-id <id>            default: <type>-<UTC date>-<UTC time>-<4 hex>. With forge, the
                           ID of the run it created
  --model <name>           a model name your LLM gateway offers (default: the chart's llm.defaultModel,
                           which is claude-opus-5-5 unless you changed it).
                           With forge, the model its instructions name wins
  -n, --namespace <ns>     default: $AGENT_NAMESPACE, else grey-mother
  --template-file <path>   read the Job template from a file and not from the cluster
  --no-follow              start the run and exit
  --dry-run                print the Job and exit
`;

interface Kubectl {
  status: number;
  stdout: string;
  stderr: string;
}

let namespace = 'grey-mother';

function kubectl(args: string[], input?: string): Kubectl {
  const result = spawnSync('kubectl', ['-n', namespace, ...args], { input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) fail(`could not run kubectl: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function kubectlOk(args: string[], input?: string): string {
  const result = kubectl(args, input);
  if (result.status !== 0) fail(`kubectl ${args.slice(0, 3).join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The output document a run printed in its pod log. */
function runOutput(runId: string): string {
  if (!RUN_ID.test(runId)) fail(`invalid run id '${runId}'`);
  // The agent container prints it; when preparation fails, the prepare container does.
  for (const container of ['agent', 'prepare']) {
    const logs = kubectl(['logs', `job/${runId}`, '-c', container]);
    const document = logs.status === 0 ? extractOutputDocument(logs.stdout) : '';
    if (document) return document;
  }
  return fail(`no output found for run ${runId} (still running, failed early, or its pod is gone)`);
}

function loadTemplate(templateFile: string | undefined): { template: string; defaultModel: string } {
  if (templateFile) return { template: readFileSync(templateFile, 'utf8'), defaultModel: '' };
  const configMap = kubectl(['get', 'configmap', TEMPLATE_CONFIGMAP, '-o', 'json']);
  if (configMap.status !== 0) {
    fail(`could not read the Job template (ConfigMap ${TEMPLATE_CONFIGMAP} in namespace ${namespace}). Is the Helm chart installed there? ${configMap.stderr.trim()}`);
  }
  const data = JSON.parse(configMap.stdout).data ?? {};
  if (!data[TEMPLATE_KEY]) fail(`ConfigMap ${TEMPLATE_CONFIGMAP} has no key ${TEMPLATE_KEY}`);
  return { template: data[TEMPLATE_KEY], defaultModel: data[DEFAULT_MODEL_KEY] ?? '' };
}

function containerState(pod: any, name: string): string {
  const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
  const state = statuses.find((s: any) => s.name === name)?.state ?? {};
  if (state.running) return 'running';
  if (state.terminated) return 'terminated';
  if (state.waiting) return `waiting:${state.waiting.reason ?? ''}`;
  return 'none';
}

async function follow(runId: string): Promise<boolean> {
  let podName = '';
  for (let i = 0; i < 120 && !podName; i++) {
    const pods = kubectl(['get', 'pods', '-l', `job-name=${runId}`, '-o', 'jsonpath={.items[0].metadata.name}']);
    podName = pods.status === 0 ? pods.stdout.trim() : '';
    if (!podName) await sleep(1000);
  }
  if (!podName) fail(`the pod did not appear; check: kubectl -n ${namespace} describe job ${runId}`);
  const getPod = (): any => JSON.parse(kubectlOk(['get', 'pod', podName, '-o', 'json']));

  containers: for (const container of ['prepare', 'agent']) {
    for (;;) {
      const pod = getPod();
      const state = containerState(pod, container);
      if (state === 'running' || state === 'terminated') break;
      if (['waiting:ErrImagePull', 'waiting:ImagePullBackOff', 'waiting:InvalidImageName', 'waiting:CreateContainerConfigError'].includes(state)) {
        fail(`${container}: ${state.slice('waiting:'.length)}. See: kubectl -n ${namespace} describe pod ${podName}`);
      }
      // prepare failed; the agent container will never start.
      if (pod.status?.phase === 'Failed') break containers;
      await sleep(2000);
    }
    console.log(`──────── ${container}`);
    await new Promise<void>((resolve) => {
      spawn('kubectl', ['-n', namespace, 'logs', '-f', podName, '-c', container], { stdio: 'inherit' }).on('close', () => resolve());
    });
  }

  await sleep(2000);
  console.log('────────');
  const pod = getPod();
  for (const status of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    const done = status.state?.terminated;
    if (done) console.log(`${status.name}: exit ${done.exitCode}${done.message ? ` — ${done.message}` : ''}`);
  }
  return pod.status?.phase === 'Succeeded';
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      task: { type: 'string' },
      'task-file': { type: 'string' },
      from: { type: 'string' },
      input: { type: 'string' },
      repo: { type: 'string', multiple: true },
      'context-repo': { type: 'string', multiple: true },
      pr: { type: 'string', multiple: true },
      ticket: { type: 'string' },
      org: { type: 'string' },
      'run-id': { type: 'string' },
      model: { type: 'string' },
      namespace: { type: 'string', short: 'n' },
      'template-file': { type: 'string' },
      'no-follow': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || positionals.length === 0) {
    process.stdout.write(USAGE);
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  namespace = values.namespace ?? process.env.AGENT_NAMESPACE ?? 'grey-mother';

  if (positionals[0] === 'output') {
    if (positionals.length !== 2) fail('usage: agent-launch output <run-id>');
    process.stdout.write(`${runOutput(positionals[1] as string)}\n`);
    return;
  }

  const agentType = positionals[0] as string;
  if (positionals.length !== 1) fail(`unexpected argument '${positionals[1]}' (see --help)`);
  if (!AGENT_TYPE.test(agentType)) fail(`invalid agent type '${agentType}'`);

  const repos = values.repo ?? [];
  const contextRepos = values['context-repo'] ?? [];
  const prs = values.pr ?? [];
  const sources = [values.from, values.input, repos.length ? 'repo' : '', prs.length ? 'pr' : ''].filter(Boolean).length;
  if (sources > 1) fail('use only one of --from, --input, --repo and --pr');
  if (contextRepos.length && !repos.length) fail('--context-repo needs --repo');

  let task = values['task-file'] ? readFileSync(values['task-file'], 'utf8') : (values.task ?? '');
  const runId = values['run-id'] ?? newRunId(agentType);
  const { template, defaultModel } = loadTemplate(values['template-file']);
  const model = values.model || defaultModel || DEFAULT_LLM_MODEL;
  // A login means the same in either case; the organization's Secrets and ConfigMaps are named in lower case.
  const githubOrg = (values.org ?? '').toLowerCase();
  const job = renderJob(template, { runId, agentType, model, ticketId: values.ticket ?? '', githubOrg });
  if (values['dry-run']) {
    process.stdout.write(job);
    return;
  }

  // This run's input: the previous agent's output document, if any.
  let input: OutputDocument | null = null;
  if (values.from) input = parseOutputDocument(runOutput(values.from), `the output of run ${values.from}`);
  else if (values.input) input = parseOutputDocument(readFileSync(values.input, 'utf8'), values.input);
  else if (repos.length) input = manualPlan(task, repos, contextRepos);
  else if (prs.length) input = manualPullRequests(task, prs);
  if (input) {
    if ((input.status ?? 'succeeded') !== 'succeeded') fail(`the input run did not succeed (status: ${input.status})`);
    if (!task.trim()) task = String(input.task ?? '');
  }
  if (!task.trim() && !values.ticket) fail('--task is empty');

  // The input goes in its own ConfigMap, owned by the Job so it is deleted together with it.
  const data: Record<string, string> = {};
  if (task.trim()) data.task = task;
  if (input) data['input.json'] = JSON.stringify(input);
  const inputName = `${runId}-input`;
  const hasInput = Object.keys(data).length > 0;
  if (hasInput) {
    kubectlOk(['create', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: inputName, labels: { 'run-id': runId } }, data }));
  }
  kubectlOk(['create', '-f', '-'], job);
  if (hasInput) {
    const uid = kubectlOk(['get', 'job', runId, '-o', 'jsonpath={.metadata.uid}']).trim();
    const owner = { metadata: { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: runId, uid }] } };
    kubectlOk(['patch', 'configmap', inputName, '--type', 'merge', '-p', JSON.stringify(owner)]);
  }

  console.log(`run:    ${runId}   (agent type: ${agentType})`);
  console.log(`model:  ${model}`);
  if (values.ticket) console.log(`ticket: ${values.ticket}`);
  if (githubOrg) console.log(`org:    ${githubOrg}`);
  if (input) {
    console.log(`input:  ${input.agent_type ?? '?'} run ${input.run_id ?? '?'}`);
    const result = input.result as any;
    for (const name of Array.isArray(result?.repositories) ? result.repositories : []) console.log(`        ${name}${result?.bases?.[name] ? ` @${result.bases[name]}` : ''}`);
    for (const name of Array.isArray(result?.reference_repositories) ? result.reference_repositories : []) console.log(`        ${name} (read only)`);
    for (const pr of Array.isArray(result?.pull_requests) ? result.pull_requests : []) console.log(`        ${pr.url}`);
  }
  if (values['no-follow']) {
    console.log(`follow: kubectl -n ${namespace} logs -f job/${runId} --all-containers --prefix`);
    console.log(`output: agent-launch output ${runId}`);
    return;
  }

  const succeeded = await follow(runId);
  if (!succeeded) fail(`run ${runId} FAILED`);
  if (agentType === 'plan') console.log(`next:   agent-launch code --from ${runId}`);
  if (agentType === 'code') console.log(`next:   agent-launch review --from ${runId}`);
}

try {
  await main();
} catch (err) {
  console.error(`error: ${err instanceof Fatal ? err.message : ((err as Error).stack ?? err)}`);
  process.exitCode = 1;
}
