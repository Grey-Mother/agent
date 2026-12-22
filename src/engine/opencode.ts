// OpenCode, the harness: its config, the check before it starts, the run itself, and what its
// event stream says about the run. Written for OpenCode v2 (see the version pinned in the Dockerfile).
import { spawn } from 'node:child_process';
import { closeSync, cpSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fail, log } from './log.ts';
import { SYSTEM_PROMPT_FILE } from './settings.ts';
import type { Settings } from './settings.ts';
import type { PermissionRule, Usage } from './types.ts';

/** The provider name OpenCode knows the gateway by. Models are referenced as gateway/<model>. */
const PROVIDER = 'gateway';
const SKILL_ID = /^[a-z0-9][a-z0-9._-]*$/;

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

// NOTE: matches the name anywhere in it, because a gateway may offer the model as anthropic/claude-... or bedrock/us.anthropic.claude-...
const isClaude = (model: string): boolean => /claude/i.test(model);

/**
 * The options of the run's model entry. Claude caches a prompt only where the request marks it, and
 * OpenCode cannot tell that a model behind an OpenAI-compatible gateway is Claude, so it is told here.
 * It then marks the tools, the system prompt and the latest message. Other models get no markers.
 * What LLM_MODEL_OPTIONS says wins.
 */
export function modelOptions(settings: Settings): Record<string, unknown> {
  const options = settings.llmModelOptions;
  if (!isClaude(settings.llmModel)) return options;
  const compatibility = (options.compatibility ?? {}) as Record<string, unknown>;
  return { ...options, compatibility: { cacheFormat: 'anthropic', ...compatibility } };
}

/**
 * What to log when a Claude run paid full price for more of its input than it read from the prompt
 * cache, or ''. Reads above 0 are not enough: the tools and the system prompt can be cached while the
 * conversation, which grows with every step, is not. input_tokens leaves out what was read or written.
 */
export function cacheWarning(usage: Usage): string {
  if (!isClaude(usage.model) || usage.steps <= 2) return '';
  if (usage.cache_read_tokens > 0 && usage.input_tokens <= usage.cache_read_tokens) return '';
  return `WARNING: prompt caching is not working well: in ${usage.steps} steps, ${usage.input_tokens} input tokens were paid at full price and ${usage.cache_read_tokens} were read from the cache. Check that the LLM gateway passes every cache_control on to the model and reports cached tokens`;
}

/** Writes OpenCode's config: updates off (user level), provider and permissions (system level). */
export function writeOpenCodeConfig(settings: Settings, typeRules: PermissionRule[]): void {
  mkdirSync(userConfigDir(settings), { recursive: true });
  mkdirSync(settings.opencodeSystemDir, { recursive: true });
  writeFileSync(join(userConfigDir(settings), 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', update: 'disable' }, null, 2));
  const config = {
    $schema: 'https://opencode.ai/config.json',
    model: `${PROVIDER}/${settings.llmModel}`,
    snapshots: false,
    providers: {
      [PROVIDER]: {
        name: 'LLM gateway',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: '{env:LLM_BASE_URL}', apiKey: '{env:LLM_API_KEY}' },
        models: { [settings.llmModel]: modelOptions(settings) },
      },
    },
    permissions: [...baseRules(settings), ...typeRules],
  };
  writeFileSync(join(settings.opencodeSystemDir, 'opencode.json'), JSON.stringify(config, null, 2));
}

/**
 * OpenCode retries a bad gateway address silently until the timeout, so check first that the
 * gateway answers and offers the model. A wrong address fails in seconds.
 */
export async function preflight(settings: Settings): Promise<void> {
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
  if (!ids.includes(settings.llmModel)) {
    fail(`model '${settings.llmModel}' is not offered by the LLM gateway at ${settings.llmBaseUrl} (offered: ${ids.join(', ') || 'none'})`);
  }
}

/** Reads OpenCode's NDJSON events: prints a readable trace, and keeps totals for the result. */
export class EventSummary {
  summary = '';
  lastError = '';
  private readonly usage: Usage;

  constructor(model: string) {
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
        return `[model] ${text.replace(/\n/g, '\n        ')}`;
      }
      case 'tool_use':
        return `[tool]  ${part.tool ?? '?'} ${JSON.stringify(part.state?.input ?? {}).slice(0, 200)}`;
      case 'step_finish': {
        const tokens = part.tokens ?? {};
        this.usage.steps += 1;
        this.usage.input_tokens += Number(tokens.input ?? 0);
        this.usage.output_tokens += Number(tokens.output ?? 0);
        this.usage.reasoning_tokens += Number(tokens.reasoning ?? 0);
        this.usage.cache_read_tokens += Number(tokens.cache?.read ?? 0);
        this.usage.cache_write_tokens += Number(tokens.cache?.write ?? 0);
        this.usage.cost += Number(part.cost ?? 0);
        return null;
      }
      case 'error': {
        this.usage.errors += 1;
        const error = event.error;
        this.lastError = String(error?.message ?? (typeof error === 'string' ? error : JSON.stringify(error ?? event)));
        return `[error] ${JSON.stringify(event).slice(0, 500)}`;
      }
      default:
        return null;
    }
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
  lastError: string;
  usage: Usage;
}

