// Container 2 (main): run OpenCode headless on the task, check the work, report the result.
// The same code for every agent type; what differs comes from the type's hooks.
// This container holds the short-lived GitHub token prepare minted, the LLM gateway key and, for a run on an AI plan, its token.
// It never sees the GitHub App key.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentTypeDir, loadSpecificAgent } from './agent-type.ts';
import { hideSecrets, hideSecretsIn, planProblemOf } from './ai-plan.ts';
import { credentialHelper, exec, gitTry } from './exec.ts';
import { githubGet } from './github.ts';
import { Fatal, errorMessage, fail, log, writeTerminationMessage } from './log.ts';
import { cacheWarning, childEnv, chooseApi, deploymentEffort, installPromptAndSkills, logMcp, mcpSecrets, opencodeLogTail, preflight, runOpenCode, writeOpenCodeConfig } from './opencode.ts';
import { isArtifactType, isListOf, isRecord, isSucceeded, isText, parseJson, printOutputDocument, readIfExists, readRepos, withArtifacts } from './output.ts';
import { MODEL_FILE, TASK_FILE, TICKET_FILE } from './settings.ts';
import type { Settings } from './settings.ts';
import { NoPlanToken, checkForge, fetchPlanToken, isMissed, isTicketPullRequest, postEvents, reportEnded, reportRunning, forgeEnabled, saveArtifacts } from './forge-api.ts';
import type { ForgeRun, SavedArtifacts } from './forge-api.ts';
import { NARRATION, RunEvents } from './run-events.ts';
import { describeModels, modelNames, readNamedModels, resolveModels } from './run-models.ts';
import { saveWork } from './save-work.ts';
import { artifactsNote } from './ticket-artifacts.ts';
import type { AgentResult, AgentType, LlmApi, NamedModels, OutputDocument, ReportEvent, RunArtifact, RunContext, RunModels, RunTicket, TicketArtifact } from './types.ts';

function isTicketArtifact(value: unknown): value is TicketArtifact {
  const artifact: boolean = isRecord(value) && isArtifactType(value.type) && isText(value.name) && isText(value.file);

  return artifact;
}

function isRunTicket(value: unknown): value is RunTicket {
  const ticket: boolean =
    isRecord(value) &&
    isListOf(value.repositories, isText) &&
    isListOf(value.pull_requests, isTicketPullRequest) &&
    isListOf(value.artifacts, isTicketArtifact);

  return ticket;
}

// NOTE: prepare saved the ticket; a run without one (a type that needs none) gets an empty ticket
function readTicket(settings: Settings): RunTicket {
  const file: string = join(settings.metaDir, TICKET_FILE);
  const saved: string | null = readIfExists(file);
  const empty: RunTicket = { repositories: [], pull_requests: [], artifacts: [] };
  const ticket: unknown = saved ? parseJson(saved) : empty;

  if (!isRunTicket(ticket)) return fail(`${file} is not usable: it needs the ticket's repositories, pull requests and artifacts, as prepare saves them`);

  return ticket;
}

// NOTE: the model forge's instructions name wins over the deployment's and the default; prepare saved it only when forge named one
function withRunModel(settings: Settings): Settings {
  const model: string = (readIfExists(join(settings.metaDir, MODEL_FILE)) ?? '').trim();
  const effective: Settings = model ? { ...settings, llmModel: model } : settings;

  return effective;
}

interface Saved {
  // NOTE: what goes into result.artifacts: with forge the ids of the saved artifacts, without it the artifacts themselves
  artifacts: readonly unknown[];
  // NOTE: why forge did not save one of them, or ''
  error: string;
}

// NOTE: without forge there is nowhere to save an artifact, so it travels in the output document, content included
async function saveMade(settings: Settings, made: RunArtifact[]): Promise<Saved> {
  if (!made.length || !forgeEnabled(settings)) return { artifacts: made, error: '' };

  const { saved, error }: SavedArtifacts = await saveArtifacts(settings, made);
  const result: Saved = { artifacts: saved, error };

  return result;
}

