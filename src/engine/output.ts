// The output document: reading the previous one, printing this run's.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, log } from './log.ts';
import type { OutputDocument, RepoRecord, RunArtifact } from './types.ts';

export const OUTPUT_BEGIN_MARK = '===== AGENT OUTPUT BEGIN';
export const OUTPUT_END_MARK = '===== AGENT OUTPUT END';

/** The addresses forge accepts for an artifact. One with a space or a line break is not an address. */
export const ARTIFACT_URL = /^(https|http|s3):\/\/\S+$/;
const ARTIFACT_TYPES: readonly unknown[] = ['plan', 'design', 'data', 'link'];
/** Forge's limits: a report carries at most 20 artifacts, a name 300 characters, an address 512. */
const MAX_ARTIFACTS = 20;
const MAX_ARTIFACT_NAME = 300;
const MAX_ARTIFACT_URL = 512;

/**
 * The artifacts a run reports, made to fit forge's contract. Forge refuses a whole report for one
 * bad item, so an item it would refuse is left out here, with a line in the log. An address
 * listed twice is kept once.
 */
export function cleanArtifacts(list: readonly RunArtifact[]): RunArtifact[] {
  const kept: RunArtifact[] = [];
  for (const item of list) {
    const name = typeof item?.name === 'string' ? item.name.replace(/\s+/g, ' ').trim().slice(0, MAX_ARTIFACT_NAME) : '';
    const url = typeof item?.url === 'string' ? item.url : '';
    if (kept.some((other) => other.url === url)) continue;
    let problem = '';
    if (!ARTIFACT_TYPES.includes(item?.type)) problem = 'its type is not plan, design, data or link';
    else if (!name) problem = 'it has no name';
    else if (!ARTIFACT_URL.test(url) || url.length > MAX_ARTIFACT_URL) problem = 'its address is not one forge accepts';
    else if (kept.length === MAX_ARTIFACTS) problem = `a run reports at most ${MAX_ARTIFACTS}`;
    if (problem) {
      log(`WARNING: left out an artifact of the run, ${problem}: ${JSON.stringify(name || url.slice(0, 100))}`);
      continue;
    }
    kept.push({ type: item.type, name, url });
  }
  return kept;
}

/** The result with the run's artifacts in it. A result that is not an object carries none. */
export function withArtifacts(result: unknown, artifacts: RunArtifact[]): unknown {
  if (!artifacts.length || typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  return { ...result, artifacts };
}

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

export function readRepos(metaDir: string): RepoRecord[] {
  const file = join(metaDir, 'repos.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as RepoRecord[];
}
