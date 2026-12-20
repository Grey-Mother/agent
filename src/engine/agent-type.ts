// Finds and loads an agent type: <agents dir>/<type>/agent.js (or .mjs, or .ts).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fail } from './log.ts';
import type { Settings } from './settings.ts';
import type { AgentType } from './types.ts';

const HOOK_FILES = ['agent.js', 'agent.mjs', 'agent.ts'];

/** The folder of this run's agent type. Later entries of settings.agentsDirs win. */
export function agentTypeDir(settings: Settings): string {
  for (const dir of [...settings.agentsDirs].reverse()) {
    const candidate = join(dir, settings.agentType);
    if (HOOK_FILES.some((file) => existsSync(join(candidate, file)))) return candidate;
  }
  return fail(`unknown agent type '${settings.agentType}' (looked in: ${settings.agentsDirs.join(', ')})`);
}

export async function loadSpecificAgent(settings: Settings): Promise<AgentType> {
  const dir = agentTypeDir(settings);
  const file = HOOK_FILES.map((name) => join(dir, name)).find((path) => existsSync(path)) as string;
  const module = await import(pathToFileURL(file).href);
  const type = module.default as Partial<AgentType> | undefined;
  if (!type || typeof type !== 'object') fail(`${file} must default-export an agent type object`);
  for (const hook of ['prepare', 'prompt', 'result'] as const) {
    if (typeof type[hook] !== 'function') fail(`${file}: the agent type has no ${hook}() hook`);
  }
  if (type.input !== 'task' && type.input !== 'previous') fail(`${file}: "input" must be 'task' or 'previous'`);
  return type as AgentType;
}
