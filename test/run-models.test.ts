import { captureLog, forgeInstructions, forgeReportAnswer, githubAppRoutes, mockServer, RUN_IDS, sandbox, TICKET_ID } from './helpers.ts';
import type { MockServer, Recorded, Sandbox } from './helpers.ts';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { SubagentSetting } from '../src/engine/types.ts';
import { prepare } from '../src/engine/prepare.ts';
import { existsSync, readFileSync } from 'fs';
import assert from 'assert/strict';
import { join } from 'path';

describe('The models of a run', () => {
  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const TASK: string = 'Add an order status endpoint.';
  const WORKER: string = 'claude-worker';

  let instructions: Record<string, unknown>;
  let github: MockServer;
  let forge: MockServer;
  let box: Sandbox;

  const lastReport = (): Recorded['body'] => forge.requests.findLast(({ method }) => method === 'PATCH')?.body;
  const metaFile = (name: string): string => join(box.dir, 'meta', name);

  function readMeta(name: string): string | null {
    const file: string = metaFile(name);
    const text: string | null = existsSync(file) ? readFileSync(file, 'utf8') : null;

    return text;
  }

  before(async () => {
    github = await mockServer(githubAppRoutes, ({ path }) => (path.startsWith('/installation/repositories') ? { body: { repositories: [] } } : undefined));
    forge = await mockServer((request) => {
      if (request.path === `${RUN_PATH}/instructions`) return { body: instructions };
      if (request.path === RUN_PATH) return forgeReportAnswer(request);

      return undefined;
    });
  });

  beforeEach(() => {
    forge.requests.length = 0;
    github.requests.length = 0;
    instructions = forgeInstructions(TASK);
    box = sandbox('plan', { GITHUB_API_URL: github.url, FORGE_API_URL: forge.url, TICKET_ID });
  });

  after(async () => {
    await Promise.all([github.close(), forge.close()]);
  });

  describe('what prepare takes from forge', () => {
    for (const { given, extra, effort, subagents } of [
      { given: 'an older forge, which sends neither field', extra: {}, effort: null, subagents: null },
      { given: 'an empty list of subagents', extra: { subagents: [] }, effort: null, subagents: null },
      { given: 'an unknown field in a subagent', extra: { subagents: [{ name: 'standards', color: 'red' }] }, effort: null, subagents: [{ name: 'standards', color: 'red' }] },
      ...['low', 'medium', 'high', 'xhigh', 'max'].map((level) => ({
        given: `the effort ${level}`,
        extra: { effort: level, subagents: [{ name: 'dod_scope_checker', model: 'claude-sub', effort: level }] },
        effort: level,
        subagents: [{ name: 'dod_scope_checker', model: 'claude-sub', effort: level }],
      })),
    ]) {
      it(`saves it for the agent container: ${given}`, async () => {
        instructions = forgeInstructions(TASK, {}, { model: WORKER, ...extra });

        await prepare(box.settings());

        const saved: string | null = readMeta('subagents.json');
        const listed: SubagentSetting[] | null = saved === null ? null : JSON.parse(saved);

        assert.deepEqual([readMeta('model'), readMeta('effort'), listed], [WORKER, effort, subagents]);
      });
    }

    it('logs the effort and the names of the subagents', async () => {
      instructions = forgeInstructions(TASK, {}, { effort: 'high', subagents: [{ name: 'standards' }, { name: 'simplifier' }] });

      const log: string = await captureLog(() => prepare(box.settings()));

      assert.ok(log.includes("[agent] effort: high, from forge's instructions\n[agent] subagents: standards, simplifier, from forge's instructions\n"), log);
    });

    for (const { given, extra } of [
      { given: 'an unknown effort', extra: { effort: 'huge' } },
      { given: 'an effort that is not text', extra: { effort: 3 } },
      { given: 'subagents that are not a list', extra: { subagents: { name: 'standards' } } },
      { given: 'a subagent without a name', extra: { subagents: [{ model: 'claude-sub' }] } },
      { given: 'a subagent whose name is not one word', extra: { subagents: [{ name: 'two words' }] } },
      { given: 'a subagent whose model is not one word', extra: { subagents: [{ name: 'standards', model: 'claude\nsub' }] } },
      { given: 'a subagent with an unknown effort', extra: { subagents: [{ name: 'standards', effort: 'none' }] } },
    ]) {
      it(`stops the run before a token is minted: ${given}`, async () => {
        const message: string = `forge GET ${RUN_PATH}/instructions did not return instructions the engine can read: it needs a task and a context with the ticket's repositories`;
        instructions = forgeInstructions(TASK, {}, extra);

        await assert.rejects(prepare(box.settings()), { message });

        assert.deepEqual([lastReport().status, lastReport().error, github.requests.length], ['failed', `prepare failed: ${message}`, 0]);
      });
    }

    for (const { name } of [{ name: 'build' }, { name: 'plan' }, { name: 'compaction' }, { name: 'title' }, { name: 'summary' }, { name: 'general' }, { name: 'explore' }]) {
      it(`stops the run before a token is minted: a subagent named ${name}, as OpenCode's own agent`, async () => {
        const message: string = `forge names a subagent '${name}', which is the name of one of OpenCode's own agents: rename it in the pipeline`;
        instructions = forgeInstructions(TASK, {}, { subagents: [{ name: 'standards' }, { name }] });

        await assert.rejects(prepare(box.settings()), { message });

        assert.deepEqual([lastReport().status, lastReport().error, github.requests.length], ['failed', `prepare failed: ${message}`, 0]);
      });
    }
  });
});
