// The models of a run: which model and effort the worker and each of its subagents get.
import type { AgentModel, Effort, NamedModels, RunModels, SubagentModel, SubagentSetting } from './types.ts';
import { EFFORT_FILE, EFFORTS, MODEL, OPENCODE_AGENTS, SUBAGENT_NAME, SUBAGENTS_FILE } from './settings.ts';
import { isListOf, isRecord, isText, parseJson, readIfExists } from './output.ts';
import type { Settings } from './settings.ts';
import { fail } from './log.ts';
import { join } from 'path';

// NOTE: the model's name reaches OpenCode's arguments and the log, so anything but one plain word is refused
export function isOptionalModel(value: unknown): value is string | undefined {
  const optional: boolean = value === undefined || (isText(value) && MODEL.test(value));

  return optional;
}

function isEffort(value: unknown): value is Effort {
  const known: boolean = isText(value) && Object.hasOwn(EFFORTS, value);

  return known;
}

export function isOptionalEffort(value: unknown): value is Effort | undefined {
  const optional: boolean = value === undefined || isEffort(value);

  return optional;
}

export function isSubagentSetting(value: unknown): value is SubagentSetting {
  const setting: boolean = isRecord(value) && isText(value.name) && SUBAGENT_NAME.test(value.name) && isOptionalModel(value.model) && isOptionalEffort(value.effort);

  return setting;
}

/** Stops the run when a subagent would take the place of one of OpenCode's own agents. */
export function checkSubagentNames(subagents: SubagentSetting[]): void {
  for (const { name } of subagents) {
    if (OPENCODE_AGENTS.includes(name)) fail(`forge names a subagent '${name}', which is the name of one of OpenCode's own agents: rename it in the pipeline`);
  }
}

function readEffort(settings: Settings): Effort | undefined {
  const file: string = join(settings.metaDir, EFFORT_FILE);
  const effort: string | undefined = readIfExists(file)?.trim();
  const known: string = Object.keys(EFFORTS).join(', ');

  if (!isOptionalEffort(effort)) return fail(`${file} is not usable: it needs one of ${known}, as prepare saves it`);

  return effort;
}

function readSubagents(settings: Settings): SubagentSetting[] {
  const file: string = join(settings.metaDir, SUBAGENTS_FILE);
  const saved: string | null = readIfExists(file);
  const subagents: unknown = saved === null ? [] : parseJson(saved);

  if (!isListOf(subagents, isSubagentSetting)) return fail(`${file} is not usable: it needs a list of subagents, each with a name, as prepare saves them`);

  return subagents;
}

/** What forge names for this run, as prepare saved it. `settings.llmModel` is already the worker's model. */
export function readNamedModels(settings: Settings): NamedModels {
  const effort: Effort | undefined = readEffort(settings);
  const subagents: SubagentSetting[] = readSubagents(settings);
  const named: NamedModels = { worker: { model: settings.llmModel, ...(effort && { effort }) }, subagents };

  return named;
}

export function hasSubagents({ subagents }: NamedModels | RunModels): boolean {
  const some: boolean = subagents.length > 0;

  return some;
}

/** Each model of the run once, the worker's first. */
export function modelNames({ worker, subagents }: NamedModels | RunModels): string[] {
  const names: Set<string> = new Set([worker.model, ...subagents.map(({ model }) => model ?? worker.model)]);
  const listed: string[] = [...names];

  return listed;
}

/** The efforts the run uses with one model, each once. */
export function effortsOf({ worker, subagents }: RunModels, model: string): string[] {
  const agents: AgentModel[] = [worker, ...subagents].filter((agent) => agent.model === model);
  const efforts: Set<string> = new Set(agents.flatMap(({ effort }) => (effort ? [effort] : [])));
  const listed: string[] = [...efforts];

  return listed;
}

// NOTE: a model without an effort means no effort: the worker's was chosen for the worker's model
function resolveSubagent({ name, model, effort }: SubagentSetting, worker: AgentModel): SubagentModel {
  const inherited: string | undefined = model ? undefined : worker.effort;
  const decided: string | undefined = effort ?? inherited;
  const subagent: SubagentModel = { name, model: model ?? worker.model, ...(decided && { effort: decided }) };

  return subagent;
}

/**
 * Decides the model and the effort of every agent of the run. `deploymentEffort` is the one of
 * LLM_MODEL_OPTIONS. In a run with subagents it is the worker's when forge names none; without
 * subagents it stays in the model's options, where it reaches the worker as it is.
 */
export function resolveModels(named: NamedModels, deploymentEffort?: string): RunModels {
  if (!hasSubagents(named)) return { worker: named.worker, subagents: [] };
  const effort: string | undefined = named.worker.effort ?? deploymentEffort;
  const worker: AgentModel = { model: named.worker.model, ...(effort && { effort }) };
  const subagents: SubagentModel[] = named.subagents.map((subagent) => resolveSubagent(subagent, worker));
  const models: RunModels = { worker, subagents };

  return models;
}

// NOTE: OpenCode reads what follows the # as the name of a variant of the model
function withVariant({ model, effort }: AgentModel): string {
  const reference: string = effort ? `${model}#${effort}` : model;

  return reference;
}

export function modelReference(provider: string, agent: AgentModel): string {
  const reference: string = `${provider}/${withVariant(agent)}`;

  return reference;
}

/** The models and efforts of the run, for its line in the log. */
export function describeModels({ worker, subagents }: RunModels): string {
  const effort: string = worker.effort ? ` effort=${worker.effort}` : '';
  const listed: string = subagents.map((subagent) => `${subagent.name}=${withVariant(subagent)}`).join(' ');
  const others: string = listed ? ` subagents=[${listed}]` : '';
  const text: string = `model=${worker.model}${effort}${others}`;

  return text;
}