function createContext(settings: Settings, startedAt: string, env: NodeJS.ProcessEnv, secrets: readonly string[]): RunContext {
  return {
    settings,
    owner: (readIfExists(join(settings.metaDir, 'owner')) ?? '').trim(),
    task: readIfExists(join(settings.metaDir, TASK_FILE)) ?? '',
    ticket: readTicket(settings),
    repos: readRepos(settings.metaDir),
    startedAt,
    log: (message) => log(hideSecrets(secrets, message)),
    fail,
    readOutputFile: (name) => readIfExists(join(settings.agentOutputDir, name)),
    readMeta: (name) => readIfExists(join(settings.metaDir, name)),
    git: (args, cwd) => gitTry(args, { cwd, env }),
    github: (path) => githubGet(settings.githubApiUrl, settings.githubTokenFile, path),
  };
}

function readGithubToken(settings: Settings): string {
  const token: string = (readIfExists(settings.githubTokenFile) ?? '').trim();

  return token;
}

// NOTE: every secret the engine knows of in this container, but the plan's token, which it asks for later
function readSecrets(settings: Settings): string[] {
  const secrets: string[] = [readGithubToken(settings), settings.llmApiKey, settings.runCode, ...mcpSecrets(settings, process.env)];

  return secrets;
}

/** git and gh use the short-lived token. git sends it only to https://<the GitHub host>. */
async function configureGit(settings: Settings, env: NodeJS.ProcessEnv): Promise<void> {
  const set = async (key: string, value: string): Promise<void> => {
    const result = await exec('git', ['config', '--global', key, value], { env });
    if (result.code !== 0) fail(`git config ${key} failed: ${result.stderr.trim()}`);
  };
  await set('user.name', settings.gitAuthorName);
  await set('user.email', settings.gitAuthorEmail);
  if (existsSync(settings.githubTokenFile)) {
    await set(`credential.https://${settings.githubHost}.helper`, credentialHelper(settings.githubHost, settings.githubTokenFile));
  }
}

// NOTE: the check could not run, or it found work that did not reach a pull request
function isUndelivered(checked: AgentResult | null): boolean {
  const undelivered: boolean = !checked || checked.status === 'incomplete';

  return undelivered;
}

interface Decided {
  models: RunModels;
  // NOTE: what chooseApi gave: apiOf says which models use it. A run on an AI plan uses none
  api: LlmApi;
}

async function decideModels(settings: Settings, planToken: string): Promise<Decided> {
  const named: NamedModels = readNamedModels(settings);
  // NOTE: a run on an AI plan does not use the gateway, so there is no route to check, and LLM_MODEL_OPTIONS are not for it
  if (planToken) return { models: resolveModels(named), api: 'openai' };
  const names: string[] = modelNames(named);
  const api: LlmApi = await chooseApi(settings, undefined, names);
  const effort: string | undefined = deploymentEffort(settings, api);
  const models: RunModels = resolveModels(named, effort);

  return { models, api };
}

interface Outcome {
  status: OutputDocument['status'];
  error?: string;
  message: string;
  summary: string;
  result?: unknown;
  usage?: OutputDocument['usage'];
  fallback_reason?: OutputDocument['fallback_reason'];
}

