#!/usr/bin/env node
// A stand-in for the OpenCode CLI in tests. It does what a model would have done for the
// scenario named in FAKE_OPENCODE_SCENARIO, and prints OpenCode's NDJSON events.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const scenario = process.env.FAKE_OPENCODE_SCENARIO ?? 'ok';
const prompt = process.argv.at(-1) ?? '';
const emit = (event) => console.log(JSON.stringify({ timestamp: Date.now(), sessionID: 's1', ...event }));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

// NOTE: hangs as a model at work does: one step is finished, and the marker file says that the test can stop it
const hang = async () => {
  emit({ type: 'step_finish', part: { reason: 'tool-calls', cost: 0.25, tokens: { input: 1000, output: 200, reasoning: 30, cache: { read: 400, write: 50 } } } });
  if (process.env.FAKE_IGNORE_SIGTERM) process.on('SIGTERM', () => undefined);
  if (process.env.FAKE_HANG_MARKER) writeFileSync(process.env.FAKE_HANG_MARKER, '');
  await new Promise((resolve) => setTimeout(resolve, 60_000));
};

if (process.env.FAKE_OPENCODE_RECORD) {
  writeFileSync(process.env.FAKE_OPENCODE_RECORD, JSON.stringify({ argv: process.argv.slice(2), prompt, cwd: process.cwd(), env: { ...process.env } }));
}

if (process.env.FAKE_OPENCODE_STARTS) appendFileSync(process.env.FAKE_OPENCODE_STARTS, `${JSON.stringify({ argv: process.argv.slice(2), env: { ...process.env } })}\n`);
if (process.env.FAKE_STDERR) console.error(process.env.FAKE_STDERR);
// NOTE: breaks the file the engine sends stderr to, so the engine cannot hide the secrets in it
if (process.env.FAKE_BREAK_LOG) {
  const log = join(process.env.OUT_DIR, 'opencode.log');
  if (process.env.FAKE_BREAK_LOG === 'read-only') chmodSync(log, 0o444);
  else rmSync(log);
  if (process.env.FAKE_BREAK_LOG === 'folder') mkdirSync(log);
}
// NOTE: a process that outlives OpenCode and keeps its stdout or its stderr, as a local MCP server can
if (process.env.FAKE_PIPE_LEFTOVER) spawn('sleep', [process.env.FAKE_PIPE_LEFTOVER], { stdio: ['ignore', 'inherit', 'ignore'], detached: true }).unref();
if (process.env.FAKE_LEFTOVER) spawn('sleep', [process.env.FAKE_LEFTOVER], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }).unref();
// NOTE: git runs the command named here on `git status`, with the environment it was given
if (process.env.FAKE_GIT_HOOK) git('orders', 'config', 'core.fsmonitor', process.env.FAKE_GIT_HOOK);

emit({ type: 'step_start', part: {} });
emit({ type: 'tool_use', part: { tool: 'shell', state: { input: { command: 'ls' } } } });
// For a run with MCP servers: one call of an MCP tool, and what OpenCode's own log says about a server.
if (process.env.FAKE_MCP_TOOL) emit({ type: 'tool_use', part: { tool: process.env.FAKE_MCP_TOOL, state: { status: 'completed', input: {} } } });
if (process.env.FAKE_OPENCODE_LOG) {
  const logDir = join(process.env.HOME, '.local', 'share', 'opencode', 'log');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, 'opencode.log'), process.env.FAKE_OPENCODE_LOG);
}

// NOTE: OpenCode runs the model's command as <shell> -c <command>, with its own environment
if (process.env.FAKE_COMMAND) {
  const { shell = '/bin/bash' } = JSON.parse(readFileSync(process.env.OPENCODE_CONFIG, 'utf8'));
  const { stdout, status } = spawnSync(shell, ['-c', process.env.FAKE_COMMAND], { encoding: 'utf8' });
  emit({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command: process.env.FAKE_COMMAND }, output: stdout, metadata: { exit: status } } } });
}

if (process.env.FAKE_PLAN_ERROR) {
  mkdirSync('_output', { recursive: true });
  writeFileSync('_output/plan.md', '## Goal\nAdd an ord');
  writeFileSync('_output/plan.json', process.env.FAKE_PLAN_JSON);
  emit({ type: 'error', error: { type: 'provider.unknown', message: process.env.FAKE_PLAN_ERROR } });
  process.exit(1);
}

