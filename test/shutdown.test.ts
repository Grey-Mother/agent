import { EXIT_AFTER_MS, SAVE_AFTER_STOP_MS, TERMINATED } from '../src/engine/settings.ts';
import type { Answer, MockServer, Recorded, Sandbox, StartedRun } from './helpers.ts';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { OutputDocument, RunContext } from '../src/engine/types.ts';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { childEnv, runOpenCode } from '../src/engine/opencode.ts';
import { Shutdown, Terminated } from '../src/engine/shutdown.ts';
import { reportTerminated } from '../src/engine/forge-api.ts';
import type { OpenCodeRun } from '../src/engine/opencode.ts';
import type { Settings } from '../src/engine/settings.ts';
import { run as runAgent } from '../src/engine/run.ts';
import { saveWork } from '../src/engine/save-work.ts';
import { prepare } from '../src/engine/prepare.ts';
import { getEventListeners } from 'events';
import * as Helpers from './helpers.ts';
import assert from 'assert/strict';
import { join } from 'path';

describe('Shutdown', () => {
  const isTerminated = (err: unknown): boolean => err instanceof Terminated && err.message === TERMINATED;
  const done: Promise<string> = Promise.resolve('done');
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
    const result: string = await shutdown.race(done);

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
    const raced: Promise<string> = shutdown.race(done);

    await assert.rejects(raced, isTerminated);
  });

  test('race passes on the error of the work', async () => {
    const broken: Error = new Error('forge is down');
    const work: Promise<never> = Promise.reject(broken);
    const raced: Promise<never> = shutdown.race(work);

    await assert.rejects(raced, broken);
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
    const broken: Error = new Error('forge is down');
    const work: Promise<never> = Promise.reject(broken);
    await shutdown.race(done);
    const raced: Promise<never> = shutdown.race(work);
    await assert.rejects(raced, broken);
    const listeners: unknown[] = getEventListeners(shutdown.signal, 'abort');

    assert.deepEqual(listeners, []);
  });
});

