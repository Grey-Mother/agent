// Everything a run reads from its environment. Every path can be overridden, which is how the
// tests run the two containers on a laptop without Kubernetes.
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './log.ts';
import type { Effort, LlmApiSetting } from './types.ts';

export interface Settings {
  agentType: string;
  runId: string;
  /** The ticket this run belongs to. Empty when the run is started by hand without one. */
  ticketId: string;
  // NOTE: what forge swaps for the token of the ticket creator's AI plan. Empty for a run on the LLM gateway
  runCode: string;
  // NOTE: what forge swaps for the run's MCP servers and their tokens. Empty when forge has none to give
  mcpCode: string;
  /** The branch a run pushes to: agent/<ticket-id>, so the ticket's next build finds it, or agent/<run-id> without a ticket. */
  branch: string;
  /** Folders that hold agent types (<dir>/<type>/agent.js). Later folders win. */
  agentsDirs: string[];

  /** Shared volume: the cloned repositories and the three folders below. */
  workspace: string;
  /** Organization docs and the repository catalog, for the agent to read. */
  contextDir: string;
  /** What the run starts from, as files: the ticket's artifacts and what the agent type adds. */
  agentInputDir: string;
  /** Files the agent must produce. */
  agentOutputDir: string;
  /** Written by prepare, read-only in the agent container: the task, the ticket, forge's system prompt, models and efforts. */
  metaDir: string;
  /** The agent container's own files: events, logs, output.json. */
  outDir: string;
  /** ConfigMap agent-<type>: a system prompt for runs without forge's, and extra skills. Optional. */
  configDir: string;
  /** ConfigMap org-context: organization docs. Optional. */
  contextSrcDir: string;
  /** Per-run ConfigMap: task and, without forge, input.json (the previous run's output). Optional. */
  runInputDir: string;
  /** Secret github-app: app-id, private-key.pem, org. Mounted in prepare only. */
  githubAppDir: string;
  /**
   * The GitHub organization this run was started for: its login in lower case. Set only where
   * the chart has several organizations, from the Job template's __GITHUB_ORG__, which also
   * picks the Secret mounted at githubAppDir. Empty with one organization.
   */
  githubOrg: string;
  /** The short-lived token the agent container uses. On a memory-backed volume. */
  githubTokenFile: string;
  githubHost: string;
  githubApiUrl: string;
  /** Clone URL = <gitBaseUrl>/<owner>/<name>.git */
  gitBaseUrl: string;
  terminationLog: string;
  home: string;

  forgeApiUrl: string;

  llmBaseUrl: string;
  llmApiKey: string;
  /** LLM_MODEL, or the default. The model forge's instructions name for the run wins over both. */
  llmModel: string;
  /** Extra OpenCode options for the model entry. They take precedence over the engine's own. */
  llmModelOptions: Record<string, unknown>;
  /**
   * The API of the gateway the run uses. auto: the Anthropic Messages API for a Claude model
   * when the gateway serves it, and the OpenAI-compatible one for everything else.
   */
  llmApi: LlmApiSetting;
  /** Seconds OpenCode may run before it is stopped. */
  timeoutSeconds: number;
  // NOTE: has to fit between timeoutSeconds and the pod's limit
  /** Seconds the engine may take to push the work of a run that stopped, for all repositories together. */
  saveTimeoutSeconds: number;
  /** Seconds the engine may take for the git and GitHub calls that publish a run's screenshots. */
  screenshotsTimeoutSeconds: number;
  // NOTE: has its own limit, as the one above may be what ran out
  /** Seconds each of the last steps may take: asking whether a push arrived, taking the commits back, waiting until GitHub shows them, updating the pull request. */
  screenshotsFinishTimeoutSeconds: number;

  opencodeBin: string;
  /** System-level OpenCode config. It wins over any opencode.json inside a cloned repository. */
  opencodeSystemDir: string;
  gitAuthorName: string;
  gitAuthorEmail: string;
}

// NOTE: the files prepare writes to the meta folder for the agent container, which can read them but not change them
export const TASK_FILE: string = 'task';
export const TICKET_FILE: string = 'ticket.json';
export const SYSTEM_PROMPT_FILE: string = 'system-prompt.md';
export const MODEL_FILE: string = 'model';
export const EFFORT_FILE: string = 'effort';
export const SUBAGENTS_FILE: string = 'subagents.json';
// NOTE: written by the code type only: the open pull requests its run fixes. The model cannot change it
export const FIX_FILE: string = 'fix-pull-requests.json';

