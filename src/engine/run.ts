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
import { cacheWarning, childEnv, decideModels, installPromptAndSkills, logMcp, mcpSecrets, opencodeLogTail, preflight, runOpenCode, writeOpenCodeConfig } from './opencode.ts';
import type { OpenCodeRun } from './opencode.ts';
import { isArtifactType, isListOf, isRecord, isSucceeded, isText, parseJson, printOutputDocument, readIfExists, readRepos, withArtifacts } from './output.ts';
import { MODEL_FILE, SAVE_AFTER_STOP_MS, TASK_FILE, TERMINATED, TICKET_FILE } from './settings.ts';
import type { Settings } from './settings.ts';
import * as ForgeApi from './forge-api.ts';
import { NARRATION, RunEvents } from './run-events.ts';
import { describeModels, modelNames } from './run-models.ts';
import { publishScreenshots, saveScreenshots } from './screenshots.ts';
import { Shutdown } from './shutdown.ts';
import { saveWork } from './save-work.ts';
import { artifactsNote } from './ticket-artifacts.ts';
import type { AgentResult, AgentType, DecidedModels, ForgeMcp, OutputDocument, ReportEvent, RunArtifact, RunContext, RunTicket, TicketArtifact } from './types.ts';
import type { CheckedWork, Delivery, Screenshots } from './types.ts';

function isTicketArtifact(value: unknown): value is TicketArtifact {
  const artifact: boolean = isRecord(value) && isArtifactType(value.type) && isText(value.name) && isText(value.file);

  return artifact;
}