async function work(agent: AgentType, settings: Settings, startedAt: string, planToken: string, secrets: readonly string[], report: ReportEvent): Promise<Outcome> {
  for (const [name, value] of [['LLM_BASE_URL', settings.llmBaseUrl], ['LLM_API_KEY', settings.llmApiKey]] as const) {
    if (!value) fail(`${name} is required`);
  }
  const githubToken: string = readGithubToken(settings);
  // NOTE: the model can make git run a command of its own (.git/config), so the engine's git never holds the plan's token
  const env = childEnv(settings, githubToken, '');
  const opencodeEnv = childEnv(settings, githubToken, planToken);
  const ctx = createContext(settings, startedAt, env, secrets);
  if (!ctx.task.trim()) fail(`the task is empty (${join(settings.metaDir, TASK_FILE)})`);
  mkdirSync(settings.outDir, { recursive: true });

  await configureGit(settings, env);
  const skills = installPromptAndSkills(settings, agentTypeDir(settings));
  const { models, api }: Decided = await decideModels(settings, planToken);
  const mcpServers: string[] = writeOpenCodeConfig(settings, agent.permissions?.(ctx) ?? [], opencodeEnv, planToken, models, api);
  log(`type=${settings.agentType} ${describeModels(models)} skills=[${skills.join(' ')}]`);

  // The prompt: the task, the facts of this run, and the request to say what it does. Standing rules live in the system prompt.
  const note: string = artifactsNote(ctx.ticket.artifacts);
  const facts: string = agent.prompt(ctx);
  const context: string = note ? `${facts.trimEnd()}\n${note}` : facts;
  const prompt: string = `${ctx.task}\n\n---\n${context.trimEnd()}\n\n${NARRATION}`;

  if (!planToken) await preflight(settings, modelNames(models));
  if (forgeEnabled(settings)) await reportRunning(settings);

  log(`starting OpenCode (timeout ${settings.timeoutSeconds}s)`);
  const run = await runOpenCode(settings, models.worker, prompt, opencodeEnv, mcpServers, planToken, secrets, report);
  writeFileSync(join(settings.outDir, 'summary.md'), run.summary);
  writeFileSync(join(settings.outDir, 'usage.json'), JSON.stringify(run.usage, null, 2));
  log(`usage: ${JSON.stringify(run.usage)}`);
  const uncached: string = cacheWarning(run.usage);
  if (uncached) log(uncached);
  if (run.mcpSummary) logMcp(settings, run.mcpSummary, startedAt, secrets);

  let runError = '';
  if (run.timedOut) {
    runError = `the agent timed out after ${settings.timeoutSeconds}s`;
  } else if (run.exitCode !== 0) {
    const tail = opencodeLogTail(settings);
    if (tail) process.stdout.write(`${tail}\n`);
    runError = `opencode exited with code ${run.exitCode}${run.lastError ? `: ${run.lastError}` : ''}`;
  } else if (run.lastError) {
    runError = `opencode reported an error: ${run.lastError}`;
  } else if (!run.hasFinalMessage) {
    runError = 'the agent produced no final message';
  }

  // NOTE: before the check, whose calls to GitHub can take the time that is left until the pod's limit
  if (runError) await saveWork(ctx, env, secrets);

  // The agent type checks what really exists. It does not rely on what the model says it did.
  let checked: AgentResult | null = null;
  let checkError = '';
  try {
    checked = await agent.result(ctx);
  } catch (err) {
    checkError = err instanceof Fatal ? err.message : errorMessage(err);
  }

  if (!runError && isUndelivered(checked)) await saveWork(ctx, env, secrets);

  const problem: OutputDocument['fallback_reason'] = planToken ? planProblemOf(run) : undefined;
  const base: Pick<Outcome, 'summary' | 'usage' | 'fallback_reason'> = { summary: run.summary, usage: run.usage, ...(problem && { fallback_reason: problem }) };
  // NOTE: what the run made is saved in forge first; the result then names it, where forge reads it: result.artifacts.
  // A run that failed hands over nothing: a plan cut short by the timeout must not become the ticket's plan
  const made: RunArtifact[] = runError ? [] : (checked?.artifacts ?? []);
  const safe: RunArtifact[] = hideSecretsIn(secrets, made);
  const saved: Saved = await saveMade(settings, safe);
  const result: unknown = checked?.result == null ? undefined : withArtifacts(checked.result, saved.artifacts);
  if (runError) {
    // The run failed, but still report what got done (for example pull requests already opened).
    return { ...base, status: 'failed', error: runError, message: runError, result };
  }
  if (!checked) return { ...base, status: 'failed', error: checkError, message: checkError };
  // NOTE: work the next run cannot find is not delivered, so the run does not count as a success
  if (saved.error) return { ...base, status: 'failed', error: saved.error, message: saved.error, result };

  const shown = agent.show?.(ctx, checked.result);
  if (shown) {
    const text: string = hideSecrets(secrets, shown.trimEnd());
    process.stdout.write(`${text}\n`);
  }

  const status = checked.status ?? 'succeeded';
  return {
    ...base,
    status,
    ...(!isSucceeded(status) && { error: checked.message }),
    message: checked.message ?? '',
    result,
  };
}

