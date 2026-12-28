// NOTE: the safety net for a build that stops: it does not depend on the model, and the ticket's next build continues from what it pushed
import type { ExecResult, GitOptions } from './exec.ts';
import type { Git, RepoRecord, RunContext } from './types.ts';
import { gitTry } from './exec.ts';
import { join } from 'path';
import { rmSync } from 'fs';

// NOTE: the next build knows unfinished work by this title
export const UNFINISHED_TITLE: string = 'chore: unfinished work of a build that stopped';

const REASON_MAX: number = 500;
// NOTE: a repository's hooks can fail or take minutes, and a clone's config, which the model can edit, can name commands
const PLAIN_GIT: readonly string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false'];

function isOk({ code }: ExecResult): boolean {
  const ok: boolean = code === 0;

  return ok;
}

function isWritten({ access }: RepoRecord): boolean {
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
  const reason: string = signal.aborted ? `the time to save it (SAVE_TIMEOUT) ran out: ${said}` : said;

  return reason;
}

function failureOf(command: string, { code, stdout, stderr }: ExecResult): Error {
  const said: string = (stderr.trim() || stdout.trim()).slice(0, REASON_MAX);
  const failure: Error = new Error(`git ${command} failed (exit ${code}): ${said}`);

  return failure;
}

async function read(git: Git, command: string, ...args: string[]): Promise<string> {
  const result: ExecResult = await git(command, ...args);
  if (!isOk(result)) throw failureOf(command, result);
  const output: string = result.stdout.trim();

  return output;
}

async function commitLeftovers(ctx: RunContext, { repository, branch }: RepoRecord, git: Git): Promise<void> {
  // NOTE: exits 1 without output on a detached HEAD
  const head: ExecResult = await git('symbolic-ref', '--quiet', '--short', 'HEAD');
  if (isBroken(head)) throw failureOf('symbolic-ref', head);
  const current: string = head.stdout.trim();
  if (current !== branch) {
    ctx.log(`WARNING: the clone of ${repository} is not on ${branch}, so its uncommitted changes, and commits that are not on ${branch}, are not saved`);

    return;
  }

  const changes: string = await read(git, 'status', '--porcelain');
  if (!changes) return;

  await read(git, 'add', '-A');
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

async function saveRepository(ctx: RunContext, record: RepoRecord, options: GitOptions & { signal: AbortSignal }): Promise<void> {
  const cwd: string = join(ctx.settings.workspace, record.dir);
  const lock: string = join(cwd, '.git', 'index.lock');
  const git: Git = (...args) => gitTry([...PLAIN_GIT, ...args], { ...options, cwd });

  try {
    // NOTE: OpenCode is stopped by now, and a git killed with it leaves this file behind
    rmSync(lock, { force: true });
    await commitLeftovers(ctx, record, git);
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
export async function saveWork(ctx: RunContext, env: NodeJS.ProcessEnv): Promise<void> {
  const { githubTokenFile: tokenFile, githubHost: host, saveTimeoutSeconds }: RunContext['settings'] = ctx.settings;
  const limit: number = Math.ceil(saveTimeoutSeconds * 1000);
  const signal: AbortSignal = AbortSignal.timeout(limit);
  const records: RepoRecord[] = ctx.repos.filter(isWritten);
  const saves: Promise<void>[] = records.map((record) => saveRepository(ctx, record, { env, tokenFile, host, signal }));

  await Promise.all(saves);
}
