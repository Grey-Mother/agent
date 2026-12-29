// The screenshots of a UI change. The model takes them and hands them over in _output/; everything
// that must be reliable is done here: checking the files, the two commits, the pull request's section
// and the artifacts. See docs/screenshots.md.
import type { ArtifactImage, Git, ImageSize, ImageStage, RepoRecord, RunArtifact, RunContext, SaveOptions, ScreenshotSummary, Screenshots, TicketArtifact } from './types.ts';
import { cleanArtifactName, isRecord, isText, joinReasons, parseJson, readIfExists } from './output.ts';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { FIX_FILE, PLAIN_GIT } from './settings.ts';
import { hasSecret, hideSecrets } from './ai-plan.ts';
import { githubGet, githubPatch } from './github.ts';
import { isWritten, read } from './save-work.ts';
import type { ExecResult } from './exec.ts';
import { isPng, toDataUrl } from './images.ts';
import { setTimeout } from 'timers/promises';
import type { Dirent, Stats } from 'fs';
import { basename, join } from 'path';
import { createHash } from 'crypto';
import { gitTry } from './exec.ts';

const HANDOVER_FILE: string = 'screenshots.json';
const IMAGES_DIR: string = 'screenshots';
// NOTE: in a clone, only between the two commits
const COMMIT_DIR: string = '.forge-screenshots';
const ADD_TITLE: string = 'chore: add screenshots for the pull request';
const REMOVE_TITLE: string = 'chore: remove the screenshots again';
const START_MARK: string = '<!-- forge:screenshots:start -->';
const END_MARK: string = '<!-- forge:screenshots:end -->';
// NOTE: a ticket holds 50 artifacts; the rest is kept free for two more plans
const MAX_WITH_SCREENSHOTS: number = 48;
// NOTE: with the 22 characters of the data URL's prefix this is the largest PNG under forge's 1,048,576 characters
const MAX_PNG_BYTES: number = 786414;
// NOTE: forge's limits on an image's screen and an artifact's name
const MAX_SCREEN: number = 100;
const MAX_NAME: number = 300;
// NOTE: GitHub can show a pull request's old head for a moment after a push
const HEAD_CHECKS: number = 15;
const HEAD_CHECK_MS: number = 1_000;
// NOTE: has its own limit, as the shared one may be what ran out
const ROLLBACK_TIMEOUT_MS: number = 10_000;
// NOTE: where a PNG holds its width, and the bytes up to the end of its height
const PNG_WIDTH_OFFSET: number = 16;
const PNG_HEADER_BYTES: number = 24;
const PLAN_HEADING: RegExp = /^## UI changes\s*$/i;
const NEXT_HEADING: RegExp = /^##? /;
const CODE_FENCE: RegExp = /^\s*(?:```|~~~)/;
const NO_CHANGES: RegExp = /^\W*none\b/i;
const NO_REASON: string = 'the build agent gave no reason';
const SIZES: Record<ImageSize, { width: number; label: string; word: string }> = {
  desktop: { width: 1440, label: 'Desktop (1440x900)', word: 'desktop' },
  mobile: { width: 390, label: 'Phone (390x844)', word: 'phone' },
};
const STAGES: readonly ImageStage[] = ['before', 'after'];

// NOTE: one entry of screenshots.json whose fields can be used; its files are not checked yet
interface Entry {
  record: RepoRecord;
  screen: string;
  state: string;
  size: ImageSize;
  files: Record<ImageStage, string | null>;
}

// NOTE: an entry with the bytes of the images that passed the checks
interface Shot extends Entry {
  // NOTE: the screen and its state, as forge pairs the images by it
  text: string;
  images: Partial<Record<ImageStage, Buffer>>;
}

// NOTE: why an image is missing; without a repository it is said in every pull request the screenshots go to
interface Note {
  repository?: string;
  text: string;
}

interface Handover {
  entries: unknown[];
  reason: string;
}

interface Checked {
  shots: Shot[];
  notes: Note[];
}

// NOTE: what every step of one run's publishing needs
interface Job {
  ctx: RunContext;
  env: NodeJS.ProcessEnv;
  secrets: readonly string[];
  // NOTE: the one limit of all git and GitHub calls
  signal: AbortSignal;
}

interface PullRequest {
  number: number;
  headSha: string;
}

// NOTE: where the images of a repository are: the commit that has them, or why there is none
interface Pushed {
  sha: string;
  problem: string;
}

interface SectionInput {
  shots: Shot[];
  // NOTE: what the address of each image starts with; '' when none can be shown
  imagesUrl: string;
  reason: string;
}

interface Picked {
  artifacts: RunArtifact[];
  reason: string;
}

function hasAny(list: readonly unknown[]): boolean {
  const some: boolean = list.length > 0;

  return some;
}

function reasonOf(err: unknown, signal: AbortSignal): string {
  const said: string = err instanceof Error ? err.message : String(err);
  const reason: string = signal.aborted ? `the time for the screenshots (SCREENSHOTS_TIMEOUT) ran out: ${said}` : said;

  return reason;
}

// NOTE: these texts go into a pull request, which can be public
function cleanText(secrets: readonly string[], value: unknown): string {
  const text: string = isText(value) ? hideSecrets(secrets, value) : '';
  const clean: string = cleanArtifactName(text);

  return clean;
}

function labelOf({ screen, state }: Pick<Entry, 'screen' | 'state'>): string {
  const label: string = state ? `${screen}, ${state}` : screen;

  return label;
}

function shotName(entry: Entry): string {
  const label: string = labelOf(entry);
  const name: string = `${label} (${SIZES[entry.size].word})`;

  return name;
}

// NOTE: counted in characters, not UTF-16 units, so an emoji is never cut in half
function cut(text: string, max: number): string {
  const short: string = [...text].slice(0, max).join('');

  return short;
}

function isSameRepository(a: string, b: string): boolean {
  const same: boolean = a.toLowerCase() === b.toLowerCase();

  return same;
}

function isPlan({ type }: TicketArtifact): boolean {
  const plan: boolean = type === 'plan';

  return plan;
}

// NOTE: the lines of the plan's UI changes section, without the examples a plan can hold in code blocks
function planSection(plan: string): string[] {
  const lines: string[] = [];
  let isInCode: boolean = false;
  let isInSection: boolean = false;
  for (const line of plan.split('\n')) {
    const isFence: boolean = CODE_FENCE.test(line);
    if (isFence) isInCode = !isInCode;
    if (isInCode || isFence) continue;

    if (NEXT_HEADING.test(line)) isInSection = PLAN_HEADING.test(line);
    else if (isInSection && line.trim()) lines.push(line.trim());
  }

  return lines;
}

// NOTE: the latest plan's UI changes; empty when it has none to capture
function plannedChanges({ settings, ticket }: RunContext): string[] {
  const plan: TicketArtifact | undefined = ticket.artifacts.filter(isPlan).at(-1);
  const text: string = (plan && readIfExists(join(settings.workspace, plan.file))) ?? '';
  const lines: string[] = planSection(text);
  const changes: string[] = NO_CHANGES.test(lines[0] ?? '') ? [] : lines;

  return changes;
}

function isFixRound(ctx: RunContext): boolean {
  const saved: unknown = parseJson(ctx.readMeta(FIX_FILE) ?? '[]');
  const fix: boolean = Array.isArray(saved) && hasAny(saved);

  return fix;
}

// NOTE: undefined when the agent handed over nothing: no images and no reason
function readHandover({ ctx, secrets }: Job): Handover | undefined {
  const text: string | null = ctx.readOutputFile(HANDOVER_FILE);
  if (text === null) return undefined;

  const value: unknown = parseJson(text);
  if (!isRecord(value) || !Array.isArray(value.screenshots)) {
    const unreadable: Handover = { entries: [], reason: `_output/${HANDOVER_FILE} is not a JSON object with a list "screenshots"` };

    return unreadable;
  }

  const handover: Handover = { entries: value.screenshots, reason: cleanText(secrets, value.reason) };
  const isEmpty: boolean = !hasAny(handover.entries) && !handover.reason;
  const given: Handover | undefined = isEmpty ? undefined : handover;

  return given;
}

function isSize(value: unknown): value is ImageSize {
  const size: boolean = isText(value) && Object.hasOwn(SIZES, value);

  return size;
}

function isFileOrNone(value: unknown): value is string | null | undefined {
  const usable: boolean = value === null || value === undefined || isText(value);

  return usable;
}

// NOTE: the entry, or why it cannot be used
function readEntry({ ctx, secrets }: Job, value: unknown, index: number): Entry | Note {
  const unusable: Note = { text: `entry ${index + 1} of _output/${HANDOVER_FILE} needs repository, screen, state, size (desktop or mobile), before and after` };
  if (!isRecord(value)) return unusable;

  const { repository, size, before, after }: Record<string, unknown> = value;
  const screen: string = cleanText(secrets, value.screen);
  const state: string = cleanText(secrets, value.state);
  if (!isText(repository) || !screen || !isSize(size) || !isFileOrNone(before) || !isFileOrNone(after)) return unusable;

  const record: RepoRecord | undefined = ctx.repos.filter(isWritten).find((repo) => isSameRepository(repo.repository, repository));
  const name: string = labelOf({ screen, state });
  const foreign: Note = { text: `${name}: its repository is not one this run changes` };
  const read: Entry | Note = record ? { record, screen, state, size, files: { before: before ?? null, after: after ?? null } } : foreign;

  return read;
}

function isEntry(value: Entry | Note): value is Entry {
  const entry: boolean = 'record' in value;

  return entry;
}

// NOTE: why the bytes are not a screenshot of this size, or ''
function imageProblem(bytes: Buffer, size: ImageSize, secrets: readonly string[]): string {
  if (!isPng(bytes) || bytes.length < PNG_HEADER_BYTES) return 'is not a PNG';
  const { width }: { width: number } = SIZES[size];
  const actual: number = bytes.readUInt32BE(PNG_WIDTH_OFFSET);
  if (actual !== width) return `is ${actual} pixels wide, not ${width}`;
  const problem: string = hasSecret(secrets, bytes) ? 'holds a secret of this run' : '';

  return problem;
}

// NOTE: throws with the reason when the file cannot be used
function readImage({ ctx, secrets }: Job, file: string, size: ImageSize): Buffer {
  if (basename(file) !== file) throw new Error('is not a plain file name');
  const path: string = join(ctx.settings.agentOutputDir, IMAGES_DIR, file);
  const stats: Stats | undefined = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) throw new Error('does not exist');
  if (!stats.isFile()) throw new Error('is not a regular file');
  if (stats.size > MAX_PNG_BYTES) throw new Error(`has ${stats.size} bytes, more than the ${MAX_PNG_BYTES} forge can take`);

  const bytes: Buffer = readFileSync(path);
  const problem: string = imageProblem(bytes, size, secrets);
  if (problem) throw new Error(problem);

  return bytes;
}

function readShot(job: Job, entry: Entry, text: string, notes: Note[]): Shot {
  const images: Shot['images'] = {};
  for (const stage of STAGES) {
    const file: string | null = entry.files[stage];
    if (file === null) continue;

    try {
      images[stage] = readImage(job, file, entry.size);
    } catch (err) {
      const said: string = err instanceof Error ? err.message : String(err);
      const name: string = shotName(entry);
      notes.push({ repository: entry.record.repository, text: `${name}, ${stage}: the file ${said}` });
    }
  }

  const shot: Shot = { ...entry, text, images };

  return shot;
}

function keyOf({ record, screen, state }: Entry): string {
  const key: string = JSON.stringify([record.repository, screen, state]);

  return key;
}

/** Gives a screen and state the same text every time, and no two of them the same one. */
class ScreenTexts {
  readonly #texts: Map<string, string> = new Map();

  of(entry: Entry): string {
    const key: string = keyOf(entry);
    const known: string | undefined = this.#texts.get(key);
    if (known) return known;

    const text: string = this.#freeText(labelOf(entry));
    this.#texts.set(key, text);

    return text;
  }

  #freeText(label: string): string {
    const taken: Set<string> = new Set(this.#texts.values());
    let text: string = cut(label, MAX_SCREEN);
    for (let count: number = 2; taken.has(text); count++) {
      const ending: string = ` (${count})`;
      text = `${cut(label, MAX_SCREEN - ending.length)}${ending}`;
    }

    return text;
  }
}

function hasImages({ images }: Shot): boolean {
  const some: boolean = hasAny(Object.keys(images));

  return some;
}

function checkEntries(job: Job, { entries, reason }: Handover): Checked {
  const notes: Note[] = reason ? [{ text: reason }] : [];
  const shots: Shot[] = [];
  const seen: Set<string> = new Set();
  const texts: ScreenTexts = new ScreenTexts();

  for (const [index, value] of entries.entries()) {
    const entry: Entry | Note = readEntry(job, value, index);
    if (!isEntry(entry)) {
      notes.push(entry);
      continue;
    }

    const text: string = texts.of(entry);
    const key: string = `${text} ${entry.size}`;
    const name: string = shotName(entry);
    if (seen.has(key)) notes.push({ repository: entry.record.repository, text: `${name} is listed more than once` });
    else shots.push(readShot(job, entry, text, notes));
    seen.add(key);
  }

  const checked: Checked = { shots: shots.filter(hasImages), notes };

  return checked;
}

function gitOf({ ctx, env, secrets }: Job, { dir }: RepoRecord, signal: AbortSignal): { git: Git; cwd: string } {
  const { workspace, githubTokenFile: tokenFile, githubHost: host }: RunContext['settings'] = ctx.settings;
  const cwd: string = join(workspace, dir);
  const options: SaveOptions = { cwd, env, tokenFile, host, signal, secrets };
  const git: Git = (...args) => gitTry([...PLAIN_GIT, ...args], options);

  return { git, cwd };
}

async function findPullRequest({ ctx, signal }: Job, { repository, branch }: RepoRecord): Promise<PullRequest | undefined> {
  const { githubApiUrl, githubTokenFile }: RunContext['settings'] = ctx.settings;
  const [owner]: string[] = repository.split('/');
  const head: string = encodeURIComponent(`${owner}:${branch}`);
  const list: unknown = await githubGet(githubApiUrl, githubTokenFile, `/repos/${repository}/pulls?head=${head}&state=open&per_page=1`, signal);
  const found: unknown = Array.isArray(list) ? list[0] : undefined;
  if (!isRecord(found) || !isRecord(found.head)) return undefined;

  const pullRequest: PullRequest = { number: Number(found.number), headSha: String(found.head.sha) };

  return pullRequest;
}

async function assertReady(git: Git, { branch }: RepoRecord): Promise<void> {
  const current: string = await read(git, 'symbolic-ref', '--short', 'HEAD');
  if (current !== branch) throw new Error(`the clone is on ${current}, not on ${branch}`);
  const changes: string = await read(git, 'status', '--porcelain');
  if (changes) throw new Error('the clone has changes that were not committed');
}

function imageName(index: number, stage: ImageStage): string {
  const name: string = `${index + 1}-${stage}.png`;

  return name;
}

function imagesFolder({ settings }: RunContext): string {
  const folder: string = `${COMMIT_DIR}/${settings.runId}`;

  return folder;
}

function writeImages(shots: Shot[], folder: string): void {
  mkdirSync(folder, { recursive: true });
  for (const [index, { images }] of shots.entries()) {
    for (const stage of STAGES) {
      const bytes: Buffer | undefined = images[stage];
      const file: string = join(folder, imageName(index, stage));
      if (bytes) writeFileSync(file, bytes);
    }
  }
}

// NOTE: two commits: the first has the images, for the links, and the second has the tree of `before` again. Returns the first one's SHA
async function commitImages({ ctx }: Job, git: Git, cwd: string, shots: Shot[], before: string): Promise<string> {
  const folder: string = imagesFolder(ctx);
  const target: string = join(cwd, folder);
  writeImages(shots, target);
  await read(git, 'add', '-f', '--', folder);
  await read(git, 'commit', '--quiet', '-m', ADD_TITLE);
  const added: string = await read(git, 'rev-parse', 'HEAD');
  await read(git, 'rm', '-r', '-f', '--quiet', '--', folder);
  await read(git, 'commit', '--quiet', '-m', REMOVE_TITLE);
  // NOTE: exits 1, and so throws, when the trees differ
  await read(git, 'diff', '--quiet', before, 'HEAD');

  return added;
}

// NOTE: the clone must match GitHub again, or the run would count as not pushed
async function rollBack(job: Job, record: RepoRecord, before: string): Promise<void> {
  const signal: AbortSignal = AbortSignal.timeout(ROLLBACK_TIMEOUT_MS);
  const { git, cwd }: { git: Git; cwd: string } = gitOf(job, record, signal);
  const folder: string = join(cwd, imagesFolder(job.ctx));
  const lock: string = join(cwd, '.git', 'index.lock');
  try {
    // NOTE: a git that was stopped leaves its lock behind
    rmSync(lock, { force: true });
    rmSync(folder, { recursive: true, force: true });
    await read(git, 'reset', '--hard', '--quiet', before);
  } catch (err) {
    const reason: string = reasonOf(err, signal);
    job.ctx.log(`WARNING: could not take the screenshot commits of ${record.repository} back: ${reason}`);
  }
}

// NOTE: '' when GitHub did not answer, so it is asked again
async function shownHead(job: Job, record: RepoRecord): Promise<string> {
  try {
    const found: PullRequest | undefined = await findPullRequest(job, record);
    const head: string = found?.headSha ?? '';

    return head;
  } catch (err) {
    const reason: string = reasonOf(err, job.signal);
    job.ctx.log(`WARNING: could not ask GitHub for the head of ${record.repository}'s pull request: ${reason}`);

    return '';
  }
}

