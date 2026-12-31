import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { Shutdown, TERMINATED, Terminated } from '../src/engine/shutdown.ts';
import type { OutputDocument, RunContext } from '../src/engine/types.ts';
import { childEnv, runOpenCode } from '../src/engine/opencode.ts';
import type { Answer, MockServer, Sandbox } from './helpers.ts';
import { reportTerminated } from '../src/engine/forge-api.ts';
import type { OpenCodeRun } from '../src/engine/opencode.ts';
import { existsSync, rmSync } from 'fs';
import type { Settings } from '../src/engine/settings.ts';
import { saveWork } from '../src/engine/save-work.ts';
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