describe('a signal some time after the stop', () => {
  let shutdown: Shutdown;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    shutdown = new Shutdown();
  });

  afterEach(() => {
    mock.timers.reset();
  });

  test('without a stop it never aborts', () => {
    const signal: AbortSignal = shutdown.signalAfter(1_000);
    mock.timers.tick(5_000);

    assert.equal(signal.aborted, false);
  });

  for (const { name, isFirst } of [
    { name: 'asked for after the stop, it counts from now', isFirst: false },
    { name: 'asked for before the stop, it counts from the stop', isFirst: true },
  ]) {
    test(name, () => {
      let signal: AbortSignal | undefined = isFirst ? shutdown.signalAfter(1_000) : undefined;
      if (isFirst) mock.timers.tick(5_000);
      shutdown.request();
      if (!isFirst) mock.timers.tick(5_000);
      signal ??= shutdown.signalAfter(1_000);
      mock.timers.tick(999);
      const early: boolean = signal.aborted;
      mock.timers.tick(1);

      assert.equal(early, false);
      assert.equal(signal.aborted, true);
      assert.ok(signal.reason instanceof Terminated);
    });
  }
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
  const isEveryProcess = (target: number): boolean => target === EVERY_PROCESS;
  // NOTE: far below the 20 s for which the leftover process holds the output
  const isPrompt = (seconds: number): boolean => seconds < 10;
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

  function start(fake: Record<string, string> = {}, limit: Partial<Settings> = {}): Promise<OpenCodeRun> {
    const settings: Settings = { ...box.settings(), ...limit };
    const env: NodeJS.ProcessEnv = { ...childEnv(settings, '', ''), FAKE_OPENCODE_SCENARIO: 'hang', FAKE_HANG_MARKER: marker, FAKE_OPENCODE_STARTS: starts, ...fake };
    const run: Promise<OpenCodeRun> = runOpenCode(settings, { model: 'test-model' }, 'Do it.', env, [], '', [], () => undefined, shutdown.signal);

    return run;
  }

  test('a run that has to stop already does not start it', async () => {
    shutdown.request();
    const run: Promise<OpenCodeRun> = start();

    await assert.rejects(run, { message: TERMINATED });
    const started: boolean = existsSync(starts);
    assert.equal(started, false);
  });

  test('a process that holds its output open does not keep the usage from the report', async () => {
    const run: Promise<OpenCodeRun> = start({ FAKE_PIPE_LEFTOVER: '20' });
    await Helpers.waitForFile(marker);
    shutdown.request();
    const stopped: number = performance.now();
    mock.timers.tick(32_000);
    const { usage, timedOut }: OpenCodeRun = await run;
    const seconds: number = (performance.now() - stopped) / 1000;
    const prompt: boolean = isPrompt(seconds);

    assert.ok(prompt, `it waited ${seconds} s for the process that holds the output`);
    assert.deepEqual([usage.steps, usage.cost, timedOut], [1, 0.25, false]);
  });

  test('a stop after the timeout does not start the time until SIGKILL again', async () => {
    const run: Promise<OpenCodeRun> = start({ FAKE_IGNORE_SIGTERM: '1' }, { timeoutSeconds: 60 });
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
      mock.method(process, 'kill', (target: number, signal: NodeJS.Signals) => (isEveryProcess(target) ? all.push(signal) : kill(target, signal)));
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

  for (const { code, warnings } of [
    { code: 'ESRCH', warnings: [] },
    { code: 'EPERM', warnings: ['WARNING: could not end what OpenCode left running, which can still push: kill EPERM'] },
  ]) {
    test(`when ending what is left fails with ${code}, the run still goes on`, async () => {
      const kill: typeof process.kill = process.kill.bind(process);
      const refused: Error = Object.assign(new Error(`kill ${code}`), { code });
      mock.method(process, 'kill', (target: number, signal: NodeJS.Signals) => {
        if (isEveryProcess(target)) throw refused;
        kill(target, signal);

        return true;
      });

      const real: number = process.pid;
      const run: Promise<OpenCodeRun> = start();
      await Helpers.waitForFile(marker);
      Object.defineProperty(process, 'pid', { value: 1, configurable: true, writable: true });
      let log: string;
      try {
        log = await Helpers.captureLog(async () => {
          shutdown.request();
          await run;
        });
      } finally {
        Object.defineProperty(process, 'pid', { value: real, configurable: true, writable: true });
      }

      const logged: string[] = log.match(/WARNING: .*/g) ?? [];
      assert.deepEqual(logged, warnings);
    });
  }
});

