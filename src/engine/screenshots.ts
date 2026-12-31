// NOTE: the model takes the screenshots; what must be reliable is done here (docs/screenshots.md)
import { cleanArtifactName, isRecord, isText, joinReasons, parseJson, readIfExists, withArtifacts } from './output.ts';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { artifactsIn, forgeEnabled, saveArtifacts } from './forge-api.ts';
import { hasSecret, hideSecrets } from './ai-plan.ts';
import { githubGet, githubPatch } from './github.ts';
import type { SavedArtifacts } from './forge-api.ts';
import { FIX_FILE, PLAIN_GIT } from './settings.ts';
import { isWritten, read } from './save-work.ts';
import { isPng, toDataUrl } from './images.ts';
import type { Settings } from './settings.ts';
import { setTimeout } from 'timers/promises';
import { Terminated } from './shutdown.ts';
import type { ExecResult } from './exec.ts';
import type * as Types from './types.ts';
import type { Dirent, Stats } from 'fs';
import { basename, join } from 'path';
import { createHash } from 'crypto';
import { gitTry } from './exec.ts';
import { log } from './log.ts';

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
const HEAD_CHECK_MS: number = 1_000;
const SECOND_MS: number = 1_000;
const FINISH_SETTING: string = 'SCREENSHOTS_FINISH_TIMEOUT';
// NOTE: where a PNG holds its width, and the bytes up to the end of its height
const PNG_WIDTH_OFFSET: number = 16;
const PNG_HEADER_BYTES: number = 24;
const PLAN_HEADING: RegExp = /^## UI changes\s*$/i;
const NEXT_HEADING: RegExp = /^##? /;
const CODE_FENCE: RegExp = /^\s*(?:```|~~~)/;
const NO_CHANGES: RegExp = /^\W*none\b/i;
// NOTE: an @ and a zero-width space; GitHub looks for mentions in the rendered text, where a backslash or an escaped @ is gone
const NO_MENTION: string = '@&#8203;';
const NO_REASON: string = 'the build agent gave no reason';
const SIZES: Record<Types.ImageSize, { width: number; label: string; word: string }> = {
  desktop: { width: 1440, label: 'Desktop (1440x900)', word: 'desktop' },
  mobile: { width: 390, label: 'Phone (390x844)', word: 'phone' },
};

const STAGES: readonly Types.ImageStage[] = ['before', 'after'];

function hasAny(list: readonly unknown[]): boolean {
  const some: boolean = list.length > 0;

  return some;
}

function messageOf(err: unknown): string {
  const message: string = err instanceof Error ? err.message : String(err);

  return message;
}

function isStopped({ reason }: AbortSignal): boolean {
  const stopped: boolean = reason instanceof Terminated;

  return stopped;
}

function reasonOf(err: unknown, signal: AbortSignal, setting: string = 'SCREENSHOTS_TIMEOUT'): string {
  if (isStopped(signal)) return 'the run was told to stop';
  const said: string = messageOf(err);
  const reason: string = signal.aborted ? `the time for the screenshots (${setting}) ran out: ${said}` : said;

  return reason;
}

// NOTE: these texts go into a pull request, which can be public
function cleanText(secrets: readonly string[], value: unknown): string {
  const text: string = isText(value) ? hideSecrets(secrets, value) : '';
  const clean: string = cleanArtifactName(text);

  return clean;
}

function labelOf({ screen, state }: Pick<Types.ScreenshotEntry, 'screen' | 'state'>): string {
  const label: string = state ? `${screen}, ${state}` : screen;

  return label;
}

function shotName(entry: Types.ScreenshotEntry): string {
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

function isPlan({ type }: Types.TicketArtifact): boolean {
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
function plannedChanges({ settings, ticket }: Types.RunContext): string[] {
  const plan: Types.TicketArtifact | undefined = ticket.artifacts.filter(isPlan).at(-1);
  if (!plan) return [];

  const file: string = join(settings.workspace, plan.file);
  const text: string | null = readIfExists(file);
  if (text === null) log(`WARNING: screenshots: the ticket's plan is not at ${plan.file}, so its UI changes are not known`);
  const lines: string[] = planSection(text ?? '');
  const changes: string[] = NO_CHANGES.test(lines[0] ?? '') ? [] : lines;

  return changes;
}

function isFixRound(ctx: Types.RunContext): boolean {
  const text: string = ctx.readMeta(FIX_FILE) ?? '[]';
  const saved: unknown = parseJson(text);
  const fix: boolean = Array.isArray(saved) && hasAny(saved);

  return fix;
}

