import { forgeReportAnswer, captureLog, mockServer, filesWith, TICKET_ID, sandbox, RUN_IDS } from './helpers.ts';
import { beforeEach, afterEach, describe, before, after, it } from 'node:test';
import type { MockServer, Recorded, Sandbox, Answer } from './helpers.ts';
import { writeFileSync, readFileSync, existsSync } from 'fs';
import type { OutputDocument } from '../src/engine/types.ts';
import { fetchMcpServers } from '../src/engine/forge-api.ts';
import { loadSettings } from '../src/engine/settings.ts';
import { run } from '../src/engine/run.ts';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import assert from 'assert/strict';
import { join } from 'path';

describe('MCP servers saved in forge', () => {
  interface Server {
    name: string;
    url: string;
    header: string;
    prefix: string;
    token: string;
  }

  interface Config {
    shell?: string;
    mcp?: { servers: Record<string, unknown> };
  }

  interface Ended {
    log: string;
    report: OutputDocument;
    env: Record<string, string>;
  }

  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const MCP_PATH: string = `${RUN_PATH}/mcp-servers`;
  const TOKEN_PATH: string = `${RUN_PATH}/ai-credentials/claude`;
  const SHELL: string = fileURLToPath(new URL('../shell/bash', import.meta.url));
  const MCP_CODE: string = 'fedcba9876543210'.repeat(4);
  const RUN_CODE: string = '0123456789abcdef'.repeat(4);
  const PLAN_TOKEN: string = 'sk-ant-oat01-made-up-for-tests';
  const BEARER: Server = { name: 'unblocked', url: 'https://mcp.unblocked.example/mcp', header: 'Authorization', prefix: 'Bearer ', token: 'mcp-bearer-made-up-token' };
  // NOTE: a quote and a backslash, which JSON writes differently
  const CUSTOM: Server = { name: 'docs', url: 'https://mcp.docs.example/mcp', header: 'X-API-Key', prefix: '', token: 'mcp-custom-"quoted"-and-\\slashed' };
  const TOKENS: string[] = [BEARER.token, CUSTOM.token];
  const SKIPPED_TOKEN: string = 'mcp-token-of-a-skipped-entry';
  const HELM: Record<string, unknown> = { helm: { type: 'remote', url: 'https://mcp.helm.example/mcp' }, docs: { type: 'remote', url: 'https://mcp.old.example/mcp' } };
  const environment: NodeJS.ProcessEnv = { ...process.env };

  let forge: MockServer;
  let gateway: MockServer;
  let box: Sandbox;
  let mcpAnswer: Answer;

  const answerOf = (servers: unknown[], unavailable: unknown[] = []): Answer => ({ body: { servers, unavailable } });
  const readText = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');
  const configText = (): string => readText(join(box.dir, 'etc-opencode', 'opencode.json'));
  const readConfig = (): Config => JSON.parse(configText());
  const writeHelm = (): void => writeFileSync(join(box.dir, 'config', 'mcp.json'), JSON.stringify(HELM));

  function createBox(extra: Record<string, string> = {}): Sandbox {
    const created: Sandbox = sandbox('plan', { FORGE_API_URL: forge.url, TICKET_ID, LLM_BASE_URL: `${gateway.url}/v1`, MCP_CODE, ...extra });

    writeFileSync(join(created.dir, 'meta', 'task'), 'Add an order status endpoint.');
    writeFileSync(join(created.dir, 'meta', 'repo-catalog.json'), JSON.stringify([{ repository: 'acme/orders', archived: false }]));
    Object.assign(process.env, {
      FAKE_OPENCODE_SCENARIO: 'plan',
      FAKE_PLAN_JSON: JSON.stringify({ title: 'Order status', repositories: ['acme/orders'] }),
      FAKE_OPENCODE_RECORD: join(created.dir, 'record.json'),
      OPENCODE_CONFIG: join(created.dir, 'etc-opencode', 'opencode.json'),
    });

    return created;
  }

  async function finish(): Promise<Ended> {
    const log: string = await captureLog(() => run(box.settings()));
    const report: OutputDocument = forge.requests.findLast(({ method }) => method === 'PATCH')?.body;
    const env: Record<string, string> = JSON.parse(readFileSync(join(box.dir, 'record.json'), 'utf8')).env;

    return { log, report, env };
  }

  before(async () => {
    gateway = await mockServer(() => ({ body: { data: [{ id: 'test-model' }] } }));
    forge = await mockServer((request: Recorded) => {
      if (request.path === MCP_PATH) return mcpAnswer;
      if (request.path === TOKEN_PATH) return { body: { provider: 'claude', token: PLAN_TOKEN } };
      if (request.path === '/v1/artifacts') return { status: 201, body: { id: 'artifact-saved' } };
      if (request.path === RUN_PATH) return forgeReportAnswer(request);

      return undefined;
    });
  });

  beforeEach(() => {
    mcpAnswer = answerOf([BEARER, CUSTOM]);
    forge.requests.length = 0;
    forge.events.length = 0;
    box = createBox();
  });

  afterEach(() => {
    process.env = { ...environment };
  });

  after(async () => {
    await Promise.all([forge.close(), gateway.close()]);
  });

  it('asks with the MCP code, before it reports running', async () => {
    await finish();

    const calls: string[] = forge.requests.map(({ method, path, body }) => `${method} ${path} ${body?.status ?? ''}`.trim());

    assert.deepEqual(calls, [`GET ${MCP_PATH}`, `PATCH ${RUN_PATH} running`, 'POST /v1/artifacts', `PATCH ${RUN_PATH} succeeded`]);
    assert.equal(forge.requests[0]?.headers['x-mcp-code'], MCP_CODE);
  });

  it('adds each server to OpenCode, its token only in the environment', async () => {
    const { log, env }: Ended = await finish();
    const config: Config = readConfig();

    assert.deepEqual(config.mcp?.servers, {
      unblocked: { type: 'remote', url: BEARER.url, oauth: false, headers: { Authorization: 'Bearer {env:FORGE_MCP_TOKEN_0}' } },
      docs: { type: 'remote', url: CUSTOM.url, oauth: false, headers: { 'X-API-Key': '{env:FORGE_MCP_TOKEN_1}' } },
    });
    assert.equal(config.shell, SHELL);
    // NOTE: written as JSON writes it, as OpenCode pastes it into the config's text
    assert.deepEqual([env.FORGE_MCP_TOKEN_0, env.FORGE_MCP_TOKEN_1], [BEARER.token, JSON.stringify(CUSTOM.token).slice(1, -1)]);
    assert.equal('MCP_CODE' in env, false);
    assert.match(log, /MCP servers: unblocked, docs \(from forge: unblocked, docs\)\n/);
  });

  it('lets forge win over a server of the Helm values with the same name, and says so', async () => {
    writeHelm();

    const { log }: Ended = await finish();
    const servers: Record<string, unknown> = readConfig().mcp?.servers ?? {};

    assert.deepEqual(Object.keys(servers), ['helm', 'docs', 'unblocked']);
    assert.deepEqual(servers.docs, { type: 'remote', url: CUSTOM.url, oauth: false, headers: { 'X-API-Key': '{env:FORGE_MCP_TOKEN_1}' } });
    assert.match(log, /note: forge's MCP server docs replaces the one of the Helm values\n/);
    assert.match(log, /MCP servers: helm, docs, unblocked \(from forge: unblocked, docs\)\n/);
  });

  it('writes the same config as without a code when forge has no servers', async () => {
    mcpAnswer = answerOf([]);
    writeHelm();
    await finish();

    const asked: string = configText();

    box = createBox({ MCP_CODE: '' });
    writeHelm();
    forge.requests.length = 0;
    await finish();

    // NOTE: each box is a folder of its own, and the rules name it
    const rules = (text: string): string => text.replace(/agent-test-[^/]+/g, 'agent-test');

    assert.equal(rules(asked), rules(configText()));
    assert.equal(forge.requests.some(({ path }) => path === MCP_PATH), false);
  });

  for (const { payer, code } of [{ payer: 'the gateway', code: '' }, { payer: 'an AI plan', code: RUN_CODE }]) {
    it(`leaves no token in what leaves the pod, on ${payer}`, async () => {
      // NOTE: also as OpenCode's environment holds it, for a model that reads it there
      const said: string = [...TOKENS, JSON.stringify(CUSTOM.token).slice(1, -1)].join(' ');
      const secrets: string[] = [...TOKENS, MCP_CODE];

      box = createBox({ RUN_CODE: code });
      Object.assign(process.env, {
        FAKE_OPENCODE_SCENARIO: 'busy',
        FAKE_SAID: `${said} ${MCP_CODE}`,
        FAKE_STDERR: said,
        FAKE_COMMAND: `echo '${said}'`,
        FAKE_OPENCODE_LOG: `timestamp=2999-01-01T00:00:00.000Z level=ERROR message="mcp said ${said}" server=docs`,
        FAKE_PLAN_JSON: JSON.stringify({ title: said, repositories: ['acme/orders'] }),
      });

      const { log, report }: Ended = await finish();
      const sent: string = JSON.stringify([forge.requests.map(({ body }) => body), forge.events.map(({ body }) => body)]);
      const forms: string[] = secrets.flatMap((token) => [token, JSON.stringify(token).slice(1, -1)]);

      assert.equal(report.status, 'succeeded');
      assert.ok(forge.events.length > 0);
      assert.match(sent, /\[token\] \[token\] \[token\]/);
      assert.match(log, /MCP warning: mcp said \[token\] \[token\] \[token\]/);
      assert.equal(readText(join(box.dir, 'out', 'opencode.log')), '[token] [token] [token]\n');
      for (const form of forms) {
        assert.equal(log.includes(form), false);
        assert.equal(sent.includes(form), false);
        assert.equal(JSON.stringify(report).includes(form), false);
        assert.deepEqual([filesWith(join(box.dir, 'out'), form), filesWith(join(box.dir, 'etc-opencode'), form)], [[], []]);
      }
    });
  }

  it('offers the servers directly on an AI plan', async () => {
    box = createBox({ RUN_CODE });
    mcpAnswer = answerOf([BEARER]);
    await finish();

    assert.deepEqual(readConfig().mcp?.servers, { unblocked: { type: 'remote', url: BEARER.url, oauth: false, headers: { Authorization: 'Bearer {env:FORGE_MCP_TOKEN_0}' }, codemode: false } });
  });

  it('keeps the tokens out of the environment of the model\'s commands', () => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, FORGE_MCP_TOKEN_0: BEARER.token, FORGE_MCP_TOKEN_12: CUSTOM.token, KEPT: 'kept' };
    const printed: string = spawnSync(SHELL, ['-c', 'env'], { env, encoding: 'utf8' }).stdout;

    assert.match(printed, /^KEPT=kept$/m);
    assert.doesNotMatch(printed, /FORGE_MCP_TOKEN_/);
  });

  it('names a server that did not connect, and the run succeeds', async () => {
    process.env.FAKE_OPENCODE_LOG = 'timestamp=2999-01-01T00:00:00.000Z level=WARN message="mcp connect failed" server=unblocked status.status=needs_auth';

    const { log, report }: Ended = await finish();

    assert.equal(report.status, 'succeeded');
    assert.match(log, /MCP calls: unblocked 0, docs 0\n/);
    assert.match(log, /MCP warning: mcp connect failed: server=unblocked status.status=needs_auth\n/);
  });

  it('leaves out the servers forge cannot read and the entries that are not usable, and names them', async () => {
    const bad: unknown[] = [
      { ...BEARER, name: 'plain-http', url: 'http://mcp.example.com/mcp' },
      { ...BEARER, name: 'reads-env', url: 'https://mcp.example.com/{env:LLM_API_KEY}' },
      { ...BEARER, name: 'bad-header', header: 'X Key', token: SKIPPED_TOKEN },
      { ...BEARER, name: 'bad-prefix', prefix: '{env:LLM_API_KEY}' },
      { ...BEARER, name: 'short-token', token: 'short' },
      { ...BEARER, name: 'two-lines', token: 'line-one\nline-two' },
      { ...BEARER, name: 'reads-file', token: '{file:/etc/hosts}' },
      { ...BEARER, name: 'Bad Name' },
      null,
    ];

    mcpAnswer = answerOf([...bad, CUSTOM], [{ name: 'old', reason: `Forge cannot read its token: ${CUSTOM.token} ${SKIPPED_TOKEN}` }]);

    const { log, report }: Ended = await finish();

    assert.equal(report.status, 'succeeded');
    assert.deepEqual(Object.keys(readConfig().mcp?.servers ?? {}), ['docs']);
    for (const name of ['plain-http', 'reads-env', 'bad-header', 'bad-prefix', 'short-token', 'two-lines', 'reads-file', '(no usable name)']) assert.ok(log.includes(`forge's entry for the MCP server ${name} is not usable`), name);
    assert.match(log, /warning: the MCP server old is left out: Forge cannot read its token: \[token\] \[token\]\n/);
    assert.deepEqual([log.includes(BEARER.token), log.includes('line-two'), log.includes('Bad Name')], [false, false, false]);
  });

  for (const { given, answer, why } of [
    { given: 'refuses', answer: { status: 403, body: { description: 'This code does not open this run' } }, why: 'HTTP 403' },
    { given: 'has no such route', answer: { status: 404 }, why: 'HTTP 404' },
    { given: 'answers something that is not JSON\'s object', answer: { body: 'oops' }, why: 'HTTP 200 without the two lists' },
    { given: 'answers without the two lists', answer: { body: { servers: 'x' } }, why: 'HTTP 200 without the two lists' },
    { given: 'keeps failing', answer: { status: 500, body: { token: BEARER.token } }, why: `forge GET ${MCP_PATH} failed after 3 attempts: HTTP 500` },
  ]) {
    it(`goes on without the servers when forge ${given}`, async () => {
      mcpAnswer = answer;

      const { log, report }: Ended = await finish();

      assert.equal(report.status, 'succeeded');
      assert.equal(readConfig().mcp, undefined);
      assert.ok(log.includes(`warning: forge gave no MCP servers (${why}): the run goes on without them\n`), log);
      assert.equal(log.includes(BEARER.token), false);
    });
  }

  it('gives no servers, and throws nothing, when forge cannot be reached', async () => {
    const gone: MockServer = await mockServer();
    await gone.close();
    box = createBox({ FORGE_API_URL: gone.url });

    const log: string = await captureLog(async () => {
      assert.deepEqual(await fetchMcpServers(box.settings()), { servers: [], tokens: [] });
    });

    assert.match(log, /warning: forge gave no MCP servers \(.*failed after 3 attempts/);
  });

  it('refuses an MCP code that is not one, without printing it', () => {
    assert.throws(() => loadSettings({ AGENT_TYPE: 'plan', RUN_ID: 'plan-1', MCP_CODE: `${MCP_CODE}0` }), { message: 'invalid MCP_CODE: it must be 64 lower-case hex characters, or empty' });
  });
});
