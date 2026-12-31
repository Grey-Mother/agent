// OpenCode, the harness: its config, the check before it starts, the run itself, and what its
// event stream says about the run. Written for OpenCode v2 (see the version pinned in the Dockerfile).
import { spawn } from 'node:child_process';
import { closeSync, cpSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChildProcess } from 'child_process';
import { hideSecrets } from './ai-plan.ts';
import type { Interface } from 'readline';
import type { WriteStream } from 'fs';
import { fail, log } from './log.ts';
import { isRecord, isText } from './output.ts';
import { CLOSE_AFTER_MS, KILL_AFTER_MS, SHELL_FILE, SYSTEM_PROMPT_FILE } from './settings.ts';
import type { Settings } from './settings.ts';
import type { AgentModel, DecidedModels, ForgeMcpServer, LlmApi, LlmApiSetting, McpCount, NamedModels, PermissionRule, ReportEvent, RouteCheck, RouteState, RunModels, ScriptCall, SplitOptions, Stopper, ToolPart, ToolState, Usage } from './types.ts';
import { effortsOf, hasSubagents, modelNames, modelReference, readNamedModels, resolveModels } from './run-models.ts';

/** The provider name OpenCode knows the gateway by. Models are referenced as gateway/<model>. */
const PROVIDER = 'gateway';
/** OpenCode's package for each API of the gateway. Only the Anthropic one sends the model's reasoning back to it on the next turn. */
const PACKAGES: Record<LlmApi, string> = {
  openai: '@opencode/ai/providers/openai-compatible',
  anthropic: '@opencode/ai/providers/anthropic',
};
/** The setting each package reads the effort from. Claude Code's provider, for a run on an AI plan, takes the Anthropic one. */
const EFFORT_SETTINGS: Record<LlmApi, string> = { openai: 'reasoningEffort', anthropic: 'effort' };
/** The headers OpenCode's Anthropic package sends, so the check of the route asks the gateway the same way. */
const ANTHROPIC_VERSION = '2023-06-01';
const ROUTE_CHECK_TIMEOUT_MS = 15_000;
// NOTE: a gateway that restarts answers again within seconds, and one such answer must not decide the API of a whole run
const ROUTE_CHECK_ATTEMPTS = 3;
const ROUTE_CHECK_RETRY_MS = 2_000;
// NOTE: a gateway that serves the Anthropic Messages API knows the route and refuses a request without a body, with an error in Anthropic's shape
const REFUSED_STATUSES: readonly number[] = [400, 422];
// NOTE: answers that say the route is not there or the key is not taken on it, which another try would not change
const MISSING_STATUSES: readonly number[] = [401, 403, 404, 405, 501];
// NOTE: answers of a gateway that is busy or restarting, like every other 5xx
const BUSY_STATUSES: readonly number[] = [408, 425, 429];
const SERVER_ERROR = 500;
const ERROR_ENVELOPE = 'error';
/** What the check of the route found, in words, for the log. */
const ROUTE_FINDINGS: Record<RouteState, string> = {
  served: 'the gateway serves the Anthropic Messages API',
  missing: 'the gateway does not serve the Anthropic Messages API',
  unclear: 'the gateway did not answer as one that serves the Anthropic Messages API',
  unavailable: 'the gateway gave no answer that says whether it serves the Anthropic Messages API',
};
/** OpenCode's built-in provider that starts Claude Code, for a run on an AI plan. */
const PLAN_PROVIDER = 'claude-agent';
// NOTE: an ANTHROPIC_ variable would make Claude Code pay another way or send the token elsewhere
const PLAN_DROPPED_VARIABLES: readonly string[] = ['RUN_CODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];
// NOTE: `execute` and automations run the model's code inside OpenCode, which holds the plan's token; no run needs the others
const PLAN_DENIED: readonly string[] = ['execute', 'automation_*', 'generate_*', 'classify', 'opencode_models', 'opencode_session_*', 'opencode_worktree_*'];
const SKILL_ID = /^[a-z0-9][a-z0-9._-]*$/;
/** The key of the ConfigMap agent-<type> that holds the MCP servers of this agent type. */
const MCP_FILE = 'mcp.json';
// NOTE: shell/bash unsets every variable with this prefix
const MCP_TOKEN_VARIABLE: string = 'FORGE_MCP_TOKEN_';
/**
 * How long one MCP call may take, unless the server's own entry says otherwise. OpenCode's own
 * default is 12 hours, so one call that hangs would use up the whole run.
 */
const MCP_EXECUTION_TIMEOUT_MS = 300_000;
const ENV_PLACEHOLDER = /\{env:([^}]+)\}/g;
/** Where OpenCode writes its own log, under the home folder. It is lost with the pod. */
const OPENCODE_LOG = ['.local', 'share', 'opencode', 'log', 'opencode.log'];
/** One key=value pair of a line in OpenCode's log. A value with spaces is in double quotes. */
const LOG_FIELD = /([\w.]+)=("(?:[^"\\]|\\.)*"|\S*)/g;
/** The fields of such a line that say what went wrong with an MCP server. */
const MCP_LOG_FIELDS = ['server', 'status', 'status.status', 'status.error', 'error', 'errors', 'path', 'action'];
const MCP_WARNINGS_MAX = 20;
const LOG_TEXT_MAX = 300;
const NO_REASON = 'no reason given';
/** The input field that says what a call of this tool is about. Any other tool, an MCP one too, is shown by its name alone. */
const TARGET_FIELDS: Readonly<Record<string, string>> = { read: 'path', edit: 'path', write: 'path', grep: 'path', glob: 'pattern', shell: 'command', subagent: 'agent', skill: 'id' };
const COMMAND_MAX = 120;
// NOTE: exit code 1 of these only means "no": nothing found, or not the same
const ANSWERING_COMMANDS: readonly string[] = ['grep', 'rg', 'diff', 'test', '['];
const ANSWER_NO = 1;
/** Why a step ended that is followed by another one, once its tool calls are done. */
const MORE_STEPS = 'tool-calls';
/** What stands between a server's name and its tool: in a tool's name, and inside a Code Mode script. */
const TOOL_SEPARATOR = '_';
const SCRIPT_SEPARATOR = '.';

const userConfigDir = (settings: Settings): string => join(settings.home, '.config', 'opencode');

/**
 * The rules for every agent type. The type's own rules are added after these, and later rules
 * win. They reduce accidents; the security boundary is the token and the network policy.
 */