// NOTE: the folder of every branch a run makes; the ticket's or the run's id follows
export const BRANCH_PREFIX: string = 'agent/';
// NOTE: the next run knows unfinished work by this title
export const UNFINISHED_TITLE: string = 'chore: unfinished work of a build that stopped';
export const GIT_REASON_MAX: number = 500;

// NOTE: the error of a run that got SIGTERM, whatever the cause
export const TERMINATED: string = 'terminated';
// NOTE: the time a run has from SIGTERM: 32 s to stop OpenCode, 60 s to save and 5 s to report, all before the forced exit
export const KILL_AFTER_MS: number = 30_000;
// NOTE: leaves a killed OpenCode 2 s to close its output itself
export const CLOSE_AFTER_MS: number = 32_000;
export const SAVE_AFTER_STOP_MS: number = 60_000;
// NOTE: below the 120 s of terminationGracePeriodSeconds in the Job template, after which Kubernetes kills the pod
export const EXIT_AFTER_MS: number = 98_000;
// NOTE: a repository's hooks can fail or take minutes, and a clone's config, which the model can edit, can name commands
export const PLAIN_GIT: readonly string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false'];

// NOTE: the model of a run that is given none: no LLM_MODEL in its deployment, and none in forge's instructions
export const DEFAULT_LLM_MODEL: string = 'claude-opus-5-6';

const HOST = /^[A-Za-z0-9.-]+(:[0-9]+)?$/;
export const AGENT_TYPE = /^[a-z][a-z0-9-]*$/;
export const RUN_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
// NOTE: a model name goes into the Job's YAML, OpenCode's arguments and the log, so it is one plain word
export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;
// NOTE: a subagent's name is a key of OpenCode's config and goes into the log, so it is one plain word
export const SUBAGENT_NAME: RegExp = /^[A-Za-z][A-Za-z0-9_-]*$/;
// NOTE: a Record, so an effort added to Effort stops this compiling until it is listed here
export const EFFORTS: Record<Effort, true> = { low: true, medium: true, high: true, xhigh: true, max: true };
// NOTE: OpenCode's own primary agents, then its own subagents: an entry with one of these names would change that agent
export const OPENCODE_AGENTS: readonly string[] = ['build', 'plan', 'compaction', 'title', 'summary', 'general', 'explore'];
// NOTE: a GitHub login in lower case: it names the organization's Secrets and ConfigMaps in the Job
export const GITHUB_ORG = /^[a-z0-9]([a-z0-9-]{0,37}[a-z0-9])?$/;

const CODE: RegExp = /^[0-9a-f]{64}$/;
const LLM_APIS: readonly LlmApiSetting[] = ['auto', 'openai', 'anthropic'];

function isLlmApi(value: string): value is LlmApiSetting {
  const known: boolean = LLM_APIS.some((api) => api === value);

  return known;
}