/** The environment OpenCode and the commands it runs get. */
export function childEnv(settings: Settings, githubToken: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: settings.home,
    LLM_BASE_URL: settings.llmBaseUrl,
    LLM_API_KEY: settings.llmApiKey,
    GIT_TERMINAL_PROMPT: '0',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
  };
  if (githubToken) {
    env.GH_TOKEN = githubToken;
    env.GH_HOST = settings.githubHost;
    if (settings.githubHost !== 'github.com') env.GH_ENTERPRISE_TOKEN = githubToken;
  }
  return env;
}

/** Runs OpenCode headless on the prompt, inside the workspace, until it exits or the timeout hits. */
export function runOpenCode(settings: Settings, prompt: string, env: NodeJS.ProcessEnv): Promise<OpenCodeRun> {
  mkdirSync(settings.outDir, { recursive: true });
  const events = new EventSummary(settings.llmModel);
  const eventsFile = createWriteStream(join(settings.outDir, 'events.jsonl'));
  const stderrFd = openSync(join(settings.outDir, 'opencode.log'), 'w');
  const args = ['run', '--standalone', '--archived', '--auto', '--format', 'json', '--model', `${PROVIDER}/${settings.llmModel}`, '--title', settings.runId, prompt];

  return new Promise((resolve, reject) => {
    // Its own process group, so the timeout stops OpenCode together with everything it started.
    const child = spawn(settings.opencodeBin, args, { cwd: settings.workspace, env, stdio: ['ignore', 'pipe', stderrFd], detached: true });
    let timedOut = false;
    const signal = (name: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, name);
      } catch {
        // Already gone.
      }
    };
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      log(`timeout: stopping OpenCode after ${settings.timeoutSeconds}s`);
      signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), 30_000);
    }, settings.timeoutSeconds * 1000);

    const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
    lines.on('line', (line) => {
      eventsFile.write(`${line}\n`);
      const trace = events.add(line);
      if (trace) process.stdout.write(`${trace}\n`);
    });

    const cleanup = (): void => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      closeSync(stderrFd);
    };
    child.on('error', (err) => {
      cleanup();
      reject(new Error(`could not start OpenCode (${settings.opencodeBin}): ${err.message}`));
    });
    child.on('close', (code, killedBy) => {
      cleanup();
      eventsFile.end(() => {
        resolve({ exitCode: code ?? (killedBy ? 137 : 1), timedOut, summary: events.summary, lastError: events.lastError, usage: events.totals() });
      });
    });
  });
}

/** The last lines of OpenCode's own log, for the pod log when it exits with an error. */
export function opencodeLogTail(settings: Settings, lines = 20): string {
  try {
    return readFileSync(join(settings.outDir, 'opencode.log'), 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}