export function baseRules(settings: Settings): PermissionRule[] {
  return [
    { action: '*', resource: '*', effect: 'allow' },
    { action: 'question', resource: '*', effect: 'deny' },
    { action: 'webfetch', resource: '*', effect: 'deny' },
    { action: 'websearch', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '/tmp/*', effect: 'allow' },
    { action: 'external_directory', resource: `${userConfigDir(settings)}/skills/*`, effect: 'allow' },
    { action: 'external_directory', resource: `${settings.home}/.npm/*`, effect: 'allow' },
    { action: 'shell', resource: '*sudo *', effect: 'deny' },
  ];
}

/**
 * Installs the standing instructions and the skills of this agent type where OpenCode looks
 * for them. The system prompt is the one forge sent with the run's instructions (prepare saved
 * it in the meta folder). Only a run without one falls back to the ConfigMap agent-<type>
 * (mounted at configDir), and then to the default the image ships in the agent type's folder.
 * The ConfigMap can also add or replace skills. Returns the ids of the installed skills.
 */
export function installPromptAndSkills(settings: Settings, typeDir: string): string[] {
  const userDir = userConfigDir(settings);
  mkdirSync(join(userDir, 'skills'), { recursive: true });

  const fromForge = join(settings.metaDir, SYSTEM_PROMPT_FILE);
  const prompt = [fromForge, join(settings.configDir, 'system-prompt.md'), join(typeDir, 'system-prompt.md')].find((file) => existsSync(file));
  if (prompt) cpSync(prompt, join(userDir, 'AGENTS.md'));
  else log('note: this agent type has no system prompt');
  if (prompt) log(`system prompt: ${prompt === fromForge ? 'from forge\'s instructions' : `${prompt} (forge sent none)`}`);

  const skills = new Set<string>();
  const defaults = join(typeDir, 'skills');
  if (existsSync(defaults)) {
    for (const id of readdirSync(defaults)) {
      if (!SKILL_ID.test(id) || !existsSync(join(defaults, id, 'SKILL.md'))) continue;
      cpSync(join(defaults, id), join(userDir, 'skills', id), { recursive: true });
      skills.add(id);
    }
  }
  // ConfigMaps are flat, so skills/<id>/SKILL.md travels as the key skill.<id>.md.
  if (existsSync(settings.configDir)) {
    for (const file of readdirSync(settings.configDir)) {
      const match = /^skill\.(.+)\.md$/.exec(file);
      if (!match || !SKILL_ID.test(match[1] as string)) continue;
      const id = match[1] as string;
      mkdirSync(join(userDir, 'skills', id), { recursive: true });
      cpSync(join(settings.configDir, file), join(userDir, 'skills', id, 'SKILL.md'));
      skills.add(id);
    }
  }
  return [...skills].sort();
}

/** Matches anywhere in the name: gateways add prefixes, for example bedrock/us.anthropic.claude-opus-5-5. */
const isClaude = (model: string): boolean => /claude/i.test(model);

const isAuto = (setting: LlmApiSetting): boolean => setting === 'auto';
const isOpenAi = (setting: LlmApiSetting): boolean => setting === 'openai';
const isAnthropic = (api: LlmApi): boolean => api === 'anthropic';

/** Where the gateway serves the Anthropic Messages API when it does: OpenCode adds /messages to the base URL. */
const messagesUrl = (settings: Settings): string => `${settings.llmBaseUrl}/messages`;

const isServed = (state: RouteState): boolean => state === 'served';
const isUnclear = (state: RouteState): boolean => state === 'unclear';
const isUnavailable = (state: RouteState): boolean => state === 'unavailable';
const isErrorEnvelope = (type: unknown): boolean => type === ERROR_ENVELOPE;
const isServerError = (status: number): boolean => status >= SERVER_ERROR;
const isFilled = (value: unknown): boolean => isRecord(value) && Object.keys(value).length > 0;

// NOTE: an error as the Anthropic Messages API words it; any other 400 can be a gateway's answer to a route it does not have
function isAnthropicError(text: string): boolean {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }

  if (!isRecord(body) || !isRecord(body.error)) return false;
  const shaped: boolean = isErrorEnvelope(body.type) && typeof body.error.type === 'string';

  return shaped;
}

function routeState(status: number, text: string): RouteState {
  if (REFUSED_STATUSES.includes(status) && isAnthropicError(text)) return 'served';
  if (MISSING_STATUSES.includes(status)) return 'missing';
  if (BUSY_STATUSES.includes(status) || isServerError(status)) return 'unavailable';

  return 'unclear';
}

/**
 * Asks the gateway once whether it serves the Anthropic Messages API, with a request without a
 * body: it reaches no model and costs nothing.
 */
