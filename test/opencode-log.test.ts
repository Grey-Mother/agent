import { artifactRoutes, captureLog, filesWith, forgeReportAnswer, isReport, llmRoutes, mockServer, runFake, sandbox } from './helpers.ts';
import type { Answer, Ended, MockServer, Recorded, Sandbox } from './helpers.ts';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { OutputDocument } from '../src/engine/types.ts';
import { RUN_IDS, TICKET_ID } from './helpers.ts';
import { existsSync, writeFileSync } from 'fs';
import { run } from '../src/engine/run.ts';
import assert from 'assert/strict';
import { join } from 'path';

describe('OpenCode\'s log when its secrets cannot be hidden', () => {
  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const KEY: string = 'sk-virtual';
  const WARNING: RegExp = /^\[agent\] warning: could not hide secrets in .*$/gm;
  // NOTE: root can write to a read-only file, so nothing breaks for it
  const isRoot = (): boolean => process.getuid?.() === 0;

  let forge: MockServer;
  let gateway: MockServer;
  let box: Sandbox;
  let file: string;

  const lastReport = (): OutputDocument => forge.requests.findLast(isReport)?.body;

  function runRoute(request: Recorded): Answer | undefined {
    const answer: Answer | undefined = request.path === RUN_PATH ? forgeReportAnswer(request) : undefined;

    return answer;
  }

  function createBox(extra: Record<string, string> = {}): Sandbox {
    const created: Sandbox = sandbox('plan', { FORGE_API_URL: forge.url, TICKET_ID, LLM_BASE_URL: `${gateway.url}/v1`, LLM_API_KEY: KEY, ...extra });

    writeFileSync(join(created.dir, 'meta', 'task'), 'Add an order status endpoint.');
    writeFileSync(join(created.dir, 'meta', 'repo-catalog.json'), JSON.stringify([{ repository: 'acme/orders', archived: false }]));

    return created;
  }

  before(async () => {
    gateway = await mockServer(llmRoutes);
    forge = await mockServer(artifactRoutes, runRoute);
  });

  beforeEach(() => {
    forge.requests.length = 0;
    box = createBox();
    file = join(box.dir, 'out', 'opencode.log');
  });

  after(async () => {
    await Promise.all([forge.close(), gateway.close()]);
  });

  for (const { given, how, reason, left, skip } of [
    { given: 'it was deleted', how: 'deleted', reason: 'so it is removed: ENOENT', left: false, skip: false },
    { given: 'it is read-only', how: 'read-only', reason: 'so it is removed: EACCES', left: false, skip: isRoot() },
    { given: 'it is a folder', how: 'folder', reason: 'and it is still there, as removing it failed too (', left: true, skip: false },
  ]) {
    it(`the run still succeeds and reports, with one warning, when ${given}`, { skip }, async () => {
      const { document, log }: Ended = await runFake(box, {
        OUT_DIR: join(box.dir, 'out'),
        FAKE_BREAK_LOG: how,
        FAKE_STDERR: `the key was ${KEY}`,
        FAKE_OPENCODE_SCENARIO: 'plan',
        FAKE_PLAN_JSON: JSON.stringify({ title: 'Order status', repositories: ['acme/orders'] }),
      });

      const warnings: string[] = log.match(WARNING) ?? [];
      const files: string[] = filesWith(join(box.dir, 'out'), KEY);

      assert.deepEqual([document.status, lastReport().status], ['succeeded', 'succeeded']);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]?.startsWith(`[agent] warning: could not hide secrets in ${file}, ${reason}`), warnings[0]);
      assert.deepEqual([existsSync(file), files], [left, []]);
    });
  }

  it('says nothing about the log when OpenCode cannot be started', async () => {
    const missing: string = join(box.dir, 'no-such-opencode');
    const error: string = `could not start OpenCode (${missing}): spawn ${missing} ENOENT`;
    box = createBox({ OPENCODE_BIN: missing });

    const log: string = await captureLog(async () => {
      await assert.rejects(run(box.settings()), { message: error });
    });

    assert.deepEqual([lastReport().status, lastReport().error], ['failed', error]);
    assert.equal(log.match(WARNING), null);
  });
});