// NOTE: forge records a run that did not succeed with its reason, so one that ended without a message still gets one
function reasonOf(outcome: Outcome): string {
  const reason: string = outcome.error || (outcome.status === 'incomplete' ? 'the work is incomplete' : 'the run failed without saying why');

  return reason;
}

/** Runs the agent container from start to finish. Returns the output document; throws when the run did not succeed. */
export async function run(deployed: Settings): Promise<OutputDocument> {
  const startedAt = new Date().toISOString();
  const settings: Settings = withRunModel(deployed);
  checkForge(settings);
  const agent = await loadSpecificAgent(settings);

  let outcome: Outcome;
  let secrets: string[] = [];
  // NOTE: without forge there is nobody to send them to
  const events: RunEvents | undefined = forgeEnabled(settings) ? new RunEvents((batch) => postEvents(settings, batch), (text) => hideSecrets(secrets, text)) : undefined;
  const report: ReportEvent = (type, text) => events?.add(type, text);
  try {
    secrets = readSecrets(settings);
    const planToken: string = settings.runCode ? await fetchPlanToken(settings) : '';
    secrets = [planToken, ...secrets];
    outcome = await work(agent, settings, startedAt, planToken, secrets, report);
  } catch (err) {
    const message = err instanceof Error ? err.message : errorMessage(err);
    const details: string = hideSecrets(secrets, errorMessage(err));
    const reason: Outcome['fallback_reason'] = err instanceof NoPlanToken ? 'no_token' : undefined;
    if (!(err instanceof Fatal)) log(`ERROR: ${details}`);
    outcome = { status: 'failed', error: message, message, summary: '', ...(reason && { fallback_reason: reason }) };
  }

  outcome = hideSecretsIn(secrets, outcome);

  if (!isSucceeded(outcome.status)) report('error', reasonOf(outcome));
  // NOTE: not awaited, so the report never waits for the last events; they go out while it does
  void events?.close();

  // One output document, the same shape for every agent type.
  const document: OutputDocument = {
    version: 1,
    run_id: settings.runId,
    ticket_id: settings.ticketId || null,
    agent_type: settings.agentType,
    status: outcome.status,
    ...(!isSucceeded(outcome.status) && { error: reasonOf(outcome) }),
    task: hideSecrets(secrets, readIfExists(join(settings.metaDir, TASK_FILE)) ?? ''),
    summary: outcome.summary,
    ...(outcome.result != null && { result: outcome.result }),
    ...(outcome.usage && { usage: outcome.usage }),
    ...(outcome.fallback_reason && { fallback_reason: outcome.fallback_reason }),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
  };
  try {
    mkdirSync(settings.outDir, { recursive: true });
    writeFileSync(join(settings.outDir, 'output.json'), JSON.stringify(document, null, 2));
  } catch {
    // The log and forge still get the document.
  }
  printOutputDocument(document);
  const recorded: ForgeRun | null = forgeEnabled(settings) ? await reportEnded(settings, document) : null;

  if (document.status === 'succeeded') {
    // NOTE: forge has the last word on a run it could not use
    if (isMissed(recorded)) {
      const reason: string = recorded.error ? `: ${recorded.error}` : '';

      fail(`forge recorded the run as ${recorded.status}${reason}`);
    }
    writeTerminationMessage(settings.terminationLog, outcome.message || 'done');
    log(`done${outcome.message ? `: ${outcome.message}` : ''}`);
    return document;
  }
  return fail(document.status === 'failed' ? outcome.message || 'see the log' : `${document.status}: ${outcome.message || 'see the log'}`);
}