async function askMessagesRoute(settings: Settings): Promise<RouteCheck> {
  try {
    const res: Response = await fetch(messagesUrl(settings), {
      method: 'POST',
      headers: { 'x-api-key': settings.llmApiKey, 'anthropic-version': ANTHROPIC_VERSION, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(ROUTE_CHECK_TIMEOUT_MS),
    });
    const text: string = await res.text();
    const answered: RouteCheck = { state: routeState(res.status, text), answer: `it answered ${res.status}` };

    return answered;
  } catch (err) {
    const unreachable: RouteCheck = { state: 'unavailable', answer: `it is not reachable: ${(err as Error).message}` };

    return unreachable;
  }
}

/**
 * The check of the route: asks again, after a wait that grows, while the gateway gives no answer
 * that says whether it serves the route. `retryMs` is the first wait.
 */
export async function checkMessagesRoute(settings: Settings, retryMs: number = ROUTE_CHECK_RETRY_MS): Promise<RouteCheck> {
  let check: RouteCheck = await askMessagesRoute(settings);
  for (let attempt = 1; attempt < ROUTE_CHECK_ATTEMPTS && isUnavailable(check.state); attempt += 1) {
    await sleep(retryMs * attempt);
    check = await askMessagesRoute(settings);
  }

  if (!isUnavailable(check.state)) return check;
  const exhausted: RouteCheck = { ...check, answer: `${check.answer}, in ${ROUTE_CHECK_ATTEMPTS} tries` };

  return exhausted;
}

function variantsIn(options: Record<string, unknown>): unknown[] {
  const variants: unknown[] = Array.isArray(options.variants) ? options.variants : [];

  return variants;
}

// NOTE: `body` holds request fields as one API spells them, so options written before a run could change API stay with the one they were written for
function hasRequestFields(options: Record<string, unknown>): boolean {
  const inVariant: boolean = variantsIn(options).some((variant) => isRecord(variant) && isFilled(variant.body));
  const found: boolean = isFilled(options.body) || inVariant;

  return found;
}

/** auto takes the Anthropic Messages API only from a gateway that showed it serves it. */
function autoApi(url: string, check: RouteCheck): LlmApi {
  if (isServed(check.state)) {
    log(`LLM API: Anthropic Messages (${url})`);

    return 'anthropic';
  }

  log(`LLM API: OpenAI-compatible, as ${ROUTE_FINDINGS[check.state]} at ${url}: ${check.answer}`);

  return 'openai';
}

/** LLM_API=anthropic is the deployment's word, so only a gateway that cannot serve the route, or does not answer, stops the run. */
function namedApi(url: string, check: RouteCheck): LlmApi {
  if (isServed(check.state)) log(`LLM API: Anthropic Messages (${url})`);
  else if (isUnclear(check.state)) log(`LLM API: Anthropic Messages (${url}), as LLM_API says, though ${ROUTE_FINDINGS[check.state]}: ${check.answer}`);
  else return fail(`LLM_API is anthropic, but ${ROUTE_FINDINGS[check.state]} at ${url}: ${check.answer}`);

  return 'anthropic';
}

/** The API one model of the run uses, where `api` is the one chooseApi gave: auto sends only Claude models to the Anthropic Messages API. */
export function apiOf(settings: Settings, model: string, api: LlmApi): LlmApi {
  const own: LlmApi = isAuto(settings.llmApi) && !isClaude(model) ? 'openai' : api;

  return own;
}

function logOtherApi(settings: Settings, models: string[], api: LlmApi): void {
  const others: string[] = models.filter((model) => apiOf(settings, model, api) !== api);
  if (others.length) log(`LLM API: OpenAI-compatible for ${others.join(', ')}`);
}

/**
 * The API of the gateway for the run's `models`; apiOf says which of them use it. The Anthropic Messages API gives the model its own
 * reasoning back on the next turn, which the OpenAI-compatible one does not: without it a Claude
 * model reasons again from the start between tool calls. OpenCode retries a route the gateway
 * does not have silently until the timeout, so the route is checked first. `retryMs` is the
 * first wait of that check.
 */
export async function chooseApi(settings: Settings, retryMs: number = ROUTE_CHECK_RETRY_MS, models: string[] = [settings.llmModel]): Promise<LlmApi> {
  const { llmApi, llmModelOptions }: Settings = settings;
  if (isOpenAi(llmApi)) return 'openai';
  if (isAuto(llmApi) && !models.some(isClaude)) return 'openai';
  if (isAuto(llmApi) && hasRequestFields(llmModelOptions)) {
    log('LLM API: OpenAI-compatible, as LLM_MODEL_OPTIONS holds request fields (body), which are written for one API: set LLM_API to anthropic when they are for the Anthropic Messages API');

    return 'openai';
  }

  const url: string = messagesUrl(settings);
  const check: RouteCheck = await checkMessagesRoute(settings, retryMs);
  const api: LlmApi = isAuto(llmApi) ? autoApi(url, check) : namedApi(url, check);
  logOtherApi(settings, models, api);

  return api;
}

// NOTE: OpenCode's Anthropic package names the reasoning level `effort` and ignores `reasoningEffort`, so one setting works for both APIs
function withEffort(options: Record<string, unknown>): Record<string, unknown> {
  const given: unknown = options.settings;
  if (!isRecord(given) || given.reasoningEffort === undefined) return options;
  const { reasoningEffort, ...others }: Record<string, unknown> = given;
  const renamed: Record<string, unknown> = { ...options, settings: { effort: reasoningEffort, ...others } };

  return renamed;
}

/**
 * Returns the options of one model's entry, the worker's by default. Values from LLM_MODEL_OPTIONS take precedence.
 * On the OpenAI-compatible API, prompt caching is turned on for Claude models: Claude caches only
 * what a request marks with cache_control, and OpenCode cannot detect Claude behind such a
 * gateway. On the Anthropic Messages API OpenCode marks the requests itself.
 */
export function modelOptions(settings: Settings, api: LlmApi = 'openai', model: string = settings.llmModel): Record<string, unknown> {
  const options = settings.llmModelOptions;
  if (isAnthropic(api)) return withEffort(options);
  if (!isClaude(model)) return options;
  const compatibility = (options.compatibility ?? {}) as Record<string, unknown>;
  return { ...options, compatibility: { cacheFormat: 'anthropic', ...compatibility } };
}

/** Takes the effort out of a model's options, and returns both. */
function splitEffort(options: Record<string, unknown>, api: LlmApi): SplitOptions {
  const name: string = EFFORT_SETTINGS[api];
  const { settings: given, ...others }: Record<string, unknown> = options;
  if (!isRecord(given)) return { options };
  const { [name]: effort, ...kept }: Record<string, unknown> = given;
  if (!isText(effort)) return { options };
  const split: SplitOptions = { options: { ...others, ...(isFilled(kept) && { settings: kept }) }, effort };

  return split;
}

/** The effort LLM_MODEL_OPTIONS gives the worker, if any. `api` is the one chooseApi gave. */
function deploymentEffort(settings: Settings, api: LlmApi): string | undefined {
  const own: LlmApi = apiOf(settings, settings.llmModel, api);
  const options: Record<string, unknown> = modelOptions(settings, own);
  const { effort }: SplitOptions = splitEffort(options, own);

  return effort;
}

/** Decides the model and the effort of every agent of the run, and the API of the gateway. */
export async function decideModels(settings: Settings, planToken: string): Promise<DecidedModels> {
  const named: NamedModels = readNamedModels(settings);
  if (planToken) {
    // NOTE: a run on an AI plan does not use the gateway, so there is no route to check, and LLM_MODEL_OPTIONS are not for it
    const models: RunModels = resolveModels(named);

    return { models, api: 'openai' };
  }

  const names: string[] = modelNames(named);
  const api: LlmApi = await chooseApi(settings, ROUTE_CHECK_RETRY_MS, names);
  const effort: string | undefined = deploymentEffort(settings, api);
  const models: RunModels = resolveModels(named, effort);

  return { models, api };
}

// NOTE: each package ignores the other one's name for the effort, without an error, so a variant gets the name its model's API reads
function withOwnEffort(variant: unknown, api: LlmApi): unknown {
  if (!isRecord(variant) || !isRecord(variant.settings)) return variant;
  const name: string = EFFORT_SETTINGS[api];
  const { effort, reasoningEffort, ...others }: Record<string, unknown> = variant.settings;
  const level: unknown = variant.settings[name] ?? effort ?? reasoningEffort;
  if (!isText(level)) return variant;
  const renamed: Record<string, unknown> = { ...variant, settings: { ...others, [name]: level } };

  return renamed;
}

/**
 * Adds a variant for each effort the run uses with this model. OpenCode has none of its own for
 * these models, and starts a subagent whose variant it does not know on the worker's model and
 * effort, without an error. A variant of LLM_MODEL_OPTIONS wins over the one with the same id.
 */
function withVariants(options: Record<string, unknown>, efforts: string[], api: LlmApi): Record<string, unknown> {
  // NOTE: a model used without an effort keeps its options exactly as the deployment wrote them
  if (!efforts.length) return options;
  const given: unknown[] = variantsIn(options).map((variant) => withOwnEffort(variant, api));
  const ids: unknown[] = given.map((variant) => (isRecord(variant) ? variant.id : undefined));
  const missing: string[] = efforts.filter((effort) => !ids.includes(effort));
  const added: object[] = missing.map((effort) => ({ id: effort, settings: { [EFFORT_SETTINGS[api]]: effort } }));
  const extended: Record<string, unknown> = { ...options, variants: [...given, ...added] };

  return extended;
}

function isWorkerApi(settings: Settings, { worker }: RunModels, api: LlmApi, own: LlmApi): boolean {
  const same: boolean = own === apiOf(settings, worker.model, api);

  return same;
}

/** One model's entry in the provider of the gateway. */
function modelEntry(settings: Settings, models: RunModels, api: LlmApi, model: string): Record<string, unknown> {
  const own: LlmApi = apiOf(settings, model, api);
  const all: Record<string, unknown> = modelOptions(settings, own, model);
  // NOTE: an effort in the entry goes out with every request of the model, also of a subagent that is to have none
  const { options }: SplitOptions = hasSubagents(models) ? splitEffort(all, own) : { options: all };
  const efforts: string[] = effortsOf(models, model);
  const extended: Record<string, unknown> = withVariants(options, efforts, own);
  // NOTE: the provider has the package of the worker's API
  const inherited: boolean = isWorkerApi(settings, models, api, own);
  const entry: Record<string, unknown> = { ...(!inherited && { package: PACKAGES[own] }), ...extended };

  return entry;
}

/** The gateway as OpenCode's provider, with every model of the run. */
function gatewayProvider(settings: Settings, models: RunModels, api: LlmApi): Record<string, unknown> {
  const entries: [string, unknown][] = modelNames(models).map((model) => [model, modelEntry(settings, models, api, model)]);
  const own: LlmApi = apiOf(settings, models.worker.model, api);
  const provider: Record<string, unknown> = {
    name: 'LLM gateway',
    package: PACKAGES[own],
    settings: { baseURL: '{env:LLM_BASE_URL}', apiKey: '{env:LLM_API_KEY}' },
    models: Object.fromEntries(entries),
  };

  return provider;
}

/** Claude Code as OpenCode's provider, with every model of the run. LLM_MODEL_OPTIONS are for the gateway only. */
function planProvider(models: RunModels): Record<string, unknown> {
  const entries: [string, unknown][] = modelNames(models).map((model) => {
    const efforts: string[] = effortsOf(models, model);
    const entry: Record<string, unknown> = withVariants({}, efforts, 'anthropic');

    return [model, entry];
  });

  const provider: Record<string, unknown> = { models: Object.fromEntries(entries) };

  return provider;
}

// NOTE: every entry names its model: OpenCode starts an agent without one on the worker's model and effort
function agentEntries(provider: string, models: RunModels): Record<string, unknown> {
  const entries: [string, unknown][] = models.subagents.map((subagent) => [
    subagent.name,
    { description: `The agent ${subagent.name} of this run's instructions`, mode: 'subagent', model: modelReference(provider, subagent) },
  ]);

  const agents: Record<string, unknown> = Object.fromEntries(entries);

  return agents;
}

/**
 * Returns a warning when a Claude run had more uncached input than cache reads, or ''. Checking for
 * zero reads is not enough: the tools and system prompt can be cached while the conversation is not.
 * input_tokens excludes cached tokens.
 */
export function cacheWarning(usage: Usage): string {
  if (!isClaude(usage.model) || usage.steps <= 2) return '';
  if (usage.cache_read_tokens > 0 && usage.input_tokens <= usage.cache_read_tokens) return '';
  return `WARNING: prompt caching is not working well: in ${usage.steps} steps, ${usage.input_tokens} input tokens were paid at full price and ${usage.cache_read_tokens} were read from the cache. Check that the LLM gateway passes every cache_control on to the model and reports cached tokens`;
}

function parseMcpServers(file: string, text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const reason: string = err instanceof Error ? err.message : String(err);

    return fail(`${file} must be a JSON object of MCP servers by name: ${reason}`);
  }

  if (!isRecord(parsed)) return fail(`${file} must be a JSON object of MCP servers by name: not an object`);

  return parsed;
}

