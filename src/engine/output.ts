// The output document: reading the previous one, printing this run's.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, log } from './log.ts';
import type { OutputDocument, RepoRecord, RunArtifact, RunStatus } from './types.ts';

export const OUTPUT_BEGIN_MARK = '===== AGENT OUTPUT BEGIN';
export const OUTPUT_END_MARK = '===== AGENT OUTPUT END';

// NOTE: the addresses forge takes; one with a space or a line break is not an address
export const ARTIFACT_URL: RegExp = /^(https|http|s3):\/\/\S+$/;
// NOTE: a Record, so a type added to RunArtifact stops this compiling until it is listed here
const ARTIFACT_TYPES: Record<RunArtifact['type'], true> = { plan: true, design: true, data: true, link: true };
// NOTE: forge's limits on a report: 20 artifacts, a name of 300 characters, an address of 512
const MAX_ARTIFACTS: number = 20;
const MAX_ARTIFACT_NAME: number = 300;
const MAX_ARTIFACT_URL: number = 512;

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

export function isArtifactType(value: unknown): value is RunArtifact['type'] {
  const known: boolean = typeof value === 'string' && Object.hasOwn(ARTIFACT_TYPES, value);

  return known;
}

// NOTE: on one line and without edge spaces, because later agents read names in a table
export function cleanArtifactName(value: unknown): string {
  const text: string = typeof value === 'string' ? value : '';
  const name: string = text.replace(/\s+/g, ' ').trim();

  return name;
}

// NOTE: an address is shown to people and to later agents, so one that carries a login is refused
function hasLogin(url: string): boolean {
  const parsed: URL | null = URL.parse(url);
  const withLogin: boolean = Boolean(parsed?.username || parsed?.password);

  return withLogin;
}

function isReportableUrl(url: unknown): url is string {
  const reportable: boolean = typeof url === 'string' && ARTIFACT_URL.test(url) && url.length <= MAX_ARTIFACT_URL && !hasLogin(url);

  return reportable;
}

// NOTE: why forge would refuse the item, or '' when it takes it
function artifactProblem(item: RunArtifact, name: string): string {
  if (!isArtifactType(item?.type)) return 'its type is not plan, design, data or link';
  if (!name) return 'it has no name';
  if (!isReportableUrl(item.url)) return 'its address is not one forge accepts';

  return '';
}

// NOTE: only the name is logged: an address can carry a signature
function acceptArtifact(item: RunArtifact, kept: RunArtifact[]): RunArtifact | undefined {
  const name: string = cleanArtifactName(item?.name).slice(0, MAX_ARTIFACT_NAME);
  const isRepeat: boolean = kept.some((other) => other.url === item?.url);
  const isFull: boolean = kept.length >= MAX_ARTIFACTS;
  const problem: string = isFull ? `a run reports at most ${MAX_ARTIFACTS}` : artifactProblem(item, name);

  if (isRepeat) return undefined;

  if (problem) {
    log(`WARNING: left out an artifact of the run, ${problem}: ${JSON.stringify(name)}`);

    return undefined;
  }

  const artifact: RunArtifact = { type: item.type, name, url: item.url };

  return artifact;
}

// NOTE: forge refuses a whole report for one bad item, so what it would refuse is left out here
export function cleanArtifacts(list: readonly RunArtifact[]): RunArtifact[] {
  const kept: RunArtifact[] = [];

  for (const item of list) {
    const artifact: RunArtifact | undefined = acceptArtifact(item, kept);

    if (artifact) kept.push(artifact);
  }

  return kept;
}

// NOTE: forge reads a run's artifacts from its result, and a result that is not an object carries none
export function withArtifacts(result: unknown, artifacts: RunArtifact[]): unknown {
  if (!artifacts.length || !isRecord(result)) return result;

  const withList: Record<string, unknown> = { ...result, artifacts };

  return withList;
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

export function readRepos(metaDir: string): RepoRecord[] {
  const file = join(metaDir, 'repos.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as RepoRecord[];
}
