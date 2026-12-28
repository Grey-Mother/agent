import { captureLog, filesWith, forgeReportAnswer, llmRoutes, mockServer, NO_ANSWER, RUN_IDS, sandbox, shownIn, TICKET_ID } from './helpers.ts';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import type { OutputDocument, RunEvent, SendEvents } from '../src/engine/types.ts';
import type { MockServer, Sandbox, Shown } from './helpers.ts';
import { setImmediate as nextTurn } from 'timers/promises';
import { EventSummary } from '../src/engine/opencode.ts';
import { postEvents } from '../src/engine/forge-api.ts';
import { RunEvents } from '../src/engine/run-events.ts';
import { hideSecrets } from '../src/engine/ai-plan.ts';
import { setTimeout as sleep } from 'timers/promises';
import { run } from '../src/engine/run.ts';
import type { Mock } from 'node:test';
import { writeFileSync } from 'fs';
import assert from 'assert/strict';
import { join } from 'path';

describe('What OpenCode prints, as events', () => {
  const CONTENT: string = 'CONTENT-OF-A-FILE';
  const OUTPUT: string = 'OUTPUT-OF-A-COMMAND';

  // NOTE: a call as OpenCode 2.4.6 prints it: its input a second time in rawInput, and what it answered in two places
  function call(tool: string, input: Record<string, unknown>, state: Record<string, unknown> = {}, details: Record<string, unknown> = {}): object {
    const metadata: object = { metadata: { truncated: false, ...details }, content: [{ type: 'text', text: OUTPUT }], rawInput: JSON.stringify(input) };
    const event: object = { type: 'tool_use', part: { type: 'tool', tool, state: { status: 'completed', input, output: OUTPUT, metadata, ...state } } };

    return event;
  }

  const shell = (command: string, exit: number): object => call('shell', { command }, {}, { exit });

  function eventsOf(event: object): Shown[] {
    const shown: Shown[] = [];
    const summary: EventSummary = new EventSummary('m', ['docs'], (type, text) => shown.push([type, text]), '/workspace');

    summary.add(JSON.stringify(event));

    return shown;
  }

  for (const { name, event, expected } of [
    { name: 'a sentence', event: { type: 'text', part: { text: 'Reading the code.' } }, expected: ['step', 'Reading the code.'] },
    { name: 'read', event: call('read', { path: '/workspace/orders/app.ts' }), expected: ['tool', 'read orders/app.ts'] },
    { name: 'read outside the workspace', event: call('read', { path: '/workspace-2/app.ts' }), expected: ['tool', 'read /workspace-2/app.ts'] },
    { name: 'write', event: call('write', { path: 'orders/app.ts', content: CONTENT }), expected: ['tool', 'write orders/app.ts'] },
    { name: 'edit', event: call('edit', { path: 'orders/app.ts', oldString: CONTENT, newString: CONTENT }, {}, { files: [{ patch: CONTENT }] }), expected: ['tool', 'edit orders/app.ts'] },
    { name: 'grep', event: call('grep', { pattern: 'status', path: '/workspace/orders' }), expected: ['tool', 'grep orders'] },
    { name: 'grep without a path', event: call('grep', { pattern: 'status' }), expected: ['tool', 'grep'] },
    { name: 'glob', event: call('glob', { pattern: '**/*.ts' }), expected: ['tool', 'glob **/*.ts'] },
    { name: 'subagent', event: call('subagent', { agent: 'explore', prompt: CONTENT }), expected: ['tool', 'subagent explore'] },
    { name: 'skill', event: call('skill', { id: 'team_standards' }), expected: ['tool', 'skill team_standards'] },
    { name: 'an MCP tool', event: call('docs_search', { path: CONTENT }), expected: ['tool', 'docs_search'] },
    { name: 'a tool named like a field of every object', event: call('constructor', { path: CONTENT }), expected: ['tool', 'constructor'] },
    { name: 'shell', event: shell('npm test', 0), expected: ['tool', 'shell npm test'] },
    { name: 'a heredoc', event: shell(`\ncat > a.txt <<'X'\n${CONTENT}\nX`, 0), expected: ['tool', "shell cat > a.txt <<'X'"] },
    { name: 'a long command', event: shell(`echo ${'x'.repeat(200)}`, 0), expected: ['tool', `shell echo ${'x'.repeat(115)}`] },
    { name: 'a command that failed', event: shell('npm test', 3), expected: ['error', 'shell npm test (exit code 3)'] },
    { name: 'a grep that found nothing', event: shell('grep -r status .', 1), expected: ['tool', 'shell grep -r status .'] },
    { name: 'a test that is not true', event: shell('[ -f a.txt ]', 1), expected: ['tool', 'shell [ -f a.txt ]'] },
    { name: 'an rg that found nothing', event: shell('rg status', 1), expected: ['tool', 'shell rg status'] },
    { name: 'a diff that found one', event: shell('diff a b', 1), expected: ['tool', 'shell diff a b'] },
    { name: 'a test command that is not true', event: shell('test -f a.txt', 1), expected: ['tool', 'shell test -f a.txt'] },
    { name: 'a grep that went wrong', event: shell('grep -r status nowhere', 2), expected: ['error', 'shell grep -r status nowhere (exit code 2)'] },
    { name: 'a program whose name only starts like grep', event: shell('grepper x', 1), expected: ['error', 'shell grepper x (exit code 1)'] },
    { name: 'a call that failed', event: call('edit', { path: 'orders/app.ts', oldString: CONTENT }, { status: 'error', error: CONTENT }), expected: ['error', 'edit orders/app.ts (failed)'] },
    { name: 'a script that threw', event: call('execute', { code: CONTENT }, { output: CONTENT }, { error: true }), expected: ['error', 'execute (failed)'] },
    { name: 'an error', event: { type: 'error', error: { message: 'model overloaded' } }, expected: ['error', 'model overloaded'] },
  ]) {
    it(`${name}: ${expected.join(' ')}`, () => {
      const shown: Shown[] = eventsOf(event);

      assert.deepEqual(shown, [expected]);
      for (const secret of [CONTENT, OUTPUT]) assert.equal(JSON.stringify(shown).includes(secret), false);
    });
  }

  for (const { type } of [{ type: 'reasoning' }, { type: 'step_start' }, { type: 'step_finish' }, { type: 'something_new' }]) {
    it(`${type}: nothing`, () => {
      assert.deepEqual(eventsOf({ type, part: { text: 'I think' } }), []);
    });
  }
});

