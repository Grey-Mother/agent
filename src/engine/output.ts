// The output document: reading the previous one, printing this run's.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from './log.ts';
import type { ArtifactType, OutputDocument, RepoRecord, RunStatus, ScreenshotSummary } from './types.ts';

export const OUTPUT_BEGIN_MARK = '===== AGENT OUTPUT BEGIN';
export const OUTPUT_END_MARK = '===== AGENT OUTPUT END';

// NOTE: a Record, so a type added to ArtifactType stops this compiling until it is listed here
const ARTIFACT_TYPES: Record<ArtifactType, true> = { plan: true, design: true, data: true, link: true, image: true };

const RUN_STATUSES: readonly unknown[] = ['succeeded', 'incomplete', 'failed'];

// NOTE: the fields the engine reads from an earlier run's document; the agent type checks its result
export function isOutputDocument(value: unknown): value is OutputDocument {
  const document: boolean =
    isRecord(value) &&
    RUN_STATUSES.includes(value.status) &&
    typeof value.run_id === 'string' &&
    typeof value.agent_type === 'string' &&
    typeof value.task === 'string';

  return document;
}

export function isSucceeded(status: RunStatus): boolean {
  const succeeded: boolean = status === 'succeeded';

  return succeeded;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  const record: boolean = typeof value === 'object' && value !== null && !Array.isArray(value);

  return record;
}

export function isText(value: unknown): value is string {
  const text: boolean = typeof value === 'string';

  return text;
}

export function isListOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  const list: boolean = Array.isArray(value) && value.every(isItem);

  return list;
}

export function isArtifactType(value: unknown): value is ArtifactType {
  const known: boolean = typeof value === 'string' && Object.hasOwn(ARTIFACT_TYPES, value);

  return known;
}

// NOTE: on one line and without edge spaces, because agents read names in a table
export function cleanArtifactName(value: unknown): string {
  const text: string = typeof value === 'string' ? value : '';
  const name: string = text.replace(/\s+/g, ' ').trim();

  return name;
}

// NOTE: forge reads a run's artifacts from its result, and a result that is not an object carries none
export function withArtifacts(result: unknown, artifacts: readonly unknown[]): unknown {
  if (!artifacts.length || !isRecord(result)) return result;

  const withList: Record<string, unknown> = { ...result, artifacts };

  return withList;
}

export function withScreenshots(result: unknown, screenshots: ScreenshotSummary | undefined): unknown {
  if (!screenshots || !isRecord(result)) return result;

  const withSummary: Record<string, unknown> = { ...result, screenshots };

  return withSummary;
}

export function joinReasons(...reasons: string[]): string {
  const joined: string = reasons.filter(Boolean).join('; ');

  return joined;
}

export function parseOutputDocument(text: string, where: string): OutputDocument {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail(`${where} is not valid JSON`);
  }
  if (!isOutputDocument(value)) fail(`${where} is not an output document: it needs status, run_id, agent_type and task`);
  const document: OutputDocument = value;
  return document;
}

/** Prints the document between marker lines. Without forge, the launcher reads it back from the pod log. */
export function printOutputDocument(document: OutputDocument): void {
  process.stdout.write(`${OUTPUT_BEGIN_MARK} run=${document.run_id} =====\n${JSON.stringify(document, null, 2)}\n${OUTPUT_END_MARK} =====\n`);
}

/**
 * The document a run printed, cut out of its pod log. Empty string when there is none.
 * It is the last complete block: the engine prints the document after the model has stopped, and
 * text the model wrote earlier (a plan, for example) can contain the marker lines too.
 */
export function extractOutputDocument(podLog: string): string {
  let last = '';
  let block: string[] | null = null;
  for (const line of podLog.split('\n')) {
    if (line.startsWith(OUTPUT_BEGIN_MARK)) {
      block = [];
    } else if (line.startsWith(OUTPUT_END_MARK)) {
      if (block) last = block.join('\n');
      block = null;
    } else if (block) {
      block.push(line);
    }
  }
  return last;
}

export function readIfExists(file: string): string | null {
  const text: string | null = existsSync(file) ? readFileSync(file, 'utf8') : null;

  return text;
}

// NOTE: undefined for text that is not JSON, so each caller decides what that means
export function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);

    return value;
  } catch {
    return undefined;
  }
}

export function readRepos(metaDir: string): RepoRecord[] {
  const file = join(metaDir, 'repos.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as RepoRecord[];
}