function isRunTicket(value: unknown): value is RunTicket {
  const ticket: boolean =
    isRecord(value) &&
    isListOf(value.repositories, isText) &&
    isListOf(value.pull_requests, ForgeApi.isTicketPullRequest) &&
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
  if (!made.length || !ForgeApi.forgeEnabled(settings)) return { artifacts: made, error: '' };

  const { saved, error }: ForgeApi.SavedArtifacts = await ForgeApi.saveArtifacts(settings, made);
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
  const secrets: string[] = [readGithubToken(settings), settings.llmApiKey, settings.runCode, settings.mcpCode, ...mcpSecrets(settings, process.env)];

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

async function fetchForgeMcp(settings: Settings): Promise<ForgeMcp> {
  const asks: boolean = Boolean(settings.mcpCode) && ForgeApi.forgeEnabled(settings);
  const none: ForgeMcp = { servers: [], tokens: [] };
  const answer: ForgeMcp = asks ? await ForgeApi.fetchMcpServers(settings) : none;

  return answer;
}

// NOTE: the check could not run, or it found work that did not reach a pull request
function isUndelivered(checked: AgentResult | null): boolean {
  const undelivered: boolean = !checked || checked.status === 'incomplete';

  return undelivered;
}

interface Outcome {
  status: OutputDocument['status'];
  error?: string;
  message: string;
  summary: string;
  result?: unknown;
  usage?: OutputDocument['usage'];
  fallback_reason?: OutputDocument['fallback_reason'];
  // NOTE: the result has no artifact but screenshots
  onlyScreenshots?: boolean;
}

// The agent type checks what really exists. It does not rely on what the model says it did.
async function checkWork({ agent, ctx, shutdown }: Delivery): Promise<CheckedWork> {
  try {
    const checking: Promise<AgentResult> = agent.result(ctx);
    const result: AgentResult = await shutdown.race(checking);
    const checked: CheckedWork = { result, error: '' };

    return checked;
  } catch (err) {
    const error: string = errorMessage(err);
    const failed: CheckedWork = { result: null, error };

    return failed;
  }
}

function isTerminated(error: string): boolean {
  const terminated: boolean = error === TERMINATED;

  return terminated;
}

function describeOutcome({ agent, ctx, secrets, runError, base }: Delivery, checked: CheckedWork, saved: Saved, result: unknown): Outcome {
  // The run failed, but still report what got done (for example pull requests already opened).
  if (runError) return { ...base, status: 'failed', error: runError, message: runError, result };
  if (!checked.result) return { ...base, status: 'failed', error: checked.error, message: checked.error };
  // NOTE: work the next run cannot find is not delivered, so the run does not count as a success
  if (saved.error) return { ...base, status: 'failed', error: saved.error, message: saved.error, result };

  const { status = 'succeeded', message = '' }: AgentResult = checked.result;
  const shown: string | undefined = agent.show?.(ctx, checked.result.result);
  if (shown) {
    const text: string = hideSecrets(secrets, shown.trimEnd());
    process.stdout.write(`${text}\n`);
  }

  const onlyScreenshots: boolean = !saved.artifacts.length;
  const outcome: Outcome = { ...base, status, ...(!isSucceeded(status) && { error: message }), message, result, onlyScreenshots };

  return outcome;
}

/** What follows OpenCode: the save, the screenshots, the check and the artifacts. Throws when the run has to stop. */
async function deliver(delivery: Delivery): Promise<Outcome> {
  const { agent, settings, ctx, env, secrets, shutdown, runError, save }: Delivery = delivery;
  // NOTE: before the check, whose calls to GitHub can take the time that is left until the pod's limit
  if (runError) await save();
  shutdown.check();

  // NOTE: before the check, which then covers the commits this makes. A run that failed publishes nothing
  const publishes: boolean = Boolean(agent.screenshots) && !runError;
  // NOTE: awaited and not raced, so its git commands have ended before a save works in the same clone
  const screenshots: Screenshots = publishes ? await publishScreenshots(ctx, env, secrets, shutdown.signal) : { artifacts: [] };
  shutdown.check();

  const checked: CheckedWork = await checkWork(delivery);
  if (!runError && isUndelivered(checked.result)) await save();
  // NOTE: checkWork turns a stop into a failed check, which this makes a stop again
  if (shutdown.requested) logFailure(secrets, checked.error);
  shutdown.check();

  // NOTE: what the run made is saved in forge first; the result then names it, where forge reads it: result.artifacts.
  // A run that failed hands over nothing: a plan cut short by the timeout must not become the ticket's plan
  const made: RunArtifact[] = runError ? [] : (checked.result?.artifacts ?? []);
  const safe: RunArtifact[] = hideSecretsIn(secrets, made);
  const saving: Promise<Saved> = saveMade(settings, safe);
  const saved: Saved = await shutdown.race(saving);
  // NOTE: after the run's other artifacts, and only when there is a result to name them in
  const delivered: unknown = checked.result?.result == null ? undefined : withArtifacts(checked.result.result, saved.artifacts);
  const naming: Promise<unknown> = saveScreenshots(settings, screenshots, delivered);
  const result: unknown = await shutdown.race(naming);
  const outcome: Outcome = describeOutcome(delivery, checked, saved, result);

  return outcome;
}

// NOTE: why OpenCode's run failed, or ''
function runErrorOf(run: OpenCodeRun, settings: Settings, secrets: readonly string[], { requested }: Shutdown): string {
  const { exitCode, lastError }: OpenCodeRun = run;
  if (requested) return TERMINATED;
  if (run.timedOut) return `the agent timed out after ${settings.timeoutSeconds}s`;
  if (exitCode) {
    const printed: string = opencodeLogTail(settings);
    // NOTE: a log that could be neither rewritten nor removed still holds its secrets
    const tail: string = hideSecrets(secrets, printed);
    if (tail) process.stdout.write(`${tail}\n`);
    const cause: string = lastError ? `: ${lastError}` : '';

    return `opencode exited with code ${exitCode}${cause}`;
  }

  if (lastError) return `opencode reported an error: ${lastError}`;
  const missing: string = run.hasFinalMessage ? '' : 'the agent produced no final message';

  return missing;
}

function createSave(ctx: RunContext, env: NodeJS.ProcessEnv, secrets: readonly string[], shutdown: Shutdown): Delivery['save'] {
  let saving: Promise<void> | undefined;
  const save = (): Promise<void> => {
    if (saving) return saving;
    // NOTE: counts from the stop, or from now when that was before, so a raised SAVE_TIMEOUT never costs the run its report
    const stop: AbortSignal = shutdown.signalAfter(SAVE_AFTER_STOP_MS);
    saving = saveWork(ctx, env, secrets, stop);

    return saving;
  };

  return save;
}

// NOTE: the report of a stopped run says only `terminated`, so what else went wrong is in the log
function logFailure(secrets: readonly string[], error: string): void {
  if (!error || isTerminated(error)) return;
  const reason: string = hideSecrets(secrets, error);
  log(`WARNING: besides being stopped, the run failed: ${reason}`);
}

async function deliverOrStop(delivery: Delivery): Promise<Outcome> {
  const { secrets, shutdown, runError, base, save }: Delivery = delivery;
  try {
    const outcome: Outcome = await deliver(delivery);

    return outcome;
  } catch (err) {
    if (!shutdown.requested) throw err;
    const thrown: string = errorMessage(err);
    logFailure(secrets, runError);
    logFailure(secrets, thrown);
    await save();
    const { summary, usage }: Delivery['base'] = base;
    const stopped: Outcome = { status: 'failed', error: TERMINATED, message: TERMINATED, summary, usage };

    return stopped;
  }
}

function checkGateway({ llmBaseUrl, llmApiKey }: Settings, planToken: string): void {
  for (const [name, value] of [['LLM_BASE_URL', llmBaseUrl], ['LLM_API_KEY', llmApiKey]] as const) {
    if (!value && !planToken) fail(`${name} is required`);
  }
}

// The prompt: the task, the facts of this run, and the request to say what it does. Standing rules live in the system prompt.
function createPrompt(agent: AgentType, ctx: RunContext): string {
  const note: string = artifactsNote(ctx.ticket.artifacts);
  const facts: string = agent.prompt(ctx);
  const context: string = note ? `${facts.trimEnd()}\n${note}` : facts;
  const prompt: string = `${ctx.task}\n\n---\n${context.trimEnd()}\n\n${NARRATION}`;

  return prompt;
}

// NOTE: the last waits before OpenCode: the gateway has the models, and forge knows that the run works
async function announce(settings: Settings, models: DecidedModels['models'], planToken: string, shutdown: Shutdown): Promise<void> {
  if (!planToken) {
    const names: string[] = modelNames(models);
    const checking: Promise<void> = preflight(settings, names);
    await shutdown.race(checking);
  }

  if (ForgeApi.forgeEnabled(settings)) {
    const reporting: Promise<void> = ForgeApi.reportRunning(settings);
    await shutdown.race(reporting);
  }
}

function recordRun(run: OpenCodeRun, settings: Settings, startedAt: string, secrets: readonly string[]): void {
  writeFileSync(join(settings.outDir, 'summary.md'), run.summary);
  writeFileSync(join(settings.outDir, 'usage.json'), JSON.stringify(run.usage, null, 2));
  log(`usage: ${JSON.stringify(run.usage)}`);
  const uncached: string = cacheWarning(run.usage);
  if (uncached) log(uncached);
  if (run.mcpSummary) logMcp(settings, run.mcpSummary, startedAt, secrets);
}

async function work(agent: AgentType, settings: Settings, startedAt: string, planToken: string, forgeServers: ForgeMcp['servers'], secrets: readonly string[], report: ReportEvent, shutdown: Shutdown): Promise<Outcome> {
  checkGateway(settings, planToken);
  const githubToken: string = readGithubToken(settings);
  // NOTE: the model can make git run a command of its own (.git/config), so the engine's git never holds the plan's token
  const env = childEnv(settings, githubToken, '');
  const opencodeEnv = childEnv(settings, githubToken, planToken, forgeServers);
  const ctx = createContext(settings, startedAt, env, secrets);
  if (!ctx.task.trim()) fail(`the task is empty (${join(settings.metaDir, TASK_FILE)})`);
  mkdirSync(settings.outDir, { recursive: true });

  const configuring: Promise<void> = configureGit(settings, env);
  await shutdown.race(configuring);
  const skills = installPromptAndSkills(settings, agentTypeDir(settings));
  const deciding: Promise<DecidedModels> = decideModels(settings, planToken);
  const { models, api }: DecidedModels = await shutdown.race(deciding);
  const mcpServers: string[] = writeOpenCodeConfig(settings, agent.permissions?.(ctx) ?? [], opencodeEnv, planToken, models, api, forgeServers);
  log(`type=${settings.agentType} ${describeModels(models)} skills=[${skills.join(' ')}]`);
  const prompt: string = createPrompt(agent, ctx);
  await announce(settings, models, planToken, shutdown);

  log(`starting OpenCode (timeout ${settings.timeoutSeconds}s)`);
  const run: OpenCodeRun = await runOpenCode(settings, models.worker, prompt, opencodeEnv, mcpServers, planToken, secrets, report, shutdown.signal);
  recordRun(run, settings, startedAt, secrets);
  const runError: string = runErrorOf(run, settings, secrets, shutdown);
  const problem: OutputDocument['fallback_reason'] = planToken ? planProblemOf(run) : undefined;
  const base: Delivery['base'] = { summary: run.summary, usage: run.usage, ...(problem && { fallback_reason: problem }) };
  const save: Delivery['save'] = createSave(ctx, env, secrets, shutdown);
  const outcome: Outcome = await deliverOrStop({ agent, settings, ctx, env, secrets, shutdown, runError, base, save });

  return outcome;
}

// NOTE: forge records a run that did not succeed with its reason, so one that ended without a message still gets one
function reasonOf(outcome: Outcome): string {
  const reason: string = outcome.error || (outcome.status === 'incomplete' ? 'the work is incomplete' : 'the run failed without saying why');

  return reason;
}

// NOTE: a stop during the normal report does not replace it: the work was done, and a second report could overwrite a success
async function reportLast(settings: Settings, document: OutputDocument, { onlyScreenshots }: Outcome, { requested }: Shutdown): Promise<ForgeApi.ForgeRun | null> {
  if (requested) {
    await ForgeApi.reportTerminated(settings, document);

    return null;
  }

  const recorded: ForgeApi.ForgeRun | null = await ForgeApi.reportEnded(settings, document, onlyScreenshots);

  return recorded;
}

/** Runs the agent container from start to finish. Returns the output document; throws when the run did not succeed. */
export async function run(deployed: Settings, shutdown: Shutdown = new Shutdown()): Promise<OutputDocument> {
  const startedAt = new Date().toISOString();
  const settings: Settings = withRunModel(deployed);
  ForgeApi.checkForge(settings);
  const agent = await loadSpecificAgent(settings);

  let outcome: Outcome;
  let secrets: string[] = [];
  // NOTE: without forge there is nobody to send them to
  const events: RunEvents | undefined = ForgeApi.forgeEnabled(settings) ? new RunEvents((batch) => ForgeApi.postEvents(settings, batch), (text) => hideSecrets(secrets, text)) : undefined;
  const report: ReportEvent = (type, text) => events?.add(type, text);
  try {
    secrets = readSecrets(settings);
    const asking: Promise<string> = settings.runCode ? ForgeApi.fetchPlanToken(settings) : Promise.resolve('');
    const planToken: string = await shutdown.race(asking);
    secrets = [planToken, ...secrets];
    const listing: Promise<ForgeMcp> = fetchForgeMcp(settings);
    const { servers, tokens }: ForgeMcp = await shutdown.race(listing);
    secrets = [...tokens, ...secrets];
    outcome = await work(agent, settings, startedAt, planToken, servers, secrets, report, shutdown);
  } catch (err) {
    const message = err instanceof Error ? err.message : errorMessage(err);
    const details: string = hideSecrets(secrets, errorMessage(err));
    const reason: Outcome['fallback_reason'] = err instanceof ForgeApi.NoPlanToken ? 'no_token' : undefined;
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
  const recorded: ForgeApi.ForgeRun | null = ForgeApi.forgeEnabled(settings) ? await reportLast(settings, document, outcome, shutdown) : null;

  if (document.status === 'succeeded') {
    // NOTE: forge has the last word on a run it could not use
    if (ForgeApi.isMissed(recorded)) {
      const reason: string = recorded.error ? `: ${recorded.error}` : '';

      fail(`forge recorded the run as ${recorded.status}${reason}`);
    }
    writeTerminationMessage(settings.terminationLog, outcome.message || 'done');
    log(`done${outcome.message ? `: ${outcome.message}` : ''}`);
    return document;
  }
  return fail(document.status === 'failed' ? outcome.message || 'see the log' : `${document.status}: ${outcome.message || 'see the log'}`);
}
