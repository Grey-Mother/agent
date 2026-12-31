// NOTE: the safety net for a build that stops: it does not depend on the model, and the ticket's next build continues from what it pushed
import { GIT_REASON_MAX, PLAIN_GIT, UNFINISHED_TITLE } from './settings.ts';
import type { Git, RepoRecord, RunContext, SaveOptions } from './types.ts';
import { lstat, readFile, readlink } from 'fs/promises';
import type { ExecResult } from './exec.ts';
import { isStopped } from './shutdown.ts';
import { hasSecret } from './ai-plan.ts';
import { gitTry } from './exec.ts';
import type { Stats } from 'fs';
import { rmSync } from 'fs';
import { join } from 'path';

function isOk({ code }: ExecResult): boolean {
  const ok: boolean = code === 0;

  return ok;
}

export function isWritten({ access }: RepoRecord): boolean {
  const written: boolean = access === 'write';

  return written;
}

// NOTE: exit code 1 of a git command that asks something is its "no"; above it, git itself failed
function isBroken({ code }: ExecResult): boolean {
  const broken: boolean = code > 1;

  return broken;
}

function reasonOf(err: unknown, signal: AbortSignal): string {
  const said: string = err instanceof Error ? err.message : String(err);
  if (isStopped(signal)) return `the time a stopped run has to save it ran out: ${said}`;
  const reason: string = signal.aborted ? `the time to save it (SAVE_TIMEOUT) ran out: ${said}` : said;

  return reason;
}

function failureOf(command: string, { code, stdout, stderr }: ExecResult): Error {
  const said: string = (stderr.trim() || stdout.trim()).slice(0, GIT_REASON_MAX);
  const failure: Error = new Error(`git ${command} failed (exit ${code}): ${said}`);

  return failure;
}

export async function read(git: Git, command: string, ...args: string[]): Promise<string> {
  const result: ExecResult = await git(command, ...args);
  if (!isOk(result)) throw failureOf(command, result);
  const output: string = result.stdout.trim();

  return output;
}

// NOTE: committed as they are, the conflict markers would look like a finished merge to the next build
async function abortConflicts(ctx: RunContext, repository: string, git: Git): Promise<void> {
  const unmerged: string = await read(git, 'ls-files', '-u');
  if (!unmerged) return;

  await read(git, 'merge', '--abort');
  ctx.log(`WARNING: a merge in ${repository} still had conflicts, so it was aborted. The merge, and what was staged during it, is not saved: the next build has to merge again`);
}

// NOTE: a link is saved as the path it points to, and a folder in git's list is a nested repository, saved as a commit id
async function contentOf(file: string, signal: AbortSignal): Promise<Buffer> {
  const empty: Buffer = Buffer.alloc(0);
  const stats: Stats = await lstat(file);
  if (stats.isDirectory()) return empty;
  const content: Buffer = stats.isSymbolicLink() ? await readlink(file, 'buffer') : await readFile(file, { signal });

  return content;
}

async function filesWithSecrets(files: string[], { cwd, signal, secrets }: SaveOptions): Promise<string[]> {
  const found: string[] = [];
  // NOTE: one at a time, so a large folder is not in memory at once
  for (const name of files) {
    const file: string = join(cwd, name);
    const content: Buffer = await contentOf(file, signal);
    if (hasSecret(secrets, content)) found.push(name);
  }

  return found;
}

function hasFiles(files: string[]): boolean {
  const some: boolean = files.length > 0;

  return some;
}

// NOTE: a merge without some of its files would still count as finished, and what they lack would never be merged again
async function assertNoMerge(git: Git, names: string): Promise<void> {
  const merge: ExecResult = await git('rev-parse', '--quiet', '--verify', 'MERGE_HEAD');
  if (isBroken(merge)) throw failureOf('rev-parse', merge);
  if (isOk(merge)) throw new Error(`a merge is not committed yet, and these files hold a secret of this run: ${names}`);
}