const builtInAgents = resolve(dirname(fileURLToPath(import.meta.url)), '../../agents');
export const SHELL_FILE: string = resolve(dirname(fileURLToPath(import.meta.url)), '../../shell/bash');

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const get = (name: string, fallback = ''): string => {
    const value = env[name];
    return value === undefined || value === '' ? fallback : value;
  };
  const required = (name: string): string => get(name) || fail(`${name} is required`);

  const agentType = required('AGENT_TYPE');
  if (!AGENT_TYPE.test(agentType)) fail(`invalid AGENT_TYPE '${agentType}'`);
  const runId = required('RUN_ID');
  if (!RUN_ID.test(runId)) fail(`invalid RUN_ID '${runId}'`);
  const ticketId = get('TICKET_ID');
  if (ticketId && !TICKET_ID.test(ticketId)) fail(`invalid TICKET_ID '${ticketId}'`);
  const runCode: string = get('RUN_CODE');
  // NOTE: the value is a secret until the run starts, so the message leaves it out
  if (runCode && !CODE.test(runCode)) fail('invalid RUN_CODE: it must be 64 lower-case hex characters, or empty');
  const mcpCode: string = get('MCP_CODE');
  if (mcpCode && !CODE.test(mcpCode)) fail('invalid MCP_CODE: it must be 64 lower-case hex characters, or empty');
  const githubHost = get('GITHUB_HOST', 'github.com');
  if (!HOST.test(githubHost)) fail(`invalid GITHUB_HOST '${githubHost}'`);
  const githubOrg = get('GITHUB_ORG');
  if (githubOrg && !GITHUB_ORG.test(githubOrg)) fail(`invalid GITHUB_ORG '${githubOrg}' (a GitHub login in lower case)`);

  let llmModelOptions: Record<string, unknown> = {};
  const rawOptions = get('LLM_MODEL_OPTIONS');
  if (rawOptions) {
    try {
      const parsed: unknown = JSON.parse(rawOptions);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      llmModelOptions = parsed as Record<string, unknown>;
    } catch (err) {
      fail(`LLM_MODEL_OPTIONS must be a JSON object: ${(err as Error).message}`);
    }
  }

  const llmApi: string = get('LLM_API', 'auto');
  if (!isLlmApi(llmApi)) fail(`invalid LLM_API '${llmApi}' (${LLM_APIS.join(', ')})`);

  const timeoutSeconds = Number(get('AGENT_TIMEOUT', '2700'));
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) fail('AGENT_TIMEOUT must be a positive number of seconds');

  const saveTimeoutSeconds: number = Number(get('SAVE_TIMEOUT', '60'));
  if (!Number.isFinite(saveTimeoutSeconds) || saveTimeoutSeconds <= 0) fail('SAVE_TIMEOUT must be a positive number of seconds');

  const screenshotsTimeoutSeconds: number = Number(get('SCREENSHOTS_TIMEOUT', '60'));
  if (!Number.isFinite(screenshotsTimeoutSeconds) || screenshotsTimeoutSeconds <= 0) fail('SCREENSHOTS_TIMEOUT must be a positive number of seconds');

  const screenshotsFinishTimeoutSeconds: number = Number(get('SCREENSHOTS_FINISH_TIMEOUT', '15'));
  if (!Number.isFinite(screenshotsFinishTimeoutSeconds) || screenshotsFinishTimeoutSeconds <= 0) fail('SCREENSHOTS_FINISH_TIMEOUT must be a positive number of seconds');

  const workspace = get('WORKSPACE', '/workspace');
  const extraAgents = get('AGENT_TYPES_DIR');
  return {
    agentType,
    runId,
    ticketId,
    runCode,
    mcpCode,
    branch: get('BRANCH', `${BRANCH_PREFIX}${ticketId || runId}`),
    agentsDirs: extraAgents ? [builtInAgents, ...extraAgents.split(':').filter(Boolean)] : [builtInAgents],
    workspace,
    contextDir: join(workspace, '_context'),
    agentInputDir: join(workspace, '_input'),
    agentOutputDir: join(workspace, '_output'),
    metaDir: get('META_DIR', '/meta'),
    outDir: get('OUT_DIR', '/out'),
    configDir: get('CONFIG_DIR', '/config'),
    contextSrcDir: get('CONTEXT_SRC_DIR', '/context'),
    runInputDir: get('INPUT_DIR', '/input'),
    githubAppDir: get('GITHUB_APP_DIR', '/secrets/github-app'),
    githubOrg,
    githubTokenFile: get('GITHUB_TOKEN_FILE', '/secrets/github/token'),
    githubHost,
    githubApiUrl: get('GITHUB_API_URL', githubHost === 'github.com' ? 'https://api.github.com' : `https://${githubHost}/api/v3`),
    gitBaseUrl: get('GIT_BASE_URL', `https://${githubHost}`),
    terminationLog: get('TERMINATION_LOG', '/dev/termination-log'),
    home: get('HOME', homedir()),
    forgeApiUrl: get('FORGE_API_URL').replace(/\/+$/, ''),
    llmBaseUrl: get('LLM_BASE_URL').replace(/\/+$/, ''),
    llmApiKey: get('LLM_API_KEY'),
    llmModel: get('LLM_MODEL', DEFAULT_LLM_MODEL),
    llmModelOptions,
    llmApi,
    timeoutSeconds,
    saveTimeoutSeconds,
    screenshotsTimeoutSeconds,
    screenshotsFinishTimeoutSeconds,
    opencodeBin: get('OPENCODE_BIN', 'opencode'),
    opencodeSystemDir: get('OC_SYSTEM_DIR', '/etc/opencode'),
    gitAuthorName: get('GIT_AUTHOR_NAME', 'grey-mother-agent'),
    gitAuthorEmail: get('GIT_AUTHOR_EMAIL', 'grey-mother-agent@users.noreply.github.com'),
  };
}