switch (scenario) {
  case 'plan':
    mkdirSync('_output', { recursive: true });
    writeFileSync('_output/plan.md', '## Goal\nAdd an order status endpoint.\n');
    writeFileSync('_output/plan.json', process.env.FAKE_PLAN_JSON);
    break;
  case 'busy':
    // A plan run that says what it does, with a call that works, one that fails and a command that does. FAKE_SAID is in every text.
    emit({ type: 'text', part: { text: `Reading the code first. ${process.env.FAKE_SAID}` } });
    emit({ type: 'tool_use', part: { tool: 'read', state: { status: 'completed', input: { path: `${process.cwd()}/orders/app.ts` }, output: 'CONTENT-OF-A-FILE' } } });
    emit({ type: 'tool_use', part: { tool: 'edit', state: { status: 'error', input: { path: 'orders/app.ts', oldString: 'CONTENT-OF-A-FILE' }, error: `no match in CONTENT-OF-A-FILE ${process.env.FAKE_SAID}` } } });
    emit({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command: `npm test -- ${process.env.FAKE_SAID}` }, output: 'OUTPUT-OF-A-COMMAND', metadata: { metadata: { exit: 1 } } } } });
    emit({ type: 'step_finish', part: { reason: 'tool-calls' } });
    mkdirSync('_output', { recursive: true });
    writeFileSync('_output/plan.md', '## Goal\nAdd an order status endpoint.\n');
    writeFileSync('_output/plan.json', process.env.FAKE_PLAN_JSON);
    break;
  case 'plan-cut-short':
    // The plan is half written when the model fails.
    mkdirSync('_output', { recursive: true });
    writeFileSync('_output/plan.md', '## Goal\nAdd an ord');
    writeFileSync('_output/plan.json', process.env.FAKE_PLAN_JSON);
    emit({ type: 'error', error: { message: 'model overloaded' } });
    process.exit(1);
    break;
  case 'code':
  case 'code-unpushed':
  case 'code-fake-remote':
    writeFileSync('orders/status.txt', 'new endpoint\n');
    git('orders', 'add', '-A');
    git('orders', 'commit', '-m', 'Add order status');
    if (scenario === 'code') git('orders', 'push', '-u', 'origin', process.env.FAKE_BRANCH);
    if (scenario === 'code-fake-remote') {
      // Nothing reaches the real repository: "origin" now names a repository of the model's own.
      git('.', 'init', '--quiet', '--bare', 'fake-remote.git');
      git('orders', 'remote', 'set-url', 'origin', `${process.cwd()}/fake-remote.git`);
      git('orders', 'push', '--quiet', 'origin', process.env.FAKE_BRANCH);
    }
    break;
  case 'code-status-only':
    git('orders', 'commit', '--allow-empty', '-m', 'chore: check results, round 1');
    break;
  case 'code-hang':
    // Stopped in the middle: a commit, a changed and a new file that are not committed, and the lock of a git that was killed.
    writeFileSync('orders/status.txt', 'new endpoint\n');
    git('orders', 'add', '-A');
    git('orders', 'commit', '-m', 'Add order status');
    writeFileSync('orders/status.txt', 'new endpoint, changed\n');
    writeFileSync('orders/new.txt', 'not added yet\n');
    writeFileSync('orders/.git/index.lock', '');
    await hang();
    break;
  case 'review':
    mkdirSync('_output', { recursive: true });
    // The repository's field is `repo` in forge's reviewer prompt and `repository` in the image's own.
    writeFileSync('_output/review.json', JSON.stringify({ reviews: [{ [process.env.FAKE_REVIEW_FIELD ?? 'repo']: 'acme/orders', verdict: 'request_changes', summary: 'Missing a test.' }] }));
    break;
  case 'error':
    emit({ type: 'error', error: { message: 'model overloaded' } });
    process.exit(1);
    break;
  case 'no-final-message':
    // The agent said what it does between its steps, and then stopped without a last word.
    emit({ type: 'text', part: { text: 'Reading the code first.' } });
    emit({ type: 'step_finish', part: { reason: 'tool-calls' } });
    emit({ type: 'step_finish', part: { reason: 'stop' } });
    process.exit(0);
    break;
  case 'hang':
    await hang();
    break;
}

emit({ type: 'step_finish', part: { cost: 0.25, tokens: { input: 1000, output: 200, reasoning: 30, cache: { read: 400, write: 50 } } } });
emit({ type: 'text', part: { text: 'All done.\nSecond line.' } });
emit({ type: 'step_finish', part: { cost: 0.05, tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } } });
