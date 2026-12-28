// Running git and other commands.
import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { fail } from './log.ts';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Stops the command when it aborts; exec then rejects. */
  signal?: AbortSignal;
}

/** Runs a command without a shell and collects its output. Never throws on a non-zero exit. Rejects when it cannot start or `signal` aborts. */
export function exec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn(command, args, { cwd: options.cwd, env: options.env, signal: options.signal, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (err) => {
      // NOTE: a process the stopped command started can hold these open, which would keep the container from ending
      child.stdout.destroy();
      child.stderr.destroy();
      reject(err);
    });

    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * A git credential helper that answers only for https://<host> and reads the token from a file
 * each time. The token is never written to .git/config or into a remote URL.
 */
export function credentialHelper(host: string, tokenFile: string): string {
  if (/['\\]/.test(host) || /['\\]/.test(tokenFile)) fail('GitHub host and token path must not contain quotes or backslashes');
  return (
    `!f() { [ "$1" = get ] || exit 0; p=; h=; ` +
    `while IFS='=' read -r k v; do case "$k" in protocol) p="$v";; host) h="$v";; esac; done; ` +
    `[ "$p" = https ] && [ "$h" = '${host}' ] || exit 0; ` +
    `echo username=x-access-token; echo "password=$(cat '${tokenFile}')"; }; f`
  );
}

export interface GitOptions extends ExecOptions {
  /** Use this token file for https://<host>, for this one command. */
  tokenFile?: string;
  host?: string;
}

/** Runs git and returns its result. */
export function gitTry(args: string[], options: GitOptions = {}): Promise<ExecResult> {
  const prefix =
    options.tokenFile && options.host
      ? ['-c', 'credential.helper=', '-c', `credential.helper=${credentialHelper(options.host, options.tokenFile)}`]
      : [];
  return exec('git', [...prefix, ...args], { cwd: options.cwd, env: { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: '0' }, signal: options.signal });
}

/** Runs git and returns trimmed stdout. Fails the run when git fails. */
export async function git(args: string[], options: GitOptions = {}): Promise<string> {
  const result = await gitTry(args, options);
  if (result.code !== 0) fail(`git ${args[0]} failed (exit ${result.code}): ${result.stderr.trim().slice(0, 500)}`);
  return result.stdout.trim();
}
