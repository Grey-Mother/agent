// The safety net for a build that stops: commits what is left in the clones and pushes their branches,
// so the ticket's next build continues from there. It does not depend on the model.
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { gitTry } from './exec.ts';
import type { ExecResult, GitOptions } from './exec.ts';
import type { RepoRecord, RunContext } from './types.ts';

/** The title of the engine's commit. The next build knows unfinished work by it. */
export const UNFINISHED_TITLE: string = 'chore: unfinished work of a build that stopped';

// NOTE: for all repositories together: the save has to fit between the agent's timeout and the pod's limit
const SAVE_TIMEOUT_MS: number = 60_000;
const REASON_MAX: number = 500;
// NOTE: a repository's hooks can fail or take minutes, and a clone's config, which the model can edit, can name commands
const PLAIN_GIT: readonly string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false'];

type Git = (...args: string[]) => Promise<ExecResult>;

function isOk({ code }: ExecResult): boolean {
  const ok: boolean = code === 0;

  return ok;
}

function isWritten({ access }: RepoRecord): boolean {
  const written: boolean = access === 'write';

  return written;
}

function isSame(first: string, second: string): boolean {
  const same: boolean = first === second;

  return same;
}

function reasonOf(err: unknown, signal: AbortSignal): string {
  if (signal.aborted) return `it took longer than ${SAVE_TIMEOUT_MS / 1000}s`;
  const reason: string = err instanceof Error ? err.message : String(err);

  return reason;
}

// NOTE: git's trimmed output; throws with git's own words when it fails
async function read(git: Git, ...args: string[]): Promise<string> {
  const result: ExecResult = await git(...args);
  if (!isOk(result)) {
    const said: string = (result.stderr.trim() || result.stdout.trim()).slice(0, REASON_MAX);

    throw new Error(`git ${args[0]} failed (exit ${result.code}): ${said}`);
  }

  const output: string = result.stdout.trim();

  return output;
}

async function commitLeftovers(ctx: RunContext, { repository, branch }: RepoRecord, git: Git): Promise<void> {
  // NOTE: exits 1 without output on a detached HEAD
  const head: ExecResult = await git('symbolic-ref', '--quiet', '--short', 'HEAD');
  const current: string = head.stdout.trim();
  if (!isSame(current, branch)) {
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
  if (isSame(sha, baseSha)) return;

  // NOTE: the full URL, as the model can edit "origin"
  await read(git, 'push', `${ctx.settings.gitBaseUrl}/${repository}.git`, `${ref}:${ref}`);
  ctx.log(`saved the work of ${repository} on ${branch}`);
}

async function saveRepository(ctx: RunContext, record: RepoRecord, options: GitOptions & { signal: AbortSignal }): Promise<void> {
  const cwd: string = join(ctx.settings.workspace, record.dir);
  const git: Git = (...args) => gitTry([...PLAIN_GIT, ...args], { ...options, cwd });

  try {
    // NOTE: OpenCode is stopped by now, and a git killed with it leaves this file behind
    rmSync(join(cwd, '.git', 'index.lock'), { force: true });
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

/**
 * Saves the work of every repository the run changes on its branch on GitHub, without force.
 * Never throws: a failure is logged, and the run keeps its own error. `env` must not hold the
 * token of an AI plan, as the model can make git run a command.
 */
export async function saveWork(ctx: RunContext, env: NodeJS.ProcessEnv): Promise<void> {
  const { githubTokenFile: tokenFile, githubHost: host }: RunContext['settings'] = ctx.settings;
  const signal: AbortSignal = AbortSignal.timeout(SAVE_TIMEOUT_MS);
  const records: RepoRecord[] = ctx.repos.filter(isWritten);
  const saves: Promise<void>[] = records.map((record) => saveRepository(ctx, record, { env, tokenFile, host, signal }));

  await Promise.all(saves);
}
