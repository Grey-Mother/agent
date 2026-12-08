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

/** The document a run printed, cut out of its pod log. Empty string when there is none. */
export function extractOutputDocument(podLog: string): string {
  const lines = podLog.split('\n');
  const begin = lines.findIndex((line) => line.startsWith(OUTPUT_BEGIN_MARK));
  if (begin === -1) return '';
  const end = lines.findIndex((line, index) => index > begin && line.startsWith(OUTPUT_END_MARK));
  if (end === -1) return '';
  return lines.slice(begin + 1, end).join('\n');
}

export function readRepos(metaDir: string): RepoRecord[] {
  const file = join(metaDir, 'repos.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as RepoRecord[];
}