// NOTE: takes the files that hold a secret the engine knows out of the commit, and returns their names; they stay in the clone
async function leaveOutSecrets(ctx: RunContext, repository: string, git: Git, options: SaveOptions): Promise<string[]> {
  const staged: ExecResult = await git('diff', '--cached', '--name-only', '--no-renames', '--diff-filter=d', '-z');
  if (!isOk(staged)) throw failureOf('diff', staged);
  const files: string[] = staged.stdout.split('\0').filter(Boolean);
  const found: string[] = await filesWithSecrets(files, options);
  if (!hasFiles(found)) return found;

  const names: string = found.join(', ');
  await assertNoMerge(git, names);
  await read(git, '--literal-pathspecs', 'reset', '--quiet', '--', ...found);
  ctx.log(`WARNING: not saved from ${repository}, as they hold a secret of this run: ${names}`);

  return found;
}

async function commitLeftovers(ctx: RunContext, { repository, branch }: RepoRecord, git: Git, options: SaveOptions): Promise<void> {
  // NOTE: exits 1 without output on a detached HEAD
  const head: ExecResult = await git('symbolic-ref', '--quiet', '--short', 'HEAD');
  if (isBroken(head)) throw failureOf('symbolic-ref', head);
  const current: string = head.stdout.trim();
  if (current !== branch) {
    ctx.log(`WARNING: the clone of ${repository} is not on ${branch}, so its uncommitted changes, and commits that are not on ${branch}, are not saved`);

    return;
  }

  await abortConflicts(ctx, repository, git);
  const changes: string = await read(git, 'status', '--porcelain');
  if (!changes) return;

  await read(git, 'add', '-A');
  const leftOut: string[] = await leaveOutSecrets(ctx, repository, git, options);
  const staged: ExecResult = await git('diff', '--cached', '--quiet');
  const onlySecrets: boolean = hasFiles(leftOut) && isOk(staged);
  if (onlySecrets) return;

  await read(git, 'commit', '--quiet', '-m', UNFINISHED_TITLE, '-m', `Run ${ctx.settings.runId} stopped before it finished. The engine saved what was not committed.`);
}

async function pushBranch(ctx: RunContext, { repository, branch, baseSha }: RepoRecord, git: Git): Promise<void> {
  const ref: string = `refs/heads/${branch}`;
  const sha: string = await read(git, 'rev-parse', '--verify', ref);
  // NOTE: nothing to save, and an empty branch must not appear on GitHub
  if (sha === baseSha) return;

  // NOTE: the full URL, as the model can edit "origin"
  await read(git, 'push', `${ctx.settings.gitBaseUrl}/${repository}.git`, `${ref}:${ref}`);
  ctx.log(`saved the work of ${repository} on ${branch}`);
}

async function saveRepository(ctx: RunContext, record: RepoRecord, options: SaveOptions): Promise<void> {
  const lock: string = join(options.cwd, '.git', 'index.lock');
  const git: Git = (...args) => gitTry([...PLAIN_GIT, ...args], options);

  try {
    // NOTE: OpenCode is stopped by now, and a git killed with it leaves this file behind
    rmSync(lock, { force: true });
    await commitLeftovers(ctx, record, git, options);
  } catch (err) {
    const reason: string = reasonOf(err, options.signal);

    ctx.log(`WARNING: could not commit the unfinished work of ${record.repository}: ${reason}`);
  }

  try {
    await pushBranch(ctx, record, git);
  } catch (err) {
    const reason: string = reasonOf(err, options.signal);

    ctx.log(`WARNING: could not push the unfinished work of ${record.repository}: ${reason}`);
  }
}

// NOTE: never throws, so the run keeps its own error; `env` must not hold the token of an AI plan, as the model can make git run a command
export async function saveWork(ctx: RunContext, env: NodeJS.ProcessEnv, secrets: readonly string[], stop: AbortSignal = new AbortController().signal): Promise<void> {
  const { githubTokenFile: tokenFile, githubHost: host, saveTimeoutSeconds }: RunContext['settings'] = ctx.settings;
  const limit: number = Math.ceil(saveTimeoutSeconds * 1000);
  const timeout: AbortSignal = AbortSignal.timeout(limit);
  const signal: AbortSignal = AbortSignal.any([timeout, stop]);
  const records: RepoRecord[] = ctx.repos.filter(isWritten);
  const saves: Promise<void>[] = records.map((record) => {
    const cwd: string = join(ctx.settings.workspace, record.dir);
    const save: Promise<void> = saveRepository(ctx, record, { cwd, env, tokenFile, host, signal, secrets });

    return save;
  });

  await Promise.all(saves);
}