/** The names of the environment variables the text of mcp.json asks for, once each. */
function variablesIn(text: string): string[] {
  const names: Set<string> = new Set([...text.matchAll(ENV_PLACEHOLDER)].map((match) => match[1] ?? ''));

  return [...names];
}

/** The values the MCP servers of this agent type take from the environment: their tokens. */
export function mcpSecrets(settings: Settings, env: NodeJS.ProcessEnv): string[] {
  const file: string = join(settings.configDir, MCP_FILE);
  if (!existsSync(file)) return [];
  const values: string[] = variablesIn(readFileSync(file, 'utf8')).map((name) => env[name] ?? '');

  return values;
}

/** OpenCode turns an {env:NAME} that is not set into an empty string, so the log names those. */
function warnUnsetVariables(text: string, env: NodeJS.ProcessEnv): void {
  for (const name of variablesIn(text)) {
    if (!env[name]) log(`warning: the MCP servers use the environment variable ${name}, which is not set`);
  }
}

function mcpVariable(index: number): string {
  const variable: string = `${MCP_TOKEN_VARIABLE}${index}`;

  return variable;
}

// NOTE: the config names the variable of the token and never holds its value
function forgeEntry({ url, header, prefix }: ForgeMcpServer, index: number): Record<string, unknown> {
  const variable: string = mcpVariable(index);
  const headers: Record<string, string> = { [header]: `${prefix}{env:${variable}}` };
  const entry: Record<string, unknown> = { type: 'remote', url, oauth: false, headers };

  return entry;
}

// NOTE: OpenCode pastes {env:NAME} into the JSON text of its config, so the value is written as JSON writes it
function mcpVariables(servers: readonly ForgeMcpServer[]): NodeJS.ProcessEnv {
  const entries: [string, string][] = servers.map(({ token }, index) => [mcpVariable(index), JSON.stringify(token).slice(1, -1)]);
  const variables: NodeJS.ProcessEnv = Object.fromEntries(entries);

  return variables;
}