describe('Sending the events of a run', () => {
  const TICK_MS: number = 5_000;
  const FULL: string = 'The log of this run is full. What comes after is not shown.';
  let batches: RunEvent[][];
  let answer: SendEvents;
  let events: RunEvents;

  async function tick(): Promise<void> {
    mock.timers.tick(TICK_MS);
    await nextTurn();
  }

  function addMany(count: number): void {
    for (let i = 1; i <= count; i += 1) events.add('tool', `read ${i}.ts`);
  }

  const seqsOf = (batch: RunEvent[] = []): number[] => batch.map(({ seq }) => seq);

  beforeEach(() => {
    mock.timers.enable({ apis: ['setInterval'] });
    batches = [];
    answer = async () => 204;
    events = new RunEvents(
      (batch) => {
        batches.push(batch);

        const status: Promise<number> = answer(batch);

        return status;
      },
      (text) => hideSecrets(['ghs_a_made_up_secret'], text),
    );
  });

  afterEach(async () => {
    answer = async () => 204;
    await events.close();
    mock.timers.reset();
  });

  it('sends what is new every 5 seconds, numbered through the run, and nothing when there is nothing new', async () => {
    await tick();
    events.add('step', 'Reading the code.');
    events.add('tool', 'read app.ts');
    await tick();
    await tick();
    events.add('error', 'shell npm test (exit code 1)');
    await tick();

    assert.deepEqual(batches.map(shownIn), [[['step', 'Reading the code.'], ['tool', 'read app.ts']], [['error', 'shell npm test (exit code 1)']]]);
    assert.deepEqual(batches.map(seqsOf), [[1, 2], [3]]);
    assert.match(batches[0]?.[0]?.time ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });

  it('puts a text on one line of at most 300 characters, and skips an empty one', async () => {
    events.add('step', ' two\n\n  lines\t');
    events.add('step', ' \n ');
    events.add('step', 'a'.repeat(1_000));
    events.add('step', 'b'.repeat(300));
    events.add('step', '😀'.repeat(301));
    await tick();

    assert.deepEqual(batches[0]?.map(({ text }) => text), ['two lines', `${'a'.repeat(299)}…`, 'b'.repeat(300), `${'😀'.repeat(299)}…`]);
    assert.deepEqual(seqsOf(batches[0]), [1, 2, 3, 4]);
  });

  it('leaves no part of a secret that lies across the cut', async () => {
    events.add('step', `${'a'.repeat(290)}ghs_a_made_up_secret and more`);
    await tick();

    assert.equal(batches[0]?.[0]?.text, `${'a'.repeat(290)}[token] a…`);
  });

  it('stops at 5000 events, and the last one says so', async () => {
    const seqs: number[] = [];

    for (let round = 0; round < 12; round += 1) {
      addMany(500);
      await tick();
    }

    for (const batch of batches) seqs.push(...seqsOf(batch));

    assert.deepEqual(seqs, Array.from({ length: 5_000 }, (_, index) => index + 1));
    assert.deepEqual(batches.at(-1)?.at(-1)?.text, FULL);
    assert.equal(batches.flat().filter(({ text }) => text === FULL).length, 1);
  });

  it('has one request open at a time, and sends only what the open one did not have', async () => {
    let finish: (status: number) => void = () => undefined;
    answer = () => new Promise((resolve) => (finish = resolve));
    addMany(1);
    await tick();
    addMany(1);
    await tick();
    await tick();

    assert.equal(batches.length, 1);

    finish(204);
    await nextTurn();
    await tick();

    assert.deepEqual(batches.map(seqsOf), [[1], [2]]);

    finish(204);
  });

  for (const { name, down } of [
    { name: 'answers 500', down: async () => 500 },
    { name: 'cannot be reached', down: () => Promise.reject(new Error('fetch failed')) },
  ]) {
    it(`keeps the newest 500 events while forge ${name}, says so once, and sends the same ones when it is back`, async () => {
      answer = down;

      const logged: string = await captureLog(async () => {
        addMany(400);
        await tick();
        addMany(200);
        await tick();
        await tick();
      });

      answer = async () => 204;
      await tick();
      await tick();

      const kept: number[] = Array.from({ length: 500 }, (_, index) => index + 101);

      assert.equal(logged.match(/forge did not take the events of this run/g)?.length, 1);
      assert.deepEqual(batches.map((batch) => batch.length), [400, 500, 500, 500]);
      assert.deepEqual(batches.slice(1).map(seqsOf), [kept, kept, kept]);
      assert.deepEqual(batches[3], batches[2]);
    });
  }

  for (const { status } of [{ status: 404 }, { status: 409 }]) {
    it(`sends nothing more once forge answered ${status}`, async () => {
      answer = async () => status;

      const logged: string = await captureLog(async () => {
        addMany(1);
        await tick();
        addMany(1);
        await tick();
        await events.close();
      });

      assert.equal(batches.length, 1);
      assert.equal(logged, `[agent] warning: forge did not take the events of this run (it answered ${status}), so its log there may miss some\n`);
    });
  }

  it('sends what is left once when it closes, after the request that is still open', async () => {
    let finish: (status: number) => void = () => undefined;
    answer = () => new Promise((resolve) => (finish = resolve));
    addMany(1);
    await tick();
    addMany(1);
    const closing: Promise<void> = events.close();
    await nextTurn();

    assert.deepEqual(batches.map(seqsOf), [[1]]);

    finish(204);
    await nextTurn();

    assert.deepEqual(batches.map(seqsOf), [[1], [2]]);

    finish(500);
    await closing;
    await tick();

    assert.equal(batches.length, 2);
  });
});

describe('A run and its events', () => {
  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const FINAL: string = 'All done. Second line.';
  const PLAN: string = JSON.stringify({ title: 'Order status', repositories: ['acme/orders'] });
  const environment: NodeJS.ProcessEnv = { ...process.env };
  let forge: MockServer;
  let llm: MockServer;
  let box: Sandbox;

  function createBox(extra: Record<string, string> = {}): Sandbox {
    const created: Sandbox = sandbox('plan', { FORGE_API_URL: forge.url, TICKET_ID, LLM_BASE_URL: `${llm.url}/v1`, ...extra });

    writeFileSync(join(created.dir, 'meta', 'task'), 'Add an order status endpoint.');
    writeFileSync(join(created.dir, 'meta', 'repo-catalog.json'), JSON.stringify([{ repository: 'acme/orders', archived: false }]));

    return created;
  }

  const received = (): RunEvent[] => forge.events.flatMap(({ body }) => body.events);

  // NOTE: the run does not wait for its last batch, so the test does: until the event that ends the log is there
  async function sentEvents(last: string): Promise<RunEvent[]> {
    const deadline: number = Date.now() + 5_000;
    while (received().at(-1)?.text !== last && Date.now() < deadline) await sleep(10);
    const sent: RunEvent[] = received();

    return sent;
  }

  before(async () => {
    llm = await mockServer(llmRoutes);
  });

  beforeEach(async () => {
    forge = await mockServer((request) => {
      if (request.path === '/v1/artifacts') return { status: 201, body: { id: 'artifact-saved' } };
      if (request.path === RUN_PATH) {
        const answered: ReturnType<typeof forgeReportAnswer> = forgeReportAnswer(request);

        return answered;
      }

      return undefined;
    });
    box = createBox();
    Object.assign(process.env, { FAKE_OPENCODE_SCENARIO: 'busy', FAKE_PLAN_JSON: PLAN, FAKE_SAID: 'As planned.' });
  });

  afterEach(async () => {
    process.env = { ...environment };
    await forge.close();
  });

  after(async () => {
    await llm.close();
  });

  it('sends what the agent did, with the run in the path and as the request id, and prints what it always did', async () => {
    const logged: string = await captureLog(() => run(box.settings()));
    const sent: RunEvent[] = await sentEvents(FINAL);

    assert.deepEqual(shownIn(sent), [
      ['tool', 'shell ls'],
      ['step', 'Reading the code first. As planned.'],
      ['tool', 'read orders/app.ts'],
      ['error', 'edit orders/app.ts (failed)'],
      ['error', 'shell npm test -- As planned. (exit code 1)'],
      ['step', FINAL],
    ]);
    assert.deepEqual(sent.map(({ seq }) => seq), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([forge.events[0]?.path, forge.events[0]?.headers['x-request-id']], [`${RUN_PATH}/events`, RUN_IDS.plan]);
    for (const content of ['CONTENT-OF-A-FILE', 'OUTPUT-OF-A-COMMAND']) assert.equal(JSON.stringify(forge.events.map(({ body }) => body)).includes(content), false);
    assert.deepEqual(logged.split('\n').filter((line) => /^\[(tool|model|error)\]/.test(line)).slice(-4), [
      `[tool]  read {"path":"${join(box.dir, 'workspace', 'orders', 'app.ts')}"}`,
      '[tool]  edit {"path":"orders/app.ts","oldString":"CONTENT-OF-A-FILE"} FAILED: no match in CONTENT-OF-A-FILE As planned.',
      '[tool]  shell {"command":"npm test -- As planned."}',
      '[model] All done.',
    ]);
  });

  interface Ending {
    name: string;
    scenario: string;
    reason: string;
    plan?: string;
    extra?: Record<string, string>;
  }

  const endings: Ending[] = [
    { name: 'a timeout', scenario: 'hang', extra: { AGENT_TIMEOUT: '1' }, reason: 'the agent timed out after 1s' },
    { name: 'an OpenCode error', scenario: 'error', reason: 'opencode exited with code 1: model overloaded' },
    { name: 'no final message', scenario: 'no-final-message', reason: 'the agent produced no final message' },
    { name: 'a check that failed', scenario: 'plan', plan: JSON.stringify({ repositories: ['acme/nowhere'] }), reason: '_output/plan.json is not valid: unknown repository: acme/nowhere' },
    { name: 'work that is incomplete', scenario: 'plan', plan: JSON.stringify({ title: 'Nothing to do' }), reason: 'the plan changes no repository, so there is nothing for the code agent to implement' },
    { name: 'a model that never started', scenario: 'plan', extra: { LLM_MODEL: 'missing-model' }, reason: "model 'missing-model' is not offered by the LLM gateway at GATEWAY/v1 (offered: test-model, claude-forge-model)" },
  ];

  for (const { name, scenario, extra = {}, plan = PLAN, reason } of endings) {
    it(`ends with the reason of the run after ${name}`, async () => {
      box = createBox(extra);
      Object.assign(process.env, { FAKE_OPENCODE_SCENARIO: scenario, FAKE_PLAN_JSON: plan });

      await assert.rejects(run(box.settings()));

      // NOTE: the gateway's port is known only once it runs
      const expected: string = reason.replace('GATEWAY', llm.url);
      const sent: RunEvent[] = await sentEvents(expected);

      assert.deepEqual(shownIn(sent).at(-1), ['error', expected]);
    });
  }

  for (const { name, status } of [
    { name: 'never answers', status: NO_ANSWER },
    { name: 'answers 500', status: 500 },
    { name: 'does not know the route', status: 404 },
  ]) {
    it(`succeeds, and reports without waiting, when forge ${name} to events`, async () => {
      forge.eventsStatus = status;
      const started: number = performance.now();

      const document: OutputDocument = await run(box.settings());

      assert.equal(document.status, 'succeeded');
      assert.equal(forge.requests.at(-1)?.body.status, 'succeeded');
      // NOTE: a request for events is given up after 5 seconds
      assert.ok(performance.now() - started < 4_000);
    });
  }

  it('gives up a batch forge does not answer after 5 seconds', async () => {
    const giveUp: AbortController = new AbortController();
    const timeout: Mock<typeof AbortSignal.timeout> = mock.method(AbortSignal, 'timeout', () => giveUp.signal);
    forge.eventsStatus = NO_ANSWER;

    try {
      const posting: Promise<number> = postEvents(box.settings(), [{ seq: 1, time: new Date().toISOString(), type: 'step', text: 'Reading.' }]);

      giveUp.abort(new Error('given up'));

      await assert.rejects(posting, { message: 'given up' });
      assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[5_000]]);
    } finally {
      timeout.mock.restore();
    }
  });

  it('sends nothing without forge', async () => {
    box = createBox({ FORGE_API_URL: '', TICKET_ID: '' });
    await run(box.settings());

    assert.deepEqual(forge.events, []);
  });

  it('hides every known secret in the events, the pod log, the report and the files', async () => {
    const secrets: Record<string, string> = { github: 'ghs_made_up_for_tests', gateway: 'sk-made-up-gateway-key', plan: 'sk-ant-oat01-made-up-for-tests', mcp: 'mcp-"quoted"-token', code: '0123456789abcdef'.repeat(4) };
    const said: string = Object.values(secrets).join(' ');

    await forge.close();
    forge = await mockServer((request) => {
      if (request.path === `${RUN_PATH}/ai-credentials/claude`) return { body: { provider: 'claude', token: secrets.plan } };
      if (request.path === '/v1/artifacts') return { status: 201, body: { id: 'artifact-saved' } };
      if (request.path === RUN_PATH) {
        const answered: ReturnType<typeof forgeReportAnswer> = forgeReportAnswer(request);

        return answered;
      }

      return undefined;
    });
    box = createBox({ LLM_API_KEY: secrets.gateway ?? '', RUN_CODE: secrets.code ?? '' });
    writeFileSync(join(box.dir, 'token', 'token'), `${secrets.github}\n`);
    writeFileSync(join(box.dir, 'meta', 'task'), `Add an endpoint. ${said}`);
    writeFileSync(join(box.dir, 'config', 'mcp.json'), JSON.stringify({ docs: { type: 'remote', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer {env:TEST_MCP_TOKEN}' } } }));
    Object.assign(process.env, { FAKE_SAID: said, FAKE_STDERR: said, TEST_MCP_TOKEN: secrets.mcp, FAKE_PLAN_JSON: JSON.stringify({ title: said, repositories: ['acme/orders'] }) });

    const logged: string = await captureLog(() => run(box.settings()));
    const sent: RunEvent[] = await sentEvents(FINAL);
    const bodies: string = JSON.stringify([...forge.events, ...forge.requests].map(({ body }) => body));
    const hidden: string = Array(5).fill('[token]').join(' ');

    assert.deepEqual(shownIn(sent).slice(1, 5), [
      ['step', `Reading the code first. ${hidden}`],
      ['tool', 'read orders/app.ts'],
      ['error', 'edit orders/app.ts (failed)'],
      ['error', `shell npm test -- ${hidden} (exit code 1)`],
    ]);
    assert.ok(bodies.includes(`"task":"Add an endpoint. ${hidden}"`));
    for (const [name, secret] of Object.entries(secrets)) {
      for (const written of [secret, JSON.stringify(secret).slice(1, -1)]) {
        assert.deepEqual([name, logged.includes(written), bodies.includes(written), filesWith(join(box.dir, 'out'), written)], [name, false, false, []]);
      }
    }
  });
});
