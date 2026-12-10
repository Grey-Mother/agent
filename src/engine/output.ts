// The output document: reading the previous one, printing this run's.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from './log.ts';
import type { OutputDocument, RepoRecord } from './types.ts';

export const OUTPUT_BEGIN_MARK = '===== AGENT OUTPUT BEGIN';
export const OUTPUT_END_MARK = '===== AGENT OUTPUT END';

export function parseOutputDocument(text: string, where: string): OutputDocument {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail(`${where} is not valid JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${where} is not a JSON object`);
  return value as OutputDocument;
}

/** Prints the document between marker lines. Without a State API, the launcher reads it back from the pod log. */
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

export function readRepos(metaDir: string): RepoRecord[] {
  const file = join(metaDir, 'repos.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as RepoRecord[];
}