// NOTE: forge's server wins on a name clash
function mergeMcpServers(helm: Record<string, unknown>, forge: readonly ForgeMcpServer[]): Record<string, unknown> | undefined {
  const entries: [string, unknown][] = forge.map((server, index) => [server.name, forgeEntry(server, index)]);
  const added: Record<string, unknown> = Object.fromEntries(entries);
  const merged: Record<string, unknown> = { ...helm, ...added };
  const names: string[] = Object.keys(merged);
  if (!names.length) return undefined;
  const fromForge: string[] = Object.keys(added);
  const replaced: string[] = fromForge.filter((name) => Object.hasOwn(helm, name));
  const note: string = fromForge.length ? ` (from forge: ${fromForge.join(', ')})` : '';

  for (const name of replaced) log(`note: forge's MCP server ${name} replaces the one of the Helm values`);
  const listed: string = names.join(', ');
  log(`MCP servers: ${listed}${note}`);

  return merged;
}

/**
 * The run's MCP servers by name: those of this agent type, from the ConfigMap agent-<type>, and
 * those of forge. Undefined when there are none. What a Helm entry may hold is OpenCode's business
 * and is not checked here.
 */
function readMcpServers(settings: Settings, env: NodeJS.ProcessEnv, forge: readonly ForgeMcpServer[]): Record<string, unknown> | undefined {
  const file: string = join(settings.configDir, MCP_FILE);
  const text: string = existsSync(file) ? readFileSync(file, 'utf8') : '{}';
  const helm: Record<string, unknown> = parseMcpServers(file, text);
  const servers: Record<string, unknown> | undefined = mergeMcpServers(helm, forge);
  warnUnsetVariables(text, env);

  return servers;
}

interface OpenCodeConfig {
  model: string;
  mcp?: { servers: Record<string, unknown>; timeout: object };
  providers: Record<string, unknown>;
  agents?: Record<string, unknown>;
  permissions: PermissionRule[];
  [setting: string]: unknown;
}

// NOTE: Code Mode calls the servers from `execute`, which a run on a plan does not have
function withoutCodeMode(servers: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = Object.entries(servers).map(([name, server]) => [name, isRecord(server) ? { ...server, codemode: false } : server]);
  const direct: Record<string, unknown> = Object.fromEntries(entries);

  return direct;
}

/** What a run on an AI plan changes in OpenCode's config. */
function onPlan(settings: Settings, config: OpenCodeConfig, models: RunModels): OpenCodeConfig {
  const { mcp, permissions }: OpenCodeConfig = config;
  const denied: PermissionRule[] = PLAN_DENIED.map((action) => ({ action, resource: '*', effect: 'deny' }));
  const planned: OpenCodeConfig = {
    ...config,
    model: `${PLAN_PROVIDER}/${settings.llmModel}`,
    shell: SHELL_FILE,
    ...(mcp && { mcp: { ...mcp, servers: withoutCodeMode(mcp.servers) } }),
    providers: { [PLAN_PROVIDER]: planProvider(models) },
    permissions: [...permissions, ...denied],
  };

  return planned;
}

/**
 * Writes OpenCode's config: updates off (user level), provider with the run's models, subagents,
 * MCP servers and permissions (system level). `env` is the environment OpenCode will run with, `api` the API of the gateway
 * (chooseApi), `forgeServers` the MCP servers forge gave. Returns the names of the MCP servers.
 */
