import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { Shutdown, TERMINATED, Terminated } from '../src/engine/shutdown.ts';
import { getEventListeners } from 'events';
import * as Helpers from './helpers.ts';
import assert from 'assert/strict';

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