describe('the limit of the save', () => {
  let box: Sandbox;

  beforeEach(() => {
    box = Helpers.sandbox('code', { SAVE_TIMEOUT: '20' });
  });

  afterEach(() => {
    mock.restoreAll();
    rmSync(box.dir, { recursive: true, force: true });
  });

  test('without a stop it is SAVE_TIMEOUT, as for a timeout', async () => {
    const limits: number[] = [];
    mock.method(AbortSignal, 'timeout', (ms: number) => {
      limits.push(ms);
      const { signal }: AbortController = new AbortController();

      return signal;
    });

    const settings: Settings = box.settings();
    const ctx: Pick<RunContext, 'settings' | 'repos'> = { settings, repos: [] };
    await saveWork(ctx as RunContext, {}, []);

    assert.deepEqual(limits, [20_000]);
  });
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

  // NOTE: the 5 s of the one attempt, and some room
  const isPrompt = (seconds: number): boolean => seconds < 8;

  let box: Sandbox;
  let forge: MockServer;
  let answer: Answer;

  beforeEach(async () => {
    forge = await Helpers.mockServer(() => answer);
    box = Helpers.sandbox('code', { FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID });
  });

  afterEach(async () => {
    await forge.close();
    rmSync(box.dir, { recursive: true, force: true });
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
      const settings: Settings = box.settings();
      const start: number = performance.now();
      const log: string = await Helpers.captureLog(() => reportTerminated(settings, DOCUMENT));
      const seconds: number = (performance.now() - start) / 1000;
      const prompt: boolean = isPrompt(seconds);
      const sent: Partial<Recorded>[] = forge.requests.map(({ method, path, body }) => ({ method, path, body }));

      assert.deepEqual(sent, [{ method: 'PATCH', path: RUN_PATH, body: DOCUMENT }]);
      if (warning) assert.match(log, warning);
      else assert.doesNotMatch(log, /WARNING/);
      assert.ok(prompt, `it took ${seconds} s`);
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
  const isArtifactSave = ({ method, path }: Recorded): boolean => method === 'POST' && path.endsWith('/artifacts');
  const isPushed = (pushes: number): boolean => pushes > 0;
  // NOTE: the first push is the model's, the second one that of the images
  const isImagePush = (pushes: number): boolean => pushes === 2;
  const isReported = (sent: unknown[]): boolean => sent.length > 0;
  const isReportedTwice = (sent: unknown[]): boolean => sent.length > 1;
  const isFound = (index: number): boolean => index >= 0;
  const isAfterKill = (seconds: number): boolean => seconds >= 29 && seconds < 60;
  const isReview = (type: string): boolean => type === 'review';
  // NOTE: far below what the request in question may take, so only the stop can have ended it
  const isPrompt = (seconds: number): boolean => seconds < 8;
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
  let forgeAnswer: (request: Recorded) => Answer | undefined;
  let instructions: Record<string, unknown>;

  function forgeRoute(request: Recorded): Answer | undefined {
    if (request.path.endsWith('/instructions')) return { body: instructions };
    const instead: Answer | undefined = forgeAnswer(request);
    if (instead) return instead;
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
    forgeAnswer = () => undefined;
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
    const pullRequests: unknown[] = isReview(type) ? [PULL_REQUEST] : [];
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

  // NOTE: the exit code, and the seconds from SIGTERM until the exit
  async function stopAndTime(run: StartedRun): Promise<{ code: number | null; seconds: number }> {
    const stopped: number = performance.now();
    run.stop();
    const code: number | null = await run.ended;
    const seconds: number = (performance.now() - stopped) / 1000;

    return { code, seconds };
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

  function reports(): Recorded['body'][] {
    const bodies: Recorded['body'][] = forge.requests.filter(Helpers.isReport).map(({ body }) => body);

    return bodies;
  }

  function statuses(): string[] {
    const sent: string[] = reports().map(({ status }) => status);

    return sent;
  }

  function assertSaved(...expected: string[]): void {
    const titles: string[] = savedTitles();
    assert.deepEqual(titles, expected);
  }

  function assertStatuses(...expected: string[]): void {
    const sent: string[] = statuses();
    assert.deepEqual(sent, expected);
  }

  function assertError(): void {
    const last: Recorded['body'] = reports().at(-1);
    assert.equal(last.error, TERMINATED);
  }

  function assertNoBranch(): void {
    const names: string[] = branches();
    assert.deepEqual(names, ['main']);
  }

  function assertNeverStarted(): void {
    const started: boolean = existsSync(starts);
    assert.equal(started, false);
  }

  function assertPushes(pushes: () => number, expected: number): void {
    const count: number = pushes();
    assert.equal(count, expected);
  }

  // NOTE: logged by each save that runs, also by one that finds nothing new to push
  function assertSavedOnce(log: string): void {
    const lines: string[] = log.match(/saved the work of acme\/orders/g) ?? [];
    assert.deepEqual(lines, ['saved the work of acme/orders']);
  }

  function assertPrompt(seconds: number): void {
    const prompt: boolean = isPrompt(seconds);
    assert.ok(prompt, `it took ${seconds} s`);
  }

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
    const messageFile: string = join(box.dir, 'termination-log');
    const message: string = readFileSync(messageFile, 'utf8');
    const { length: startCount }: string[] = readFileSync(starts, 'utf8').trim().split('\n');

    assert.equal(code, 1);
    assertSaved(UNFINISHED, 'Add order status');
    assertStatuses('running', 'failed');
    assertTerminated('code', USAGE);
    assert.deepEqual(github.requests, []);
    assert.equal(startCount, 1);
    assert.equal(message, 'agent failed: terminated');
  });

  test('a second and a third SIGTERM during the save start no second save and no second report', async () => {
    await prepareRun('code');
    const pushes: () => number = countPushes('sleep 1');
    const run: StartedRun = start('code-hang');
    await Helpers.waitForFile(marker);
    run.stop();
    await Helpers.waitFor('the push', () => isPushed(pushes()));
    run.stop();
    run.stop();
    const code: number | null = await run.ended;
    const log: string = run.log();

    assert.equal(code, 1);
    assertPushes(pushes, 1);
    assertSavedOnce(log);
    assertSaved(UNFINISHED, 'Add order status');
    assertStatuses('running', 'failed');
  });

  for (const { name, scenario, isBefore } of [
    { name: 'a save after the stop', scenario: 'code-hang', isBefore: true },
    { name: 'a save that was already running at the stop', scenario: 'code-unpushed', isBefore: false },
  ]) {
    test(`${name} ends after its 60 seconds, whatever SAVE_TIMEOUT is, and the report is still sent`, async () => {
      await prepareRun('code', { SAVE_TIMEOUT: '300' });
      const pushes: () => number = countPushes('exec sleep 5 > /dev/null 2>&1');
      const env: Record<string, string> = { FAKE_OPENCODE_SCENARIO: scenario, FAKE_HANG_MARKER: marker, FAKE_BRANCH: BRANCH };
      const settings: Settings = box.settings();
      const before: NodeJS.ProcessEnv = { ...process.env };
      Object.assign(process.env, box.env, env, { OPENCODE_CONFIG: join(box.dir, 'etc-opencode', 'opencode.json') });
      const shutdown: Shutdown = new Shutdown();
      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const log: string = await Helpers.captureLog(async () => {
          const running: Promise<OutputDocument> = runAgent(settings, shutdown);
          const ended: Promise<void> = assert.rejects(running, { message: TERMINATED });
          if (isBefore) await Helpers.waitForFile(marker);
          if (isBefore) shutdown.request();
          await Helpers.waitFor('the push', () => isPushed(pushes()));
          shutdown.request();
          mock.timers.tick(SAVE_AFTER_STOP_MS);
          await ended;
        });

        assert.match(log, /WARNING: could not push the unfinished work of acme\/orders: the time a stopped run has to save it ran out/);
        assertStatuses('running', 'failed');
        assertError();
      } finally {
        mock.timers.reset();
        process.env = before;
      }
    });
  }

  // NOTE: slow on purpose, and the only one: it waits the real 30 s until SIGKILL
  test('an OpenCode that ignores SIGTERM is killed, and the work is saved in time', async () => {
    await prepareRun('code');
    const run: StartedRun = start('code-hang', { FAKE_IGNORE_SIGTERM: '1' });
    await Helpers.waitForFile(marker);
    const { code, seconds }: { code: number | null; seconds: number } = await stopAndTime(run);

    assert.equal(code, 1);
    assert.ok(isAfterKill(seconds), `it took ${seconds} s`);
    assertSaved(UNFINISHED, 'Add order status');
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
    assertNoBranch();
    assertTerminated('code', USAGE);
  });

  test('during the check of the result: the work is saved once', async () => {
    await prepareRun('code');
    const pushes: () => number = countPushes('');
    githubAnswer = (request) => (isPulls(request) ? { status: Helpers.NO_ANSWER } : undefined);
    const run: StartedRun = start('code-unpushed');
    await Helpers.waitFor('the check', () => github.requests.some(isPulls));
    const { code, seconds }: { code: number | null; seconds: number } = await stopAndTime(run);
    const log: string = run.log();

    assert.equal(code, 1);
    assertPrompt(seconds);
    assertSavedOnce(log);
    assert.doesNotMatch(log, /besides being stopped/);
    assertPushes(pushes, 1);
    assertSaved('Add order status');
    assertStatuses('running', 'failed');
    assertError();
    assert.equal(reports().at(-1).usage.steps, 2);
  });

  test('while the work of a failed OpenCode is saved: the log says why it had failed', async () => {
    await prepareRun('code');
    const pushes: () => number = countPushes('sleep 1');
    const run: StartedRun = start('code', { FAKE_COMMAND: 'echo half > orders/half.txt', FAKE_PLAN_ERROR: `model overloaded for ${box.env.LLM_API_KEY}` });
    await Helpers.waitFor('the push', () => isPushed(pushes()));
    run.stop();
    const code: number | null = await run.ended;
    const log: string = run.log();
    const causes: string[] = log.match(/WARNING: besides being stopped, .*/g) ?? [];

    assert.equal(code, 1);
    assert.deepEqual(causes, ['WARNING: besides being stopped, the run failed: opencode exited with code 1: model overloaded for [token]']);
    assertSavedOnce(log);
    assertStatuses('running', 'failed');
    assertError();
  });

  // NOTE: what GitHub shows for the build's pull request, whose head is `sha`
  function openPull(sha: string): Answer {
    const answer: Answer = { body: [{ number: 12, html_url: PULL_REQUEST.url, state: 'open', draft: true, merged_at: null, head: { ref: BRANCH, sha } }] };

    return answer;
  }

  // NOTE: a build whose model also hands over one screenshot
  function startWithScreenshot(): StartedRun {
    const folder: string = join(box.dir, 'handover', 'screenshots');
    mkdirSync(folder, { recursive: true });
    const image: Buffer = Helpers.testPng(1440, 'after');
    writeFileSync(join(folder, 'after.png'), image);
    const shot: Record<string, unknown> = { repository: 'acme/orders', screen: 'Orders', state: 'one order', size: 'desktop', before: null, after: 'after.png' };
    const handover: string = JSON.stringify({ reason: '', screenshots: [shot] });
    writeFileSync(join(box.dir, 'handover', 'screenshots.json'), handover);
    const run: StartedRun = start('code', { FAKE_COMMAND: `mkdir -p _output && cp -R ${box.dir}/handover/. _output/` });

    return run;
  }

  function branchHead(): string {
    const sha: string = Helpers.gitIn(box, REMOTE, 'rev-parse', BRANCH);

    return sha;
  }

  test('during the screenshots: publishing stops, and nothing is pushed after the save', async () => {
    await prepareRun('code');
    const pushes: () => number = countPushes(`[ "$(wc -l < ${join(box.dir, 'pushes')})" -ne 2 ] || sleep 3`);
    githubAnswer = (request) => (isPulls(request) ? openPull(branchHead()) : undefined);
    const run: StartedRun = startWithScreenshot();
    await Helpers.waitFor('the push of the images', () => isImagePush(pushes()));
    run.stop();
    const code: number | null = await run.ended;
    const log: string = run.log();
    const published: number = log.indexOf('WARNING: screenshots: the images could not be added to the branch of acme/orders: the run was told to stop');
    const saved: number = log.indexOf('saved the work of acme/orders');
    const others: Recorded[] = github.requests.filter((request) => !isPulls(request));

    assert.equal(code, 1);
    assert.ok(isFound(published) && published < saved, log);
    assertPushes(pushes, 2);
    assert.deepEqual(others, []);
    assertStatuses('running', 'failed');
    assertError();
  });

  test('while GitHub does not show the pushed images yet: the run does not wait for it', async () => {
    await prepareRun('code');
    let shown: string = '';
    let asked: boolean = false;
    const pushes: () => number = countPushes('');
    githubAnswer = (request) => {
      if (!isPulls(request)) return undefined;
      shown ||= branchHead();
      asked ||= isImagePush(pushes());
      const answer: Answer = openPull(shown);

      return answer;
    };

    const run: StartedRun = startWithScreenshot();
    await Helpers.waitFor('the wait for GitHub', () => asked);
    const { code, seconds }: { code: number | null; seconds: number } = await stopAndTime(run);

    assert.equal(code, 1);
    assertPrompt(seconds);
    assertStatuses('running', 'failed');
    assertError();
  });

  for (const { type } of [{ type: 'plan' }, { type: 'review' }]) {
    test(`a ${type} saves nothing and sends one failed report with its usage`, async () => {
      await prepareRun(type);
      const pushes: () => number = countPushes('');
      const run: StartedRun = start('hang');
      const code: number | null = await stopHanging(run);
      const sent: string[] = forge.requests.map(({ method, body }) => `${method} ${body.status}`);

      assert.equal(code, 1);
      assertPushes(pushes, 0);
      assertNoBranch();
      assert.deepEqual(sent, ['PATCH running', 'PATCH failed']);
      assertTerminated(type, USAGE);
    });
  }

  test('while forge has not answered the save of the plan: the report names no result', async () => {
    await prepareRun('plan');
    forgeAnswer = (request) => (isArtifactSave(request) ? { status: Helpers.NO_ANSWER } : undefined);
    const run: StartedRun = start('plan');
    await Helpers.waitFor('the save of the plan', () => forge.requests.some(isArtifactSave));
    const { code, seconds }: { code: number | null; seconds: number } = await stopAndTime(run);

    assert.equal(code, 1);
    assertPrompt(seconds);
    assertStatuses('running', 'failed');
    assertError();
    assert.equal('result' in reports().at(-1), false);
  });

  for (const { name, code: codeName, path } of [
    { name: 'the token of the AI plan', code: 'RUN_CODE', path: '/ai-credentials/claude' },
    { name: 'the MCP servers', code: 'MCP_CODE', path: '/mcp-servers' },
  ]) {
    test(`while forge has not answered for ${name}: OpenCode never starts`, async () => {
      const isAsked = (request: Recorded): boolean => request.path.endsWith(path);
      await prepareRun('plan', { [codeName]: 'a'.repeat(64) });
      forgeAnswer = (request) => (isAsked(request) ? { status: Helpers.NO_ANSWER } : undefined);
      const run: StartedRun = start('hang');
      await Helpers.waitFor(name, () => forge.requests.some(isAsked));
      const { code, seconds }: { code: number | null; seconds: number } = await stopAndTime(run);

      assert.equal(code, 1);
      assertPrompt(seconds);
      assertNeverStarted();
      assertStatuses('failed');
      assertTerminated('plan', undefined);
    });
  }

  test('while forge has not answered the first report: OpenCode never starts', async () => {
    await prepareRun('plan');
    reportAnswer = (request) => (isRunning(request) ? { status: Helpers.NO_ANSWER } : undefined);
    const run: StartedRun = start('hang');
    await Helpers.waitFor('the running report', () => isReported(reports()));
    run.stop();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assertNeverStarted();
    assertStatuses('running', 'failed');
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
    assertNeverStarted();
    assertStatuses('failed');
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
    await Helpers.waitFor('the last report', () => isReportedTwice(reports()));
    run.stop();
    await Helpers.waitFor('the signal', () => run.log().includes('SIGTERM: stopping the run'));
    release();
    const code: number | null = await run.ended;

    assert.equal(code, 1);
    assertStatuses('running', 'succeeded');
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
    assertStatuses('running', 'succeeded');
  });
});