// NOTE: the check of the run compares the pull request's head with the clone right after this
async function waitForHead(job: Job, record: RepoRecord, sha: string): Promise<void> {
  for (let check: number = 0; check < HEAD_CHECKS; check++) {
    const head: string = await shownHead(job, record);
    if (head === sha) return;
    if (job.signal.aborted) break;
    await setTimeout(HEAD_CHECK_MS);
  }

  job.ctx.log(`WARNING: GitHub does not show ${sha} as the head of ${record.repository}'s pull request yet`);
}

// NOTE: both commits in one push, so the branch's head on GitHub never has the images
async function pushImages(job: Job, record: RepoRecord, shots: Shot[]): Promise<Pushed> {
  const { ctx, signal }: Job = job;
  const { repository, branch }: RepoRecord = record;
  const { git, cwd }: { git: Git; cwd: string } = gitOf(job, record, signal);
  let before: string = '';
  let head: string = '';
  let sha: string = '';
  try {
    await assertReady(git, record);
    before = await read(git, 'rev-parse', 'HEAD');
    sha = await commitImages(job, git, cwd, shots, before);
    head = await read(git, 'rev-parse', 'HEAD');
    // NOTE: the full URL, as the model can edit "origin"
    await read(git, 'push', '--quiet', `${ctx.settings.gitBaseUrl}/${repository}.git`, `${head}:refs/heads/${branch}`);
  } catch (err) {
    const problem: string = `the images could not be added to the branch of ${repository}: ${reasonOf(err, signal)}`;
    if (before) await rollBack(job, record, before);
    const failed: Pushed = { sha: '', problem };

    return failed;
  }

  await waitForHead(job, record, head);
  const pushed: Pushed = { sha, problem: '' };

  return pushed;
}

