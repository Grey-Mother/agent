// The models of a run: which model and effort the worker and each of its subagents get.
import { EFFORTS, MODEL, OPENCODE_AGENTS, SUBAGENT_NAME } from './settings.ts';
import type { Effort, SubagentSetting } from './types.ts';
import { isRecord, isText } from './output.ts';
import { fail } from './log.ts';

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