// NOTE: undefined when the agent handed over nothing: no images and no reason
function readHandover({ ctx, secrets }: Types.ScreenshotJob): Types.ScreenshotHandover | undefined {
  const text: string | null = ctx.readOutputFile(HANDOVER_FILE);
  if (text === null) return undefined;

  const value: unknown = parseJson(text);
  if (!isRecord(value) || !Array.isArray(value.screenshots)) {
    const unreadable: Types.ScreenshotHandover = { entries: [], reason: `_output/${HANDOVER_FILE} is not a JSON object with a list "screenshots"` };

    return unreadable;
  }

  const handover: Types.ScreenshotHandover = { entries: value.screenshots, reason: cleanText(secrets, value.reason) };
  const isEmpty: boolean = !hasAny(handover.entries) && !handover.reason;
  const given: Types.ScreenshotHandover | undefined = isEmpty ? undefined : handover;

  return given;
}

function isSize(value: unknown): value is Types.ImageSize {
  const size: boolean = isText(value) && Object.hasOwn(SIZES, value);

  return size;
}

function isFileOrNone(value: unknown): value is string | null | undefined {
  const usable: boolean = value === null || value === undefined || isText(value);

  return usable;
}

// NOTE: the entry, or why it cannot be used
function readEntry({ ctx, secrets }: Types.ScreenshotJob, value: unknown, index: number): Types.ScreenshotEntry | Types.ScreenshotNote {
  const unusable: Types.ScreenshotNote = { text: `entry ${index + 1} of _output/${HANDOVER_FILE} needs repository, screen, state, size (desktop or mobile), before and after` };
  if (!isRecord(value)) return unusable;

  const { repository, size, before, after }: Record<string, unknown> = value;
  const screen: string = cleanText(secrets, value.screen);
  const state: string = cleanText(secrets, value.state);
  if (!isText(repository) || !screen || !isSize(size) || !isFileOrNone(before) || !isFileOrNone(after)) return unusable;

  const record: Types.RepoRecord | undefined = ctx.repos.filter(isWritten).find((repo) => isSameRepository(repo.repository, repository));
  const name: string = labelOf({ screen, state });
  const foreign: Types.ScreenshotNote = { text: `${name}: its repository is not one this run changes` };
  const read: Types.ScreenshotEntry | Types.ScreenshotNote = record ? { record, screen, state, size, files: { before: before ?? null, after: after ?? null } } : foreign;

  return read;
}

function isEntry(value: Types.ScreenshotEntry | Types.ScreenshotNote): value is Types.ScreenshotEntry {
  const entry: boolean = 'record' in value;

  return entry;
}

// NOTE: why the bytes are not a screenshot of this size, or ''
function imageProblem(bytes: Buffer, size: Types.ImageSize, secrets: readonly string[]): string {
  if (!isPng(bytes) || bytes.length < PNG_HEADER_BYTES) return 'is not a PNG';
  const { width }: { width: number } = SIZES[size];
  const actual: number = bytes.readUInt32BE(PNG_WIDTH_OFFSET);
  const wrongWidth: string = actual === width ? '' : `is ${actual} pixels wide, not ${width}`;
  const secret: string = hasSecret(secrets, bytes) ? 'holds a secret of this run' : '';
  const problem: string = wrongWidth || secret;

  return problem;
}

