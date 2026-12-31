import type { Answer, MockServer, Recorded, Sandbox, StartedRun } from './helpers.ts';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { Shutdown, TERMINATED, Terminated } from '../src/engine/shutdown.ts';
import type { OutputDocument, RunContext } from '../src/engine/types.ts';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { childEnv, runOpenCode } from '../src/engine/opencode.ts';
import { reportTerminated } from '../src/engine/forge-api.ts';
import type { OpenCodeRun } from '../src/engine/opencode.ts';
import type { Settings } from '../src/engine/settings.ts';
import { saveWork } from '../src/engine/save-work.ts';
import { prepare } from '../src/engine/prepare.ts';
import { getEventListeners } from 'events';
import * as Helpers from './helpers.ts';
import assert from 'assert/strict';
import { join } from 'path';

describe('Shutdown', () => {
  const EXIT_AFTER_MS: number = 98_000;
  const isTerminated = (err: unknown): boolean => err instanceof Terminated && err.message === TERMINATED;
  let exits: unknown[];
  let shutdown: Shutdown;

  beforeEach(() => {
    exits = [];
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(process, 'exit', (code: unknown) => exits.push(code));
    shutdown = new Shutdown();
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  test('before a request nothing is stopped', async () => {
    const result: string = await shutdown.race(Promise.resolve('done'));

    assert.equal(result, 'done');
    assert.equal(shutdown.requested, false);
    assert.doesNotThrow(() => shutdown.check());
  });

  test('a request aborts the signal, and check throws', () => {
    shutdown.request();

    assert.equal(shutdown.requested, true);
    assert.equal(shutdown.signal.aborted, true);
    assert.throws(() => shutdown.check(), isTerminated);
  });

  test('a second request does nothing: one log line, and the exit timer does not start again', async () => {
    const log: string = await Helpers.captureLog(async () => {
      shutdown.request();
      mock.timers.tick(EXIT_AFTER_MS - 1);
      shutdown.request();
    });

    assert.equal(log.match(/SIGTERM: stopping the run/g)?.length, 1);
    assert.deepEqual(exits, []);
    mock.timers.tick(1);
    assert.deepEqual(exits, [1]);
    mock.timers.tick(EXIT_AFTER_MS);
    assert.deepEqual(exits, [1]);
  });

  test('race rejects as soon as the run has to stop, whatever the work does', async () => {
    const work: Promise<never> = new Promise(() => undefined);
    const raced: Promise<never> = shutdown.race(work);
    shutdown.request();

    await assert.rejects(raced, isTerminated);
  });

  test('race rejects at once after a request, even for work that is done', async () => {
    shutdown.request();

    await assert.rejects(shutdown.race(Promise.resolve('done')), isTerminated);
  });

  test('race passes on the error of the work', async () => {
    const broken: Error = new Error('forge is down');

    await assert.rejects(shutdown.race(Promise.reject(broken)), broken);
  });

  test('work that fails after it was left behind is not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): number => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    let failLate: () => void = () => undefined;
    const work: Promise<never> = new Promise((_resolve, reject) => {
      failLate = () => reject(new Error('too late'));
    });

    const raced: Promise<never> = shutdown.race(work);
    shutdown.request();
    await assert.rejects(raced, isTerminated);
    failLate();
    await new Promise((resolve) => setImmediate(resolve));
    process.off('unhandledRejection', onUnhandled);

    assert.deepEqual(unhandled, []);
  });

  test('race leaves no listener on the signal', async () => {
    await shutdown.race(Promise.resolve('done'));
    await assert.rejects(shutdown.race(Promise.reject(new Error('no'))));

    assert.equal(getEventListeners(shutdown.signal, 'abort').length, 0);
  });
});

describe('the time a pod gets to end', () => {
  // NOTE: the template's text, as rendering it needs helm
  test('the Job template gives it 120 seconds, more than the forced exit needs', () => {
    const file: URL = new URL('../chart/agent/templates/_job.tpl', import.meta.url);
    const template: string = readFileSync(file, 'utf8');

    assert.match(template, /^ {6}restartPolicy: Never\n(?: {6}#.*\n)* {6}terminationGracePeriodSeconds: 120$/m);
  });
});

describe('stopping OpenCode', () => {
  const EVERY_PROCESS: number = -1;
  let box: Sandbox;
  let marker: string;
  let starts: string;
  let shutdown: Shutdown;

  beforeEach(() => {
    box = Helpers.sandbox('plan');
    marker = join(box.dir, 'hangs');
    starts = join(box.dir, 'starts');
    shutdown = new Shutdown();
    // NOTE: also keeps the exit timer of Shutdown from ending the tests
    mock.timers.enable({ apis: ['setTimeout'] });
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    rmSync(box.dir, { recursive: true, force: true });
  });

  function start(fake: Record<string, string> = {}): Promise<OpenCodeRun> {
    const settings: Settings = box.settings();
    const env: NodeJS.ProcessEnv = { ...childEnv(settings, '', ''), FAKE_OPENCODE_SCENARIO: 'hang', FAKE_HANG_MARKER: marker, FAKE_OPENCODE_STARTS: starts, ...fake };
    const run: Promise<OpenCodeRun> = runOpenCode(settings, { model: 'test-model' }, 'Do it.', env, [], '', [], () => undefined, shutdown.signal);

    return run;
  }

  test('a run that has to stop already does not start it', async () => {
    shutdown.request();

    await assert.rejects(start(), Terminated);
    assert.equal(existsSync(starts), false);
  });

  test('a process that holds its output open does not keep the usage from the report', async () => {
    const run: Promise<OpenCodeRun> = start({ FAKE_PIPE_LEFTOVER: '20' });
    await Helpers.waitForFile(marker);
    shutdown.request();
    const stopped: number = performance.now();
    mock.timers.tick(32_000);
    const { usage, timedOut }: OpenCodeRun = await run;
    const seconds: number = (performance.now() - stopped) / 1000;

    assert.ok(seconds < 10, `it waited ${seconds} s for the process that holds the output`);
    assert.deepEqual([usage.steps, usage.cost, timedOut], [1, 0.25, false]);
  });

  test('a stop after the timeout does not start the time until SIGKILL again', async () => {
    box.env.AGENT_TIMEOUT = '60';
    const run: Promise<OpenCodeRun> = start({ FAKE_IGNORE_SIGTERM: '1' });
    await Helpers.waitForFile(marker);
    mock.timers.tick(60_000);
    mock.timers.tick(29_000);
    shutdown.request();
    mock.timers.tick(1_000);
    const { exitCode, timedOut }: OpenCodeRun = await run;

    assert.deepEqual([exitCode, timedOut], [137, true]);
  });

  for (const { name, pid, killed } of [
    { name: 'as the container\'s main process it ends every process that is left', pid: 1, killed: ['SIGKILL'] },
    { name: 'as any other process it leaves the others alone', pid: process.pid, killed: [] },
  ]) {
    test(name, async () => {
      const kill: typeof process.kill = process.kill.bind(process);
      const all: unknown[] = [];
      // NOTE: mocked before the pid is, so the test never really signals every process
      mock.method(process, 'kill', (target: number, signal: NodeJS.Signals) => (target === EVERY_PROCESS ? all.push(signal) : kill(target, signal)));
      const real: number = process.pid;
      const run: Promise<OpenCodeRun> = start();
      await Helpers.waitForFile(marker);
      Object.defineProperty(process, 'pid', { value: pid, configurable: true, writable: true });
      try {
        shutdown.request();
        await run;
      } finally {
        Object.defineProperty(process, 'pid', { value: real, configurable: true, writable: true });
      }

      assert.deepEqual(all, killed);
    });
  }
});

describe('the limit of the save', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  for (const { name, own, max, limit } of [
    { name: 'SAVE_TIMEOUT above the maximum: the maximum wins', own: '300', max: 60, limit: 60_000 },
    { name: 'SAVE_TIMEOUT below the maximum: SAVE_TIMEOUT wins', own: '20', max: 60, limit: 20_000 },
    { name: 'no maximum: SAVE_TIMEOUT, as for a timeout', own: '300', max: undefined, limit: 300_000 },
  ]) {
    test(name, async () => {
      const settings: Settings = Helpers.sandbox('code', { SAVE_TIMEOUT: own }).settings();
      const limits: number[] = [];
      mock.method(AbortSignal, 'timeout', (ms: number) => {
        limits.push(ms);

        return new AbortController().signal;
      });
      const ctx: Pick<RunContext, 'settings' | 'repos'> = { settings, repos: [] };
      await saveWork(ctx as RunContext, {}, [], max);

      assert.deepEqual(limits, [limit]);
    });
  }
});

describe('the report of a stopped run', () => {
  const RUN_PATH: string = `/v1/tickets/${Helpers.TICKET_ID}/runs/${Helpers.RUN_IDS.code}`;
  const DOCUMENT: OutputDocument = {
    version: 1,
    run_id: Helpers.RUN_IDS.code ?? '',
    ticket_id: Helpers.TICKET_ID,
    agent_type: 'code',
    status: 'failed',
    error: TERMINATED,
    task: 'Do it.',
    summary: '',
    started_at: '2026-12-08T10:15:00.000Z',
    finished_at: '2026-12-08T10:25:00.000Z',
  };

  let forge: MockServer;
  let answer: Answer;

  beforeEach(async () => {
    forge = await Helpers.mockServer(() => answer);
  });

  afterEach(async () => {
    await forge.close();
  });

  for (const { name, given, warning } of [
    { name: 'forge takes it', given: { body: {} }, warning: null },
    { name: 'forge answers 500', given: { status: 500 }, warning: /WARNING: forge did not take the last report of this run: .*HTTP 500/ },
    { name: 'forge answers 409', given: { status: 409 }, warning: /WARNING: forge did not take the last report of this run: .*409/ },
    { name: 'forge closes the connection', given: { status: Helpers.DROPPED }, warning: /WARNING: forge did not take the last report of this run: / },
    { name: 'forge does not answer', given: { status: Helpers.NO_ANSWER }, warning: /WARNING: forge did not take the last report of this run: .*timeout/ },
  ]) {
    test(`one request and no error when ${name}`, async () => {
      answer = given;
      const settings: Settings = Helpers.sandbox('code', { FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID }).settings();
      const start: number = performance.now();
      const log: string = await Helpers.captureLog(() => reportTerminated(settings, DOCUMENT));
      const seconds: number = (performance.now() - start) / 1000;

      assert.deepEqual(forge.requests.map(({ method, path, body }) => ({ method, path, body })), [{ method: 'PATCH', path: RUN_PATH, body: DOCUMENT }]);
      if (warning) assert.match(log, warning);
      else assert.doesNotMatch(log, /WARNING/);
      assert.ok(seconds < 8, `it took ${seconds} s`);
    });
  }
});

describe('a run that gets SIGTERM', () => {
  const TASK: string = 'Add an order status endpoint.';
  const BRANCH: string = `agent/${Helpers.TICKET_ID}`;
  const REMOTE: string = 'remotes/acme/orders.git';
  const UNFINISHED: string = 'chore: unfinished work of a build that stopped';
  const PLAN_JSON: string = JSON.stringify({ title: 'Order status', repositories: ['acme/orders'], risk: { level: 'R1', reason: 'One endpoint.' } });
  const USAGE: Record<string, unknown> = { model: 'test-model', steps: 1, input_tokens: 1000, output_tokens: 200, reasoning_tokens: 30, cache_read_tokens: 400, cache_write_tokens: 50, cost: 0.25, errors: 0 };
  const PULL_REQUEST: Record<string, unknown> = { repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' };
  const CATALOG_ENTRY: Record<string, unknown> = { full_name: 'acme/orders', description: null, language: null, topics: [], default_branch: 'main', archived: false, pushed_at: null };
  const isPulls = ({ path }: Recorded): boolean => path.startsWith('/repos/acme/orders/pulls?');
  const isRunning = ({ body }: Recorded): boolean => body.status === 'running';
  const isModels = ({ path }: Recorded): boolean => path === '/v1/models';

  let forge: MockServer;
  let github: MockServer;
  let llm: MockServer;
  let box: Sandbox;
  let marker: string;
  let starts: string;
  // NOTE: what a server answers instead of its usual answer
  let githubAnswer: (request: Recorded) => Answer | undefined;
  let reportAnswer: (request: Recorded) => Answer | undefined;
  let modelsAnswer: Answer | undefined;
  let instructions: Record<string, unknown>;

  function forgeRoute(request: Recorded): Answer | undefined {
    if (request.path.endsWith('/instructions')) return { body: instructions };
    if (!Helpers.isReport(request)) return Helpers.artifactRoutes(request);
    const answer: Answer = reportAnswer(request) ?? Helpers.forgeReportAnswer(request);

    return answer;
  }

  function githubRoute(request: Recorded): Answer | undefined {
    const pull: Answer = { body: { state: 'open', merged: false, body: '', base: { ref: 'main' }, head: { sha: 'x' } } };
    const usual: Record<string, Answer> = { '/repos/acme/orders/pulls/12': pull, '/repos/acme/orders/pulls': { body: [] }, '/installation/repositories': { body: { repositories: [CATALOG_ENTRY] } } };
    const [path = '']: string[] = request.path.split('?');
    const answer: Answer | undefined = githubAnswer(request) ?? usual[path];

    return answer;
  }

  beforeEach(async () => {
    githubAnswer = () => undefined;
    reportAnswer = () => undefined;
    modelsAnswer = undefined;
    forge = await Helpers.mockServer(forgeRoute);
    github = await Helpers.mockServer(Helpers.githubAppRoutes, githubRoute);
    llm = await Helpers.mockServer((request) => (isModels(request) ? modelsAnswer : undefined), Helpers.llmRoutes);
  });

  afterEach(async () => {
    await Promise.all([forge.close(), github.close(), llm.close()]);
    rmSync(box.dir, { recursive: true, force: true });
  });

  // NOTE: up to the point where the agent container starts
  async function prepareRun(type: string, extra: Record<string, string> = {}): Promise<void> {
    box = Helpers.sandbox(type, { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1`, FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID, ...extra });
    marker = join(box.dir, 'hangs');
    starts = join(box.dir, 'starts');
    Helpers.createRemote(box, 'orders');
    Helpers.createPullRequestRef(box, 'orders', 12);
    writeFileSync(join(box.dir, 'input', 'task'), TASK);
    const pullRequests: unknown[] = type === 'review' ? [PULL_REQUEST] : [];
    instructions = Helpers.forgeInstructions(TASK, { repositories: ['acme/orders'], pull_requests: pullRequests });
    const settings: Settings = box.settings();
    await prepare(settings);
    github.requests.length = 0;
    forge.requests.length = 0;
  }

  function start(scenario: string, fake: Record<string, string> = {}): StartedRun {
    const started: StartedRun = Helpers.startRun(box, { FAKE_OPENCODE_SCENARIO: scenario, FAKE_HANG_MARKER: marker, FAKE_OPENCODE_STARTS: starts, FAKE_BRANCH: BRANCH, FAKE_PLAN_JSON: PLAN_JSON, ...fake });

    return started;
  }

  async function stopHanging(run: StartedRun): Promise<number | null> {
    await Helpers.waitForFile(marker);
    run.stop();
    const code: number | null = await run.ended;

    return code;
  }

  // NOTE: the remote stands in for GitHub; the hook notes each push before it runs `script`
  function countPushes(script: string): () => number {
    const file: string = join(box.dir, 'pushes');
    writeFileSync(file, '');
    writeFileSync(join(box.dir, REMOTE, 'hooks', 'pre-receive'), `#!/bin/sh\necho push >> ${file}\n${script}\n`, { mode: 0o755 });
    const pushes = (): number => readFileSync(file, 'utf8').split('\n').length - 1;

    return pushes;
  }

  function branches(): string[] {
    const names: string[] = Helpers.gitIn(box, REMOTE, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

    return names;
  }

  function savedTitles(): string[] {
    const titles: string[] = Helpers.gitIn(box, REMOTE, 'log', '--format=%s', `main..${BRANCH}`).split('\n');

    return titles;
  }

  const reports = (): Recorded['body'][] => forge.requests.filter(Helpers.isReport).map(({ body }) => body);
  const statuses = (): string[] => reports().map(({ status }) => status);

  function assertTerminated(type: string, usage: Record<string, unknown> | undefined, summary: string = ''): void {
    const { started_at, finished_at, ...rest }: Recorded['body'] = reports().at(-1);
    const expected: Record<string, unknown> = { version: 1, run_id: Helpers.RUN_IDS[type], ticket_id: Helpers.TICKET_ID, agent_type: type, status: 'failed', error: TERMINATED, task: TASK, summary, ...(usage && { usage }) };

    assert.ok(started_at <= finished_at);
    assert.deepEqual(rest, expected);
  }

  test('a build saves its unfinished work and sends one failed report with its usage', async () => {
    await prepareRun('code');
    const run: StartedRun = start('code-hang');
    const code: number | null = await stopHanging(run);

    assert.equal(code, 1);
    assert.deepEqual(savedTitles(), [UNFINISHED, 'Add order status']);
    assert.deepEqual(statuses(), ['running', 'failed']);
    assertTerminated('code', USAGE);
    assert.deepEqual(github.requests, []);
    assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 1);
    assert.equal(readFileSync(join(box.dir, 'termination-log'), 'utf8'), 'agent failed: terminated');
  });

  test('a second and a third SIGTERM during the save start no second save and no second report', async () => {
    await prepareRun('code');
    const pushes: () => number = countPushes('sleep 1');
    const run: StartedRun = start('code-hang');
    await Helpers.waitForFile(marker);
    run.stop();
    await Helpers.waitFor('the push', () => pushes() > 0);
    run.stop();
    run.stop();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assert.equal(pushes(), 1);
    assert.deepEqual(savedTitles(), [UNFINISHED, 'Add order status']);
    assert.deepEqual(statuses(), ['running', 'failed']);
  });

  // NOTE: slow on purpose, and the only one: it waits the real 30 s until SIGKILL
  test('an OpenCode that ignores SIGTERM is killed, and the work is saved in time', async () => {
    await prepareRun('code');
    const run: StartedRun = start('code-hang', { FAKE_IGNORE_SIGTERM: '1' });
    await Helpers.waitForFile(marker);
    const stopped: number = performance.now();
    const code: number | null = await stopHanging(run);
    const seconds: number = (performance.now() - stopped) / 1000;

    assert.equal(code, 1);
    assert.ok(seconds >= 29 && seconds < 60, `it took ${seconds} s`);
    assert.deepEqual(savedTitles(), [UNFINISHED, 'Add order status']);
    assertTerminated('code', USAGE);
  });

  test('a push GitHub refuses is a warning, and the report is still sent', async () => {
    await prepareRun('code');
    countPushes('echo "no" >&2; exit 1');
    const run: StartedRun = start('code-hang');
    const code: number | null = await stopHanging(run);
    const log: string = run.log();

    assert.equal(code, 1);
    assert.match(log, /WARNING: could not push the unfinished work of acme\/orders/);
    assert.deepEqual(branches(), ['main']);
    assertTerminated('code', USAGE);
  });

  test('during the check of the result: the work is saved once', async () => {
    await prepareRun('code');
    const pushes: () => number = countPushes('');
    githubAnswer = (request) => (isPulls(request) ? { status: Helpers.NO_ANSWER } : undefined);
    const run: StartedRun = start('code-unpushed');
    await Helpers.waitFor('the check', () => github.requests.some(isPulls));
    run.stop();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assert.equal(pushes(), 1);
    assert.deepEqual(savedTitles(), ['Add order status']);
    assert.deepEqual(statuses(), ['running', 'failed']);
    assert.equal(reports().at(-1).error, TERMINATED);
    assert.equal(reports().at(-1).usage.steps, 2);
  });

  test('during the screenshots: publishing stops, and nothing is pushed after the save', async () => {
    await prepareRun('code');
    // NOTE: the first push is the model's, the second one that of the images
    const pushes: () => number = countPushes(`[ "$(wc -l < ${join(box.dir, 'pushes')})" -ne 2 ] || sleep 3`);
    const sha = (): string => Helpers.gitIn(box, REMOTE, 'rev-parse', BRANCH);
    githubAnswer = (request) => (isPulls(request) ? { body: [{ number: 12, html_url: PULL_REQUEST.url, state: 'open', draft: true, merged_at: null, head: { ref: BRANCH, sha: sha() } }] } : undefined);
    const folder: string = join(box.dir, 'handover', 'screenshots');
    mkdirSync(folder, { recursive: true });
    const image: Buffer = Helpers.testPng(1440, 'after');
    writeFileSync(join(folder, 'after.png'), image);
    const shot: Record<string, unknown> = { repository: 'acme/orders', screen: 'Orders', state: 'one order', size: 'desktop', before: null, after: 'after.png' };
    const handover: string = JSON.stringify({ reason: '', screenshots: [shot] });
    writeFileSync(join(box.dir, 'handover', 'screenshots.json'), handover);
    const run: StartedRun = start('code', { FAKE_COMMAND: `mkdir -p _output && cp -R ${box.dir}/handover/. _output/` });
    await Helpers.waitFor('the push of the images', () => pushes() === 2);
    run.stop();
    const code: number | null = await run.ended;
    const log: string = run.log();
    const published: number = log.indexOf('WARNING: screenshots: the images could not be added to the branch of acme/orders: the run was told to stop');
    const saved: number = log.indexOf('saved the work of acme/orders');

    assert.equal(code, 1);
    assert.ok(published >= 0 && published < saved, log);
    assert.equal(pushes(), 2);
    assert.deepEqual(github.requests.filter((request) => !isPulls(request)), []);
    assert.deepEqual(statuses(), ['running', 'failed']);
    assert.equal(reports().at(-1).error, TERMINATED);
  });

  for (const type of ['plan', 'review']) {
    test(`a ${type} saves nothing and sends one failed report with its usage`, async () => {
      await prepareRun(type);
      const pushes: () => number = countPushes('');
      const run: StartedRun = start('hang');
      const code: number | null = await stopHanging(run);

      assert.equal(code, 1);
      assert.equal(pushes(), 0);
      assert.deepEqual(branches(), ['main']);
      assert.deepEqual(forge.requests.map(({ method, body }) => `${method} ${body.status}`), ['PATCH running', 'PATCH failed']);
      assertTerminated(type, USAGE);
    });
  }

  test('while forge has not answered the first report: OpenCode never starts', async () => {
    await prepareRun('plan');
    reportAnswer = (request) => (isRunning(request) ? { status: Helpers.NO_ANSWER } : undefined);
    const run: StartedRun = start('hang');
    await Helpers.waitFor('the running report', () => reports().length > 0);
    run.stop();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assert.equal(existsSync(starts), false);
    assert.deepEqual(statuses(), ['running', 'failed']);
    assertTerminated('plan', undefined);
  });

  test('while the gateway has not answered the model check: OpenCode never starts', async () => {
    await prepareRun('plan');
    modelsAnswer = { status: Helpers.NO_ANSWER };
    const run: StartedRun = start('hang');
    await Helpers.waitFor('the model check', () => llm.requests.some(isModels));
    run.stop();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assert.equal(existsSync(starts), false);
    assert.deepEqual(statuses(), ['failed']);
    assertTerminated('plan', undefined);
  });

  test('while the normal last report waits for its answer: no second report', async () => {
    await prepareRun('plan');
    let release: () => void = () => undefined;
    const released: Promise<void> = new Promise((resolve) => {
      release = resolve;
    });

    reportAnswer = (request) => (isRunning(request) ? undefined : { ...Helpers.forgeReportAnswer(request), after: released });
    const run: StartedRun = start('plan');
    await Helpers.waitFor('the last report', () => reports().length > 1);
    run.stop();
    await Helpers.waitFor('the signal', () => run.log().includes('SIGTERM: stopping the run'));
    release();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assert.deepEqual(statuses(), ['running', 'succeeded']);
  });

  test('without forge: no request, and the output document is in the log', async () => {
    await prepareRun('plan', { FORGE_API_URL: '', TICKET_ID: '' });
    const run: StartedRun = start('hang');
    const code: number | null = await stopHanging(run);
    const log: string = run.log();

    assert.equal(code, 1);
    assert.deepEqual(forge.requests, []);
    assert.match(log, /"status": "failed",\n\s*"error": "terminated"/);
  });

  test('a run that is not stopped still ends with 0', async () => {
    await prepareRun('plan');
    const run: StartedRun = start('plan');
    const code: number | null = await run.ended;

    assert.equal(code, 0);
    assert.deepEqual(statuses(), ['running', 'succeeded']);
  });
});