export function writeOpenCodeConfig(settings: Settings, typeRules: PermissionRule[], env: NodeJS.ProcessEnv, planToken: string, models: RunModels, api: LlmApi, forgeServers: readonly ForgeMcpServer[] = []): string[] {
  mkdirSync(userConfigDir(settings), { recursive: true });
  mkdirSync(settings.opencodeSystemDir, { recursive: true });
  writeFileSync(join(userConfigDir(settings), 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', update: 'disable' }, null, 2));
  const mcpServers: Record<string, unknown> | undefined = readMcpServers(settings, env, forgeServers);
  const provider: string = planToken ? PLAN_PROVIDER : PROVIDER;
  const config: OpenCodeConfig = {
    $schema: 'https://opencode.ai/config.json',
    model: `${PROVIDER}/${settings.llmModel}`,
    snapshots: false,
    // NOTE: shell/bash keeps forge's tokens from the model's commands
    ...(forgeServers.length && { shell: SHELL_FILE }),
    // NOTE: a server's own timeout wins over this one
    ...(mcpServers && { mcp: { timeout: { execution: MCP_EXECUTION_TIMEOUT_MS }, servers: mcpServers } }),
    providers: { [PROVIDER]: gatewayProvider(settings, models, api) },
    ...(hasSubagents(models) && { agents: agentEntries(provider, models) }),
    permissions: [...baseRules(settings), ...typeRules],
  };
  const written: OpenCodeConfig = planToken ? onPlan(settings, config, models) : config;

  writeFileSync(join(settings.opencodeSystemDir, 'opencode.json'), JSON.stringify(written, null, 2));

  const names: string[] = Object.keys(mcpServers ?? {});

  return names;
}

function isSeveral(names: string[]): boolean {
  const several: boolean = names.length > 1;

  return several;
}

function describeMissing(missing: string[]): string {
  const names: string = missing.map((model) => `'${model}'`).join(', ');
  const text: string = isSeveral(missing) ? `models ${names} are` : `model ${names} is`;

  return text;
}

/**
 * OpenCode retries a bad gateway address silently until the timeout, so check first that the
 * gateway answers and offers every model of the run. A wrong address fails in seconds.
 */
export async function preflight(settings: Settings, models: string[]): Promise<void> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(`${settings.llmBaseUrl}/models`, {
      headers: { Authorization: `Bearer ${settings.llmApiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    status = res.status;
    text = await res.text();
  } catch (err) {
    return fail(`the LLM gateway is not reachable at ${settings.llmBaseUrl}: ${(err as Error).message}`);
  }
  if (status < 200 || status > 299) fail(`the LLM gateway at ${settings.llmBaseUrl} answered ${status}: ${text.slice(0, 300)}`);
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(`the LLM gateway at ${settings.llmBaseUrl} did not return JSON for /models`);
  }
  const ids: string[] = Array.isArray(body?.data) ? body.data.map((m: any) => String(m?.id)) : [];
  const missing: string[] = models.filter((model) => !ids.includes(model));
  if (missing.length) {
    fail(`${describeMissing(missing)} not offered by the LLM gateway at ${settings.llmBaseUrl} (offered: ${ids.join(', ') || 'none'})`);
  }
}

function isFailed(state?: ToolState): boolean {
  return state?.status === 'error';
}

// NOTE: a Code Mode script that threw is "completed", with the error as its output
function isFailedScript(state?: ToolState): boolean {
  return state?.metadata?.metadata?.error === true;
}

function isFailedCall(call: ScriptCall): boolean {
  return call?.status === 'error';
}

function isFollowed(reason: unknown): boolean {
  return reason === MORE_STEPS;
}

function isSubagent(tool: string): boolean {
  return tool === 'subagent';
}

/** A Code Mode script: OpenCode's tool "execute", which makes its MCP calls inside. */
function isScript(tool: string): boolean {
  return tool === 'execute';
}

/** Why a tool call failed, or an empty string when it did not. */
function toolError(state?: ToolState): string {
  if (isFailed(state)) return String(state?.error ?? NO_REASON);
  if (isFailedScript(state)) return String(state?.output ?? NO_REASON);
  return '';
}

/** OpenCode puts a server's name in front of its tools, with every character that is not a letter, a digit, _ or - replaced by _. */
function toolPrefix(server: string): string {
  const prefix: string = server.replace(/[^A-Za-z0-9_-]/g, '_');

  return prefix;
}

function describeCount(name: string, count: McpCount): string {
  const failed: string = count.failed ? ` (${count.failed} failed)` : '';
  const text: string = `${name} ${count.calls}${failed}`;

  return text;
}

function isShell(tool: string): boolean {
  return tool === 'shell';
}

function isNo(exit: number): boolean {
  return exit === ANSWER_NO;
}

function isAnswer(program: string, exit: number): boolean {
  return isNo(exit) && ANSWERING_COMMANDS.includes(program);
}

/** The exit code of a shell command that failed, or 0. OpenCode calls such a command "completed". */
function failedExit(tool: string, state?: ToolState): number {
  const exit: number = state?.metadata?.metadata?.exit ?? 0;
  if (!isShell(tool) || !exit) return 0;
  const command: string = isRecord(state?.input) ? String(state.input.command ?? '') : '';
  const program: string = command.trim().split(/\s/)[0] ?? '';
  const code: number = isAnswer(program, exit) ? 0 : exit;

  return code;
}

// NOTE: the first line only: the lines after it can be the content of a file (a heredoc)
function firstLine(command: string): string {
  const line: string = (command.trim().split('\n')[0] ?? '').slice(0, COMMAND_MAX);

  return line;
}

// NOTE: from named fields only, as the rest of a call's input can be the content of a file
function targetOf(tool: string, input: unknown, workspace: string): string {
  const field: string = Object.hasOwn(TARGET_FIELDS, tool) ? (TARGET_FIELDS[tool] ?? '') : '';
  const value: unknown = isRecord(input) ? input[field] : undefined;
  if (!isText(value)) return '';
  if (isShell(tool)) return firstLine(value);
  const folder: string = `${workspace}/`;
  const target: string = value.startsWith(folder) ? value.slice(folder.length) : value;

  return target;
}

function isMcpWarning(line: string): boolean {
  const warning: boolean = /level=(WARN|ERROR)/.test(line) && /mcp/i.test(line);

  return warning;
}

/** One line of OpenCode's log, cut down to its message and the fields that say what went wrong. */
function describeLogLine(line: string): string {
  const fields: Map<string, string> = new Map();
  for (const [, key = '', value = ''] of line.matchAll(LOG_FIELD)) {
    if (!fields.has(key)) fields.set(key, value);
  }

  const message: string = (fields.get('message') ?? '').replace(/^"|"$/g, '');
  const details: string[] = MCP_LOG_FIELDS.filter((key) => fields.has(key)).map((key) => `${key}=${fields.get(key)}`);
  const text: string = `${message}: ${details.join(' ')}`.slice(0, LOG_TEXT_MAX);

  return text;
}

/**
 * What OpenCode's own log says went wrong with an MCP server since `since` (an ISO time): one
 * that did not connect, a token it refused, an entry OpenCode skipped, a call that failed.
 * Without these a run with a broken server looks like a run that never called it.
 */
export function mcpWarnings(settings: Settings, since: string, secrets: readonly string[]): string[] {
  const file: string = join(settings.home, ...OPENCODE_LOG);
  if (!existsSync(file)) return [`OpenCode's log is not at ${file}, so what went wrong with an MCP server is not shown`];
  // NOTE: a run on a developer's machine keeps its home folder, and with it the log of earlier runs
  const fromThisRun = (line: string): boolean => (/^timestamp=(\S+)/.exec(line)?.[1] ?? '') >= since;
  // NOTE: hidden in the whole log, as a line is cut short and could keep half of a secret
  const text: string = hideSecrets(secrets, readFileSync(file, 'utf8'));
  const lines: string[] = text.split('\n').filter(isMcpWarning).filter(fromThisRun).map(describeLogLine);
  const warnings: string[] = [...new Set(lines)].slice(0, MCP_WARNINGS_MAX);

  return warnings;
}

/** Says in the pod log how often each MCP server was called, and what went wrong with one. */
export function logMcp(settings: Settings, summary: string, since: string, secrets: readonly string[]): void {
  log(`MCP calls: ${summary}`);
  const warnings: string[] = mcpWarnings(settings, since, secrets);
  for (const warning of warnings) log(`MCP warning: ${warning}`);
}

/** Reads OpenCode's NDJSON events: prints a readable trace, and keeps totals for the result. */
export class EventSummary {
  summary = '';
  lastError = '';
  private readonly usage: Usage;
  private readonly mcpCalls: Map<string, McpCount>;
  private readonly report: ReportEvent;
  private readonly workspace: string;
  private subagents = 0;
  private stepHasText = false;
  private lastStepHadText = false;

  /** `report` gets what people may see of the run; paths in it are relative to `workspace`. */
  constructor(model: string, mcpServers: string[] = [], report: ReportEvent = () => undefined, workspace: string = '') {
    this.report = report;
    this.workspace = workspace;
    this.mcpCalls = new Map(mcpServers.map((name) => [name, { calls: 0, failed: 0 }]));
    this.usage = { model, steps: 0, input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost: 0, errors: 0 };
  }

  /** Takes one line of the event stream. Returns the line to print in the log, if any. */
  add(line: string): string | null {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return null;
    }
    const part = event?.part ?? {};
    switch (event?.type) {
      case 'text': {
        const text = String(part.text ?? '');
        if (text) this.summary = text;
        if (text.trim()) this.stepHasText = true;
        this.report('step', text);
        return `[model] ${text.replace(/\n/g, '\n        ')}`;
      }
      case 'tool_use':
        return this.toolUse(part);
      case 'step_finish': {
        const tokens = part.tokens ?? {};
        this.usage.steps += 1;
        this.usage.input_tokens += Number(tokens.input ?? 0);
        this.usage.output_tokens += Number(tokens.output ?? 0);
        this.usage.reasoning_tokens += Number(tokens.reasoning ?? 0);
        this.usage.cache_read_tokens += Number(tokens.cache?.read ?? 0);
        this.usage.cache_write_tokens += Number(tokens.cache?.write ?? 0);
        this.usage.cost += Number(part.cost ?? 0);
        this.endStep(part.reason);
        return null;
      }
      case 'error': {
        this.usage.errors += 1;
        const error = event.error;
        this.lastError = String(error?.message ?? (typeof error === 'string' ? error : JSON.stringify(error ?? event)));
        this.report('error', this.lastError);
        return `[error] ${JSON.stringify(event).slice(0, 500)}`;
      }
      default:
        return null;
    }
  }

  private endStep(reason: unknown): void {
    if (this.stepHasText && !isFollowed(reason)) this.lastStepHadText = true;
    this.stepHasText = false;
  }

  /**
   * Whether the agent said something at its end, and not only between two steps. An agent that
   * waits for its subagents ends a step like the last one, and may do so more than once.
   */
  get hasFinalMessage(): boolean {
    return this.lastStepHadText || this.stepHasText;
  }

  /** Counts a tool call and returns its line for the log. A failed call says why. */
  private toolUse(part: ToolPart): string {
    const tool: string = String(part.tool ?? '?');
    const error: string = toolError(part.state);
    const failed: boolean = Boolean(error);
    this.countCall(tool, part.state, failed);
    this.reportCall(tool, part.state, failed);
    const trace: string = `[tool]  ${tool} ${JSON.stringify(part.state?.input ?? {}).slice(0, 200)}`;
    if (!failed) return trace;
    const reason: string = error.replace(/\s+/g, ' ').slice(0, LOG_TEXT_MAX);
    const failure: string = `${trace} FAILED: ${reason}`;

    return failure;
  }

  // NOTE: a failed call without its reason, which can quote a file or a command's output; the pod log has it
  private reportCall(tool: string, state: ToolState | undefined, failed: boolean): void {
    const target: string = targetOf(tool, state?.input, this.workspace);
    const call: string = target ? `${tool} ${target}` : tool;
    const exit: number = failedExit(tool, state);
    if (failed) this.report('error', `${call} (failed)`);
    else if (exit) this.report('error', `${call} (exit code ${exit})`);
    else this.report('tool', call);
  }

  /** Counts a call of an MCP tool: a tool of its own, or one or more inside a Code Mode script. */
  private countCall(tool: string, state: ToolState | undefined, failed: boolean): void {
    if (isSubagent(tool)) this.subagents += 1;
    const inScript: ScriptCall[] | undefined = state?.metadata?.metadata?.toolCalls;
    if (isScript(tool) && Array.isArray(inScript)) {
      for (const call of inScript) this.countMcp(String(call?.tool ?? ''), SCRIPT_SEPARATOR, isFailedCall(call));
    } else {
      this.countMcp(tool, TOOL_SEPARATOR, failed);
    }
  }

  private countMcp(tool: string, separator: string, failed: boolean): void {
    // NOTE: the longest name wins, so docs_api_search belongs to docs_api and not to docs
    const server: string | undefined = [...this.mcpCalls.keys()]
      .filter((name) => tool.startsWith(`${toolPrefix(name)}${separator}`))
      .sort((a, b) => b.length - a.length)[0];

    const count: McpCount | undefined = this.mcpCalls.get(server ?? '');
    if (!count) return;
    count.calls += 1;
    if (failed) count.failed += 1;
  }

  /**
   * How often each MCP server was called, for the log. Empty when the run has no MCP servers.
   * OpenCode's events leave out what subagents do, so the line says when there were any.
   */
  mcpSummary(): string {
    if (!this.mcpCalls.size) return '';
    const counts: string[] = [...this.mcpCalls].map(([name, count]) => describeCount(name, count));
    const note: string = this.subagents ? '; calls made by subagents are not counted' : '';
    const summary: string = `${counts.join(', ')}${note}`;

    return summary;
  }

  totals(): Usage {
    // Adding up floats leaves noise such as 0.30000000000000004.
    return { ...this.usage, cost: Math.round(this.usage.cost * 1e6) / 1e6 };
  }
}

export interface OpenCodeRun {
  exitCode: number;
  timedOut: boolean;
  summary: string;
  /** False when the agent stopped without a last word: summary is then text it wrote between two steps, or empty. */
  hasFinalMessage: boolean;
  lastError: string;
  usage: Usage;
  /** How often each MCP server was called, in words. Empty when the run has none. */
  mcpSummary: string;
}

/** The environment OpenCode and the commands it runs get; shell/bash keeps the tokens of an AI plan and of forge's MCP servers from the commands. */
export function childEnv(settings: Settings, githubToken: string, planToken: string, forgeServers: readonly ForgeMcpServer[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: settings.home,
    LLM_BASE_URL: settings.llmBaseUrl,
    LLM_API_KEY: settings.llmApiKey,
    GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    // NOTE: an opencode command the model runs starts a server of its own, which on a shared database takes over the run's session.
    // ponytail: the database then lives in the pod's memory; a file the model's shell does not get, if long runs outgrow it
    OPENCODE_DB: ':memory:',
    ...mcpVariables(forgeServers),
  };
  delete env.MCP_CODE;
  if (githubToken) {
    env.GH_TOKEN = githubToken;
    env.GH_HOST = settings.githubHost;
    if (settings.githubHost !== 'github.com') env.GH_ENTERPRISE_TOKEN = githubToken;
  }
  if (planToken) {
    for (const name of PLAN_DROPPED_VARIABLES) delete env[name];
    env.CLAUDE_CODE_OAUTH_TOKEN = planToken;
  }

  return env;
}

function isContainerMain(): boolean {
  const main: boolean = process.pid === 1;

  return main;
}

function isGone(err: unknown): boolean {
  const gone: boolean = err instanceof Error && 'code' in err && err.code === 'ESRCH';

  return gone;
}

function reasonFrom(err: unknown): string {
  const reason: string = err instanceof Error ? err.message : String(err);

  return reason;
}

/** Removes a log that can still hold a secret, and says so in one warning. Never throws. */
function removeLog(file: string, reason: string): void {
  let ending: string = 'so it is removed';
  try {
    rmSync(file, { force: true });
  } catch (err) {
    const why: string = reasonFrom(err);
    ending = `and it is still there, as removing it failed too (${why})`;
  }

  log(`warning: could not hide secrets in ${file}, ${ending}: ${reason}`);
}

/**
 * Closes the file OpenCode's stderr went to and hides the secrets in it. Never throws: it runs
 * when OpenCode has ended, and a log that cannot be rewritten must not cost the run its report.
 */
function closeLog(file: string, fd: number, secrets: readonly string[]): void {
  try {
    closeSync(fd);
    // NOTE: hidden only now: a pipe for stderr would keep the run open until every leftover process lets go of it
    const printed: string = readFileSync(file, 'utf8');
    const hidden: string = hideSecrets(secrets, printed);
    writeFileSync(file, hidden);
  } catch (err) {
    const reason: string = reasonFrom(err);
    removeLog(file, reason);
  }
}

// NOTE: OpenCode starts some commands in process groups of their own, which could still push after the save. Only as PID 1 is "every process" the container's
function killLeftovers(): void {
  if (!isContainerMain()) return;

  try {
    process.kill(-1, 'SIGKILL');
  } catch (err) {
    if (isGone(err)) return;
    const reason: string = reasonFrom(err);
    log(`WARNING: could not end what OpenCode left running, which can still push: ${reason}`);
  }
}

function signalGroup({ pid }: ChildProcess, name: NodeJS.Signals): void {
  try {
    if (pid) process.kill(-pid, name);
  } catch {
    // NOTE: already gone
  }
}

// NOTE: a leftover process can hold the pipe open, and "close", with the usage, would never come
function closeOutput({ stdout }: ChildProcess): void {
  log('WARNING: a process still holds the output of OpenCode, so it is closed; what was not read yet is lost');
  stdout?.destroy();
}

// NOTE: the timeout and SIGTERM stop OpenCode in the same way, and only once, so a stop after the timeout does not start the time until SIGKILL again
function createStopper(child: ChildProcess, timeoutSeconds: number, stopSignal: AbortSignal): Stopper {
  let timedOut: boolean = false;
  let killTimer: NodeJS.Timeout | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (killTimer) return;
    signalGroup(child, 'SIGTERM');
    killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_AFTER_MS);
  };

  const timer: NodeJS.Timeout = setTimeout(() => {
    timedOut = true;
    log(`timeout: stopping OpenCode after ${timeoutSeconds}s`);
    stop();
  }, timeoutSeconds * 1000);

  const onStop = (): void => {
    stop();
    closeTimer = setTimeout(() => closeOutput(child), CLOSE_AFTER_MS);
  };

  stopSignal.addEventListener('abort', onStop);
  const clear = (): void => {
    for (const started of [timer, killTimer, closeTimer]) clearTimeout(started);
    stopSignal.removeEventListener('abort', onStop);
  };

  const stopper: Stopper = { hasTimedOut: () => timedOut, clear };

  return stopper;
}

function openCodeArgs(settings: Settings, worker: AgentModel, planToken: string, prompt: string): string[] {
  // NOTE: the effort goes here, as OpenCode drops one in the config's own model
  const provider: string = planToken ? PLAN_PROVIDER : PROVIDER;
  const model: string = modelReference(provider, worker);
  const args: string[] = ['run', '--standalone', '--archived', '--auto', '--format', 'json', '--model', model, '--title', settings.runId, prompt];

  return args;
}

function followEvents({ stdout }: ChildProcess, events: EventSummary, file: WriteStream, secrets: readonly string[]): void {
  const lines: Interface = createInterface({ input: stdout as NodeJS.ReadableStream });
  lines.on('line', (printed) => {
    const line: string = hideSecrets(secrets, printed);
    file.write(`${line}\n`);
    const trace: string | null = events.add(line);
    if (trace) process.stdout.write(`${trace}\n`);
  });
}

async function waitForExit(child: ChildProcess, bin: string): Promise<number> {
  const exitCode: number = await new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`could not start OpenCode (${bin}): ${err.message}`)));
    child.on('close', (code, killedBy) => resolve(code ?? (killedBy ? 137 : 1)));
  });

  return exitCode;
}

/** Runs OpenCode headless on the prompt, inside the workspace, until it exits, the timeout hits or `stopSignal` aborts. */
export async function runOpenCode(settings: Settings, worker: AgentModel, prompt: string, env: NodeJS.ProcessEnv, mcpServers: string[], planToken: string, secrets: readonly string[], report: ReportEvent, stopSignal: AbortSignal = new AbortController().signal): Promise<OpenCodeRun> {
  stopSignal.throwIfAborted();
  mkdirSync(settings.outDir, { recursive: true });
  const events: EventSummary = new EventSummary(settings.llmModel, mcpServers, report, settings.workspace);
  const eventsPath: string = join(settings.outDir, 'events.jsonl');
  const eventsFile: WriteStream = createWriteStream(eventsPath);
  const stderrFile: string = join(settings.outDir, 'opencode.log');
  const stderrFd: number = openSync(stderrFile, 'w');
  const args: string[] = openCodeArgs(settings, worker, planToken, prompt);
  // Its own process group, so the timeout stops OpenCode together with everything it started.
  const child: ChildProcess = spawn(settings.opencodeBin, args, { cwd: settings.workspace, env, stdio: ['ignore', 'pipe', stderrFd], detached: true });
  const stopper: Stopper = createStopper(child, settings.timeoutSeconds, stopSignal);
  followEvents(child, events, eventsFile, secrets);

  let exitCode: number;
  try {
    exitCode = await waitForExit(child, settings.opencodeBin);
  } finally {
    stopper.clear();
    closeLog(stderrFile, stderrFd, secrets);
  }

  if (stopSignal.aborted) killLeftovers();
  await new Promise<void>((resolve) => eventsFile.end(() => resolve()));
  const { summary, hasFinalMessage, lastError }: EventSummary = events;
  const run: OpenCodeRun = { exitCode, timedOut: stopper.hasTimedOut(), summary, hasFinalMessage, lastError, usage: events.totals(), mcpSummary: events.mcpSummary() };

  return run;
}

/** The last lines of OpenCode's own log, for the pod log when it exits with an error. */
export function opencodeLogTail(settings: Settings, lines = 20): string {
  try {
    return readFileSync(join(settings.outDir, 'opencode.log'), 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}