// NOTE: throws with the reason when the file cannot be used
function readImage({ ctx, secrets }: Types.ScreenshotJob, file: string, size: Types.ImageSize): Buffer {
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

// NOTE: undefined when there is no such image; one that was named and cannot be used is noted
function imageOf(job: Types.ScreenshotJob, entry: Types.ScreenshotEntry, stage: Types.ImageStage, notes: Types.ScreenshotNote[]): Buffer | undefined {
  const file: string | null = entry.files[stage];
  if (file === null) return undefined;

  try {
    const bytes: Buffer = readImage(job, file, entry.size);

    return bytes;
  } catch (err) {
    const name: string = shotName(entry);
    const said: string = messageOf(err);
    notes.push({ repository: entry.record.repository, text: `${name}, ${stage}: the file ${said}` });

    return undefined;
  }
}

function hasNoFile({ files }: Types.ScreenshotEntry): boolean {
  const none: boolean = files.before === null && files.after === null;

  return none;
}

function readShot(job: Types.ScreenshotJob, entry: Types.ScreenshotEntry, text: string, notes: Types.ScreenshotNote[]): Types.Screenshot {
  if (hasNoFile(entry)) {
    const name: string = shotName(entry);
    notes.push({ repository: entry.record.repository, text: `${name}: it names neither a before nor an after image` });
  }

  const before: Buffer | undefined = imageOf(job, entry, 'before', notes);
  const after: Buffer | undefined = imageOf(job, entry, 'after', notes);
  const shot: Types.Screenshot = { ...entry, text, images: { ...(before && { before }), ...(after && { after }) } };

  return shot;
}

function keyOf({ record, screen, state }: Types.ScreenshotEntry): string {
  const key: string = JSON.stringify([record.repository, screen, state]);

  return key;
}

function freeText(texts: Map<string, string>, label: string): string {
  const taken: Set<string> = new Set(texts.values());
  let text: string = cut(label, MAX_SCREEN);
  for (let count: number = 2; taken.has(text); count++) {
    const ending: string = ` (${count})`;
    const max: number = MAX_SCREEN - ending.length;
    text = `${cut(label, max)}${ending}`;
  }

  return text;
}

// NOTE: forge pairs images by this text, so a screen and state always get the same one, and no two of them share one
function screenText(texts: Map<string, string>, entry: Types.ScreenshotEntry): string {
  const key: string = keyOf(entry);
  const label: string = labelOf(entry);
  const text: string = texts.get(key) ?? freeText(texts, label);
  texts.set(key, text);

  return text;
}

function hasImages({ images }: Types.Screenshot): boolean {
  const stages: string[] = Object.keys(images);
  const some: boolean = hasAny(stages);

  return some;
}

function checkEntries(job: Types.ScreenshotJob, { entries, reason }: Types.ScreenshotHandover): Types.CheckedScreenshots {
  const notes: Types.ScreenshotNote[] = reason ? [{ text: reason }] : [];
  const shots: Types.Screenshot[] = [];
  const seen: Set<string> = new Set();
  const texts: Map<string, string> = new Map();

  for (const [index, value] of entries.entries()) {
    const entry: Types.ScreenshotEntry | Types.ScreenshotNote = readEntry(job, value, index);
    if (!isEntry(entry)) {
      notes.push(entry);
      continue;
    }

    const text: string = screenText(texts, entry);
    const key: string = `${text} ${entry.size}`;
    const name: string = shotName(entry);
    if (seen.has(key)) notes.push({ repository: entry.record.repository, text: `${name} is listed more than once` });
    else {
      const shot: Types.Screenshot = readShot(job, entry, text, notes);
      shots.push(shot);
    }

    seen.add(key);
  }

  const checked: Types.CheckedScreenshots = { shots: shots.filter(hasImages), notes };

  return checked;
}

function gitOf({ ctx, env, secrets }: Types.ScreenshotJob, { dir }: Types.RepoRecord, signal: AbortSignal): { git: Types.Git; cwd: string } {
  const { workspace, githubTokenFile: tokenFile, githubHost: host }: Types.RunContext['settings'] = ctx.settings;
  const cwd: string = join(workspace, dir);
  const options: Types.SaveOptions = { cwd, env, tokenFile, host, signal, secrets };
  const git: Types.Git = (...args) => gitTry([...PLAIN_GIT, ...args], options);

  return { git, cwd };
}

async function findPullRequest({ ctx, signal }: Types.ScreenshotJob, { repository, branch }: Types.RepoRecord): Promise<Types.PullRequestHead | undefined> {
  const { githubApiUrl, githubTokenFile }: Types.RunContext['settings'] = ctx.settings;
  const [owner]: string[] = repository.split('/');
  const head: string = encodeURIComponent(`${owner}:${branch}`);
  const list: unknown = await githubGet(githubApiUrl, githubTokenFile, `/repos/${repository}/pulls?head=${head}&state=open&per_page=1`, signal);
  const found: unknown = Array.isArray(list) ? list[0] : undefined;
  if (!isRecord(found) || !isRecord(found.head)) return undefined;

  const pullRequest: Types.PullRequestHead = { number: Number(found.number), sha: String(found.head.sha) };

  return pullRequest;
}

async function assertReady(git: Types.Git, { branch }: Types.RepoRecord): Promise<void> {
  const current: string = await read(git, 'symbolic-ref', '--short', 'HEAD');
  if (current !== branch) throw new Error(`the clone is on ${current}, not on ${branch}`);
  const changes: string = await read(git, 'status', '--porcelain');
  if (changes) throw new Error('the clone has changes that were not committed');
}

// NOTE: the full URL, as the model can edit "origin"
function remoteOf({ ctx }: Types.ScreenshotJob, { repository }: Types.RepoRecord): string {
  const url: string = `${ctx.settings.gitBaseUrl}/${repository}.git`;

  return url;
}

// NOTE: asked with git and not the API, which can show an old head for a moment after a push
async function remoteHead(job: Types.ScreenshotJob, git: Types.Git, record: Types.RepoRecord): Promise<string> {
  const url: string = remoteOf(job, record);
  const listed: string = await read(git, 'ls-remote', url, `refs/heads/${record.branch}`);
  const [sha = '']: string[] = listed.split('\t');

  return sha;
}

// NOTE: the push would take commits the model did not push along, and the run's check would no longer see that
async function assertPushed(job: Types.ScreenshotJob, git: Types.Git, record: Types.RepoRecord, head: string): Promise<void> {
  const remote: string = await remoteHead(job, git, record);
  if (remote !== head) throw new Error('the last commit of the clone is not the last one of its branch on GitHub');
}

// NOTE: each step that must still run when the shared limit is what ran out gets a new one
function finishSignal({ ctx }: Types.ScreenshotJob): AbortSignal {
  const limit: number = Math.ceil(ctx.settings.screenshotsFinishTimeoutSeconds * SECOND_MS);
  const signal: AbortSignal = AbortSignal.timeout(limit);

  return signal;
}

// NOTE: for the last steps a stopped run leaves out; the others leave the clone as the save needs it
function skippableSignal(job: Types.ScreenshotJob): AbortSignal {
  const limit: AbortSignal = finishSignal(job);
  const signal: AbortSignal = AbortSignal.any([limit, job.stop]);

  return signal;
}

function imageName(index: number, stage: Types.ImageStage): string {
  const name: string = `${index + 1}-${stage}.png`;

  return name;
}

function imagesFolder({ settings }: Types.RunContext): string {
  const folder: string = `${COMMIT_DIR}/${settings.runId}`;

  return folder;
}

function writeImages(shots: Types.Screenshot[], folder: string): void {
  mkdirSync(folder, { recursive: true });
  for (const [index, { images }] of shots.entries()) {
    for (const stage of STAGES) {
      const bytes: Buffer | undefined = images[stage];
      const name: string = imageName(index, stage);
      const file: string = join(folder, name);
      if (bytes) writeFileSync(file, bytes);
    }
  }
}

// NOTE: two commits: the first has the images, for the links, and the second has the tree of `before` again. Returns the first one's SHA
async function commitImages({ ctx }: Types.ScreenshotJob, git: Types.Git, cwd: string, shots: Types.Screenshot[], before: string): Promise<string> {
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
async function rollBack(job: Types.ScreenshotJob, record: Types.RepoRecord, before: string): Promise<void> {
  const signal: AbortSignal = finishSignal(job);
  const { git, cwd }: { git: Types.Git; cwd: string } = gitOf(job, record, signal);
  const images: string = imagesFolder(job.ctx);
  const folder: string = join(cwd, images);
  const lock: string = join(cwd, '.git', 'index.lock');
  try {
    // NOTE: a git that was stopped leaves its lock behind
    rmSync(lock, { force: true });
    rmSync(folder, { recursive: true, force: true });
    await read(git, 'reset', '--hard', '--quiet', before);
  } catch (err) {
    const reason: string = reasonOf(err, signal, FINISH_SETTING);
    job.ctx.log(`WARNING: could not take the screenshot commits of ${record.repository} back: ${reason}`);
  }
}

// NOTE: '' when GitHub did not answer, so it is asked again
async function shownHead(job: Types.ScreenshotJob, record: Types.RepoRecord): Promise<string> {
  try {
    const found: Types.PullRequestHead | undefined = await findPullRequest(job, record);
    const head: string = found?.sha ?? '';

    return head;
  } catch (err) {
    const reason: string = messageOf(err);
    job.ctx.log(`WARNING: could not ask GitHub for the head of ${record.repository}'s pull request: ${reason}`);

    return '';
  }
}

// NOTE: the check of the run compares the pull request's head with the clone right after this. Returns why it may not match, or ''
async function waitForHead(job: Types.ScreenshotJob, record: Types.RepoRecord, sha: string): Promise<string> {
  const waiting: Types.ScreenshotJob = { ...job, signal: skippableSignal(job) };
  while (!waiting.signal.aborted) {
    const head: string = await shownHead(waiting, record);
    if (head === sha) return '';
    await setTimeout(HEAD_CHECK_MS);
  }

  const problem: string = `GitHub does not show the pushed commit ${sha} in the pull request of ${record.repository} yet`;

  return problem;
}

// NOTE: a push that was cut off can still have arrived; taking the clone back then would make the run count as not pushed
async function hasArrived(job: Types.ScreenshotJob, record: Types.RepoRecord, head: string): Promise<boolean> {
  const signal: AbortSignal = finishSignal(job);
  const { git }: { git: Types.Git } = gitOf(job, record, signal);
  try {
    const remote: string = await remoteHead(job, git, record);
    const arrived: boolean = remote === head;

    return arrived;
  } catch (err) {
    const reason: string = reasonOf(err, signal, FINISH_SETTING);
    job.ctx.log(`WARNING: could not ask whether the screenshot commits of ${record.repository} arrived: ${reason}`);

    return false;
  }
}

// NOTE: both commits in one push, so the branch's head on GitHub never has the images
async function pushCommits(job: Types.ScreenshotJob, git: Types.Git, record: Types.RepoRecord, head: string): Promise<void> {
  const url: string = remoteOf(job, record);
  try {
    await read(git, 'push', '--quiet', url, `${head}:refs/heads/${record.branch}`);
  } catch (err) {
    const arrived: boolean = await hasArrived(job, record, head);
    if (!arrived) throw err;
  }
}

async function pushImages(job: Types.ScreenshotJob, record: Types.RepoRecord, shots: Types.Screenshot[]): Promise<Types.PushedScreenshots> {
  const { git, cwd }: { git: Types.Git; cwd: string } = gitOf(job, record, job.signal);
  let before: string = '';
  let head: string = '';
  let sha: string = '';
  try {
    await assertReady(git, record);
    const current: string = await read(git, 'rev-parse', 'HEAD');
    await assertPushed(job, git, record, current);
    before = current;
    sha = await commitImages(job, git, cwd, shots, before);
    head = await read(git, 'rev-parse', 'HEAD');
    await pushCommits(job, git, record, head);
  } catch (err) {
    const reason: string = reasonOf(err, job.signal);
    if (before) await rollBack(job, record, before);
    const failed: Types.PushedScreenshots = { sha: '', problem: `the images could not be added to the branch of ${record.repository}: ${reason}` };

    return failed;
  }

  const problem: string = await waitForHead(job, record, head);
  const pushed: Types.PushedScreenshots = { sha, problem };

  return pushed;
}

// NOTE: free text in a pull request: on one line already, and here without Markdown, HTML or one of the two markers
function escaped(text: string): string {
  const plain: string = text.replace(/[\\`*_[\]<>|#!~&]/g, '\\$&').replaceAll('@', NO_MENTION);

  return plain;
}

function pictureCell({ shots, imagesUrl }: Types.ScreenshotSection, shot: Types.Screenshot, stage: Types.ImageStage): string {
  if (!shot.images[stage]) return 'None';
  const alt: string = escaped(`${shot.screen}, ${SIZES[shot.size].word}, ${stage}`);
  const index: number = shots.indexOf(shot);
  const name: string = imageName(index, stage);
  const cell: string = `![${alt}](${imagesUrl}/${name})`;

  return cell;
}

function titleOf({ screen, state }: Types.ScreenshotEntry): string {
  const title: string = state ? `${screen}: ${state}` : screen;

  return title;
}

function pictureTable(input: Types.ScreenshotSection, text: string): string {
  const shots: Types.Screenshot[] = input.shots.filter((shot) => shot.text === text);
  const [title = '']: string[] = shots.map(titleOf);
  const rows: string[] = shots.map((shot) => {
    const cells: string = STAGES.map((stage) => pictureCell(input, shot, stage)).join(' | ');
    const row: string = `| ${SIZES[shot.size].label} | ${cells} |`;

    return row;
  });

  const table: string = [`### ${escaped(title)}`, '| Size | Before | After |', '|---|---|---|', ...rows].join('\n');

  return table;
}

function reasonLine({ shots, imagesUrl, reason }: Types.ScreenshotSection): string {
  const unshown: string = 'The images could not be added to the branch, so they are not shown here. The run\'s report says why.';
  const label: string = hasAny(shots) ? 'Not taken' : 'None were taken';
  const missing: string = reason ? `${label}: ${escaped(reason)}` : '';
  const isUnshown: boolean = hasAny(shots) && !imagesUrl;
  const line: string = [isUnshown ? unshown : '', missing].filter(Boolean).join('\n\n');

  return line;
}

function sectionOf(input: Types.ScreenshotSection): string {
  const all: string[] = input.shots.map(({ text }) => text);
  const texts: string[] = input.imagesUrl ? [...new Set(all)] : [];
  const tables: string[] = texts.map((text) => pictureTable(input, text));
  const intro: string = hasAny(tables) ? '## Screenshots\nTaken with made-up data.' : '## Screenshots';
  const content: string = [intro, ...tables, reasonLine(input)].filter(Boolean).join('\n\n');
  const section: string = `${START_MARK}\n${content}\n${END_MARK}`;

  return section;
}

function isFound(index: number): boolean {
  const found: boolean = index >= 0;

  return found;
}

// NOTE: the last start, so a marker that lost its end never takes the text below it along
function withSection(body: string, section: string): string {
  const start: number = body.lastIndexOf(START_MARK);
  const end: number = body.indexOf(END_MARK, start);
  const isMarked: boolean = isFound(start) && isFound(end);
  const appended: string = body.trim() ? `${body.trimEnd()}\n\n${section}\n` : `${section}\n`;
  const replaced: string = `${body.slice(0, start)}${section}${body.slice(end + END_MARK.length)}`;
  const updated: string = isMarked ? replaced : appended;

  return updated;
}

function isTextOrNull(value: unknown): value is string | null {
  const known: boolean = value === null || typeof value === 'string';

  return known;
}

// NOTE: GitHub has null for an empty text; any other answer would make the update wipe the text people wrote
function descriptionOf(pullRequest: unknown): string {
  const body: unknown = isRecord(pullRequest) ? pullRequest.body : undefined;
  if (!isTextOrNull(body)) throw new Error('GitHub did not return the text of the pull request');
  const description: string = body ?? '';

  return description;
}

async function updateSection({ ctx, signal }: Types.ScreenshotJob, { repository }: Types.RepoRecord, number: number, input: Types.ScreenshotSection): Promise<void> {
  const { githubApiUrl, githubTokenFile }: Types.RunContext['settings'] = ctx.settings;
  const path: string = `/repos/${repository}/pulls/${number}`;
  const found: unknown = await githubGet(githubApiUrl, githubTokenFile, path, signal);
  const current: string = descriptionOf(found);
  const section: string = sectionOf(input);
  const body: string = withSection(current, section);
  await githubPatch(githubApiUrl, githubTokenFile, path, { body }, signal);
}

function isFor(record: Types.RepoRecord): (note: Types.ScreenshotNote) => boolean {
  const matches = ({ repository }: Types.ScreenshotNote): boolean => repository === undefined || repository === record.repository;

  return matches;
}

function textOf({ text }: Types.ScreenshotNote): string {
  return text;
}

// NOTE: shows one repository's screenshots in its pull request; returns why they are not there, or ''
async function publishIn(job: Types.ScreenshotJob, record: Types.RepoRecord, { shots: all, notes }: Types.CheckedScreenshots): Promise<string> {
  const { githubHost }: Types.RunContext['settings'] = job.ctx.settings;
  const { repository }: Types.RepoRecord = record;
  const shots: Types.Screenshot[] = all.filter((shot) => shot.record === record);
  const reasons: string[] = notes.filter(isFor(record)).map(textOf);
  const reason: string = joinReasons(...reasons);
  let problem: string = '';
  // NOTE: the limit of the step that is running, so the reason names the setting that ran out
  let { signal }: Types.ScreenshotJob = job;
  let setting: string | undefined;
  try {
    const pullRequest: Types.PullRequestHead | undefined = await findPullRequest(job, record);
    if (!pullRequest) {
      const homeless: string = hasAny(shots) ? `${repository} has no open pull request to show the screenshots in` : '';

      return homeless;
    }

    const pushed: Types.PushedScreenshots = hasAny(shots) ? await pushImages(job, record, shots) : { sha: '', problem: '' };
    problem = pushed.problem;
    const imagesUrl: string = pushed.sha && `https://${githubHost}/${repository}/raw/${pushed.sha}/${imagesFolder(job.ctx)}`;
    // NOTE: also when the push used up the shared limit, so images that arrived are shown and missing ones are explained
    signal = skippableSignal(job);
    setting = FINISH_SETTING;
    await updateSection({ ...job, signal }, record, pullRequest.number, { shots, imagesUrl, reason });
  } catch (err) {
    const why: string = `the screenshots section of ${repository}'s pull request could not be updated: ${reasonOf(err, signal, setting)}`;
    problem = joinReasons(problem, why);
  }

  return problem;
}

// NOTE: where the screenshots, or the reason why there are none, are shown: the repositories the agent named, else those of the plan's table, else all
function reposToUpdate(ctx: Types.RunContext, { shots, notes }: Types.CheckedScreenshots, planned: string[]): Types.RepoRecord[] {
  const changed: Types.RepoRecord[] = ctx.repos.filter(isWritten);
  const table: string = planned.join('\n').toLowerCase();
  const named: Types.RepoRecord[] = changed.filter(({ repository }) => shots.some((shot) => shot.record.repository === repository) || notes.some((note) => note.repository === repository));
  const inPlan: Types.RepoRecord[] = changed.filter(({ repository }) => table.includes(`| ${repository.toLowerCase()} |`));
  const repos: Types.RepoRecord[] = [named, inPlan, changed].find(hasAny) ?? [];

  return repos;
}

function artifactsOf(shot: Types.Screenshot): Types.RunArtifact[] {
  const artifacts: Types.RunArtifact[] = STAGES.flatMap((stage) => {
    const bytes: Buffer | undefined = shot.images[stage];
    if (!bytes) return [];

    const image: Types.ArtifactImage = { stage, screen: shot.text, size: shot.size };
    const name: string = cut(`Screenshot ${stage}: ${shotName(shot)}`, MAX_NAME);
    const content: string = toDataUrl(bytes);
    const made: Types.RunArtifact[] = [{ type: 'image', name, content, image }];

    return made;
  });

  return artifacts;
}

function hasRoom(pair: Types.RunArtifact[], room: number): boolean {
  const fits: boolean = pair.length <= room;

  return fits;
}

// NOTE: a pair is kept whole, as an after alone would show no comparison
function pickArtifacts(ctx: Types.RunContext, shots: Types.Screenshot[]): Types.PickedScreenshots {
  let room: number = MAX_WITH_SCREENSHOTS - ctx.ticket.artifacts.length;
  const artifacts: Types.RunArtifact[] = [];
  const skipped: string[] = [];
  for (const shot of shots) {
    const pair: Types.RunArtifact[] = artifactsOf(shot);
    if (!hasRoom(pair, room)) {
      const name: string = shotName(shot);
      skipped.push(name);
      continue;
    }

    artifacts.push(...pair);
    room -= pair.length;
  }

  const names: string = skipped.join(', ');
  const reason: string = names && `not saved in forge, as screenshots leave a ticket at most ${MAX_WITH_SCREENSHOTS} artifacts: ${names}`;
  const picked: Types.PickedScreenshots = { artifacts, reason };

  return picked;
}

function imageCount(shots: Types.Screenshot[]): number {
  const count: number = shots.flatMap(({ images }) => Object.keys(images)).length;

  return count;
}

async function publish(job: Types.ScreenshotJob, handover: Types.ScreenshotHandover, planned: string[]): Promise<Types.Screenshots> {
  const { ctx }: Types.ScreenshotJob = job;
  const checked: Types.CheckedScreenshots = checkEntries(job, handover);
  const repos: Types.RepoRecord[] = reposToUpdate(ctx, checked, planned);
  const problems: string[] = [];
  // NOTE: one at a time, as they share the time and a failure of one must not hide in the log of another
  for (const record of repos) {
    const problem: string = await publishIn(job, record, checked);
    problems.push(problem);
  }

  const { artifacts, reason: noRoom }: Types.PickedScreenshots = pickArtifacts(ctx, checked.shots);
  const noted: string[] = checked.notes.map(textOf);
  const said: string = joinReasons(...noted, ...problems, noRoom);
  const reason: string = hideSecrets(job.secrets, said);
  const taken: number = imageCount(checked.shots);
  const summary: Types.ScreenshotSummary = { taken, saved: 0, reason };
  if (reason) ctx.log(`WARNING: screenshots: ${reason}`);
  const published: Types.Screenshots = { artifacts, summary };

  return published;
}

function nothingTaken(ctx: Types.RunContext, reason: string): Types.Screenshots {
  ctx.log(`WARNING: screenshots: ${reason}`);
  const nothing: Types.Screenshots = { artifacts: [], summary: { taken: 0, saved: 0, reason } };

  return nothing;
}

// NOTE: never throws, as missing screenshots must not fail a run: what goes wrong is in the log and in the summary's reason
export async function publishScreenshots(ctx: Types.RunContext, env: NodeJS.ProcessEnv, secrets: readonly string[], stop: AbortSignal = new AbortController().signal): Promise<Types.Screenshots> {
  const limit: number = Math.ceil(ctx.settings.screenshotsTimeoutSeconds * SECOND_MS);
  const signal: AbortSignal = AbortSignal.any([AbortSignal.timeout(limit), stop]);
  const job: Types.ScreenshotJob = { ctx, env, secrets, signal, stop };
  const none: Types.Screenshots = { artifacts: [] };
  try {
    const planned: string[] = plannedChanges(ctx);
    const handover: Types.ScreenshotHandover | undefined = readHandover(job);
    if (!handover && !hasAny(planned)) return none;
    // NOTE: a fix that does not touch the UI takes none, and the ones of the earlier round still count
    if (!handover && isFixRound(ctx)) {
      const skipped: Types.Screenshots = nothingTaken(ctx, 'no new screenshots in this fix round');

      return skipped;
    }

    const given: Types.ScreenshotHandover = handover ?? { entries: [], reason: NO_REASON };
    const published: Types.Screenshots = await publish(job, given, planned);

    return published;
  } catch (err) {
    const said: string = reasonOf(err, job.signal);
    const reason: string = hideSecrets(secrets, said);
    const failed: Types.Screenshots = nothingTaken(ctx, reason);

    return failed;
  }
}

// NOTE: the run's result with the ids of the images forge saved and result.screenshots. An image forge does not save never fails the run
export async function saveScreenshots(settings: Settings, { artifacts, summary }: Types.Screenshots, result: unknown): Promise<unknown> {
  if (!summary || !isRecord(result)) return result;

  const hasForge: boolean = forgeEnabled(settings);
  // NOTE: the output document is printed in the pod's log, which is no place for images
  if (!hasForge && hasAny(artifacts)) log(`${artifacts.length} screenshot(s) are only in the pull request: there is no forge to save them in`);
  const { saved, error }: SavedArtifacts = hasForge ? await saveArtifacts(settings, artifacts) : { saved: [], error: '' };
  if (error) log(`WARNING: forge saved ${saved.length} of ${artifacts.length} screenshots: ${error}`);

  const reason: string = joinReasons(summary.reason, error);
  const screenshots: Types.ScreenshotSummary = { ...summary, saved: saved.length, reason };
  const all: unknown[] = [...artifactsIn(result), ...saved];
  const withImages: unknown = withArtifacts({ ...result, screenshots }, all);

  return withImages;
}

// NOTE: the id git gives a file's content, whatever the file's name
function blobId(content: Buffer): string {
  const id: string = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

  return id;
}

function isImageArtifact({ type }: Types.TicketArtifact): boolean {
  const image: boolean = type === 'image';

  return image;
}

function logUnread({ log: warn }: Types.RunContext, path: string, err: unknown): void {
  const reason: string = messageOf(err);
  warn(`WARNING: could not read ${path} to look for it in the branch: ${reason}`);
}

// NOTE: folder by folder, so one that cannot be read does not hide the others
function filesUnder(ctx: Types.RunContext, folder: string): string[] {
  try {
    const entries: Dirent[] = readdirSync(folder, { withFileTypes: true });
    const files: string[] = entries.flatMap((entry) => {
      const path: string = join(folder, entry.name);
      const inside: string[] = entry.isDirectory() ? filesUnder(ctx, path) : [];
      const found: string[] = entry.isFile() ? [path] : inside;

      return found;
    });

    return files;
  } catch (err) {
    logUnread(ctx, folder, err);

    return [];
  }
}

// NOTE: every file the agent took, listed or not, and the images of the ticket's earlier runs
function screenshotFiles(ctx: Types.RunContext): string[] {
  const { settings, ticket }: Types.RunContext = ctx;
  const folder: string = join(settings.agentOutputDir, IMAGES_DIR);
  const taken: string[] = existsSync(folder) ? filesUnder(ctx, folder) : [];
  const attached: string[] = ticket.artifacts.filter(isImageArtifact).map(({ file }) => join(settings.workspace, file));
  const files: string[] = [...taken, ...attached];

  return files;
}

// NOTE: the ids of the screenshots' contents. Every empty file has the same content, so one in the repository is not a screenshot
function screenshotIds(ctx: Types.RunContext): Set<string> {
  const ids: Set<string> = new Set();
  for (const file of screenshotFiles(ctx)) {
    try {
      const content: Buffer = readFileSync(file);
      const id: string = blobId(content);
      if (content.length) ids.add(id);
    } catch (err) {
      logUnread(ctx, file, err);
    }
  }

  return ids;
}

// NOTE: why a clone's HEAD is not free of screenshot files, or ''; by content too, as the model can commit one anywhere
export async function screenshotProblem(ctx: Types.RunContext, dir: string): Promise<string> {
  const { code, stdout, stderr }: ExecResult = await ctx.git(['ls-tree', '-r', '-z', 'HEAD'], dir);
  if (code) {
    const unknown: string = `could not be checked for screenshot files: ${stderr.trim()}`;

    return unknown;
  }

  const ids: Set<string> = screenshotIds(ctx);
  // NOTE: each line is "<mode> <type> <id>\t<path>"
  const lines: string[] = stdout.split('\0').filter(Boolean);
  const left: string[] = lines.flatMap((line) => {
    const [facts = '', path = '']: string[] = line.split('\t');
    const id: string = facts.split(' ').at(-1) ?? '';
    const isLeft: boolean = path.startsWith(`${COMMIT_DIR}/`) || ids.has(id);
    const found: string[] = isLeft ? [path] : [];

    return found;
  });

  const problem: string = hasAny(left) ? `still has screenshot files in its branch: ${left.join(', ')}` : '';

  return problem;
}