// NOTE: free text in a pull request: on one line already, and here without Markdown, HTML or one of the two markers
function escaped(text: string): string {
  const plain: string = text.replace(/[\\`*_[\]<>|#!~&]/g, '\\$&');

  return plain;
}

function pictureCell({ shots, imagesUrl }: SectionInput, shot: Shot, stage: ImageStage): string {
  if (!shot.images[stage]) return 'None';
  const alt: string = escaped(`${shot.screen}, ${SIZES[shot.size].word}, ${stage}`);
  const name: string = imageName(shots.indexOf(shot), stage);
  const cell: string = `![${alt}](${imagesUrl}/${name})`;

  return cell;
}

function pictureTable(input: SectionInput, text: string): string {
  const shots: Shot[] = input.shots.filter((shot) => shot.text === text);
  const title: string = shots.slice(0, 1).map(({ screen, state }) => (state ? `${screen}: ${state}` : screen)).join('');
  const rows: string[] = shots.map((shot) => {
    const cells: string = STAGES.map((stage) => pictureCell(input, shot, stage)).join(' | ');
    const row: string = `| ${SIZES[shot.size].label} | ${cells} |`;

    return row;
  });

  const table: string = [`### ${escaped(title)}`, '| Size | Before | After |', '|---|---|---|', ...rows].join('\n');

  return table;
}

function reasonLine({ shots, imagesUrl, reason }: SectionInput): string {
  const unshown: string = 'The images could not be added to the branch, so they are not shown here. The run\'s report says why.';
  const label: string = hasAny(shots) ? 'Not taken' : 'None were taken';
  const missing: string = reason ? `${label}: ${escaped(reason)}` : '';
  const isUnshown: boolean = hasAny(shots) && !imagesUrl;
  const line: string = [isUnshown ? unshown : '', missing].filter(Boolean).join('\n\n');

  return line;
}

function sectionOf(input: SectionInput): string {
  const texts: string[] = input.imagesUrl ? [...new Set(input.shots.map(({ text }) => text))] : [];
  const tables: string[] = texts.map((text) => pictureTable(input, text));
  const intro: string = hasAny(tables) ? '## Screenshots\nTaken with made-up data.' : '## Screenshots';
  const content: string = [intro, ...tables, reasonLine(input)].filter(Boolean).join('\n\n');
  const section: string = `${START_MARK}\n${content}\n${END_MARK}`;

  return section;
}

// NOTE: the last start, so a marker that lost its end never takes the text below it along
function withSection(body: string, section: string): string {
  const start: number = body.lastIndexOf(START_MARK);
  const end: number = body.indexOf(END_MARK, start);
  const isMarked: boolean = start >= 0 && end >= 0;
  const appended: string = body.trim() ? `${body.trimEnd()}\n\n${section}\n` : `${section}\n`;
  const replaced: string = `${body.slice(0, start)}${section}${body.slice(end + END_MARK.length)}`;
  const updated: string = isMarked ? replaced : appended;

  return updated;
}

async function updateSection({ ctx, signal }: Job, { repository }: RepoRecord, number: number, input: SectionInput): Promise<void> {
  const { githubApiUrl, githubTokenFile }: RunContext['settings'] = ctx.settings;
  const path: string = `/repos/${repository}/pulls/${number}`;
  const found: unknown = await githubGet(githubApiUrl, githubTokenFile, path, signal);
  const current: string = isRecord(found) && isText(found.body) ? found.body : '';
  const section: string = sectionOf(input);
  const body: string = withSection(current, section);
  await githubPatch(githubApiUrl, githubTokenFile, path, { body }, signal);
  ctx.log(`updated the screenshots section of ${repository}#${number}`);
}

function isFor(record: RepoRecord): (note: Note) => boolean {
  const matches = ({ repository }: Note): boolean => repository === undefined || repository === record.repository;

  return matches;
}

function textOf({ text }: Note): string {
  return text;
}

// NOTE: shows one repository's screenshots in its pull request; returns why they are not there, or ''
async function publishIn(job: Job, record: RepoRecord, { shots: all, notes }: Checked): Promise<string> {
  const { githubHost }: RunContext['settings'] = job.ctx.settings;
  const { repository }: RepoRecord = record;
  const shots: Shot[] = all.filter((shot) => shot.record === record);
  const reason: string = joinReasons(...notes.filter(isFor(record)).map(textOf));
  let problem: string = '';
  try {
    const pullRequest: PullRequest | undefined = await findPullRequest(job, record);
    if (!pullRequest) return hasAny(shots) ? `${repository} has no open pull request to show the screenshots in` : '';

    const pushed: Pushed = hasAny(shots) ? await pushImages(job, record, shots) : { sha: '', problem: '' };
    problem = pushed.problem;
    const imagesUrl: string = pushed.sha && `https://${githubHost}/${repository}/raw/${pushed.sha}/${imagesFolder(job.ctx)}`;
    await updateSection(job, record, pullRequest.number, { shots, imagesUrl, reason });
  } catch (err) {
    const why: string = `the screenshots section of ${repository}'s pull request could not be updated: ${reasonOf(err, job.signal)}`;
    problem = joinReasons(problem, why);
  }

  return problem;
}

// NOTE: where the screenshots, or the reason why there are none, are shown: the repositories the agent named, else those of the plan's table, else all
function reposToUpdate(ctx: RunContext, { shots, notes }: Checked, planned: string[]): RepoRecord[] {
  const changed: RepoRecord[] = ctx.repos.filter(isWritten);
  const table: string = planned.join('\n').toLowerCase();
  const named: RepoRecord[] = changed.filter(({ repository }) => shots.some((shot) => shot.record.repository === repository) || notes.some((note) => note.repository === repository));
  const inPlan: RepoRecord[] = changed.filter(({ repository }) => table.includes(`| ${repository.toLowerCase()} |`));
  const repos: RepoRecord[] = [named, inPlan, changed].find(hasAny) ?? [];

  return repos;
}

function artifactsOf(shot: Shot): RunArtifact[] {
  const artifacts: RunArtifact[] = STAGES.flatMap((stage) => {
    const bytes: Buffer | undefined = shot.images[stage];
    if (!bytes) return [];

    const image: ArtifactImage = { stage, screen: shot.text, size: shot.size };
    const name: string = cut(`Screenshot ${stage}: ${shotName(shot)}`, MAX_NAME);
    const artifact: RunArtifact = { type: 'image', name, content: toDataUrl(bytes), image };

    return [artifact];
  });

  return artifacts;
}

// NOTE: a pair is kept whole, as an after alone would show no comparison
function pickArtifacts(ctx: RunContext, shots: Shot[]): Picked {
  let room: number = MAX_WITH_SCREENSHOTS - ctx.ticket.artifacts.length;
  const artifacts: RunArtifact[] = [];
  const skipped: string[] = [];
  for (const shot of shots) {
    const pair: RunArtifact[] = artifactsOf(shot);
    const fits: boolean = pair.length <= room;
    if (!fits) {
      skipped.push(shotName(shot));
      continue;
    }

    artifacts.push(...pair);
    room -= pair.length;
  }

  const names: string = skipped.join(', ');
  const reason: string = names && `not saved in forge, as screenshots leave a ticket at most ${MAX_WITH_SCREENSHOTS} artifacts: ${names}`;
  const picked: Picked = { artifacts, reason };

  return picked;
}

function imageCount(shots: Shot[]): number {
  const count: number = shots.flatMap(({ images }) => Object.keys(images)).length;

  return count;
}

async function publish(job: Job, handover: Handover, planned: string[]): Promise<Screenshots> {
  const { ctx }: Job = job;
  const checked: Checked = checkEntries(job, handover);
  const repos: RepoRecord[] = reposToUpdate(ctx, checked, planned);
  const problems: string[] = [];
  // NOTE: one at a time, as they share the time and a failure of one must not hide in the log of another
  for (const record of repos) {
    const problem: string = await publishIn(job, record, checked);
    problems.push(problem);
  }

  const { artifacts, reason: noRoom }: Picked = pickArtifacts(ctx, checked.shots);
  const said: string = joinReasons(...checked.notes.map(textOf), ...problems, noRoom);
  const reason: string = hideSecrets(job.secrets, said);
  const summary: ScreenshotSummary = { taken: imageCount(checked.shots), saved: 0, reason };
  if (reason) ctx.log(`WARNING: screenshots: ${reason}`);
  const published: Screenshots = { artifacts, summary };

  return published;
}

function nothingTaken(ctx: RunContext, reason: string): Screenshots {
  ctx.log(`WARNING: screenshots: ${reason}`);
  const nothing: Screenshots = { artifacts: [], summary: { taken: 0, saved: 0, reason } };

  return nothing;
}

/**
 * Shows the screenshots the agent handed over in the pull requests, and returns them as artifacts
 * for forge. Never throws: what goes wrong is in the log and in the summary's reason.
 */
export async function publishScreenshots(ctx: RunContext, env: NodeJS.ProcessEnv, secrets: readonly string[]): Promise<Screenshots> {
  const limit: number = Math.ceil(ctx.settings.screenshotsTimeoutSeconds * 1000);
  const job: Job = { ctx, env, secrets, signal: AbortSignal.timeout(limit) };
  const none: Screenshots = { artifacts: [] };
  try {
    const planned: string[] = plannedChanges(ctx);
    const handover: Handover | undefined = readHandover(job);
    if (!handover && !hasAny(planned)) return none;
    // NOTE: a fix that does not touch the UI takes none, and the ones of the earlier round still count
    if (!handover && isFixRound(ctx)) return nothingTaken(ctx, 'no new screenshots in this fix round');

    const published: Screenshots = await publish(job, handover ?? { entries: [], reason: NO_REASON }, planned);

    return published;
  } catch (err) {
    const reason: string = hideSecrets(secrets, reasonOf(err, job.signal));
    const failed: Screenshots = nothingTaken(ctx, reason);

    return failed;
  }
}

// NOTE: the id git gives a file's content, whatever the file's name
function blobId(content: Buffer): string {
  const id: string = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

  return id;
}

function isImageArtifact({ type }: TicketArtifact): boolean {
  const image: boolean = type === 'image';

  return image;
}

// NOTE: every file the agent took, listed or not, and the images of the ticket's earlier runs
function screenshotFiles({ settings, ticket }: RunContext): string[] {
  const folder: string = join(settings.agentOutputDir, IMAGES_DIR);
  const entries: Dirent[] = existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }) : [];
  const taken: string[] = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const attached: string[] = ticket.artifacts.filter(isImageArtifact).map(({ file }) => join(settings.workspace, file));
  const files: string[] = [...taken, ...attached].filter((file) => existsSync(file));

  return files;
}

/** Why a clone's HEAD is not free of screenshot files, or ''. Finds a screenshot by its content too, wherever it was put. */
export async function screenshotProblem(ctx: RunContext, dir: string): Promise<string> {
  const { code, stdout, stderr }: ExecResult = await ctx.git(['ls-tree', '-r', '-z', 'HEAD'], dir);
  if (code) return `could not be checked for screenshot files: ${stderr.trim()}`;

  const ids: Set<string> = new Set(screenshotFiles(ctx).map((file) => blobId(readFileSync(file))));
  // NOTE: each line is "<mode> <type> <id>\t<path>"
  const lines: string[] = stdout.split('\0').filter(Boolean);
  const left: string[] = lines.flatMap((line) => {
    const [facts = '', path = '']: string[] = line.split('\t');
    const id: string = facts.split(' ').at(-1) ?? '';
    const isLeft: boolean = path.startsWith(`${COMMIT_DIR}/`) || ids.has(id);

    return isLeft ? [path] : [];
  });
  const problem: string = hasAny(left) ? `still has screenshot files in its branch: ${left.join(', ')}` : '';

  return problem;
}
