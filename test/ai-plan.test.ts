import { forgeReportAnswer, captureLog, mockServer, filesWith, TICKET_ID, sandbox, RUN_IDS } from './helpers.ts';
import { beforeEach, afterEach, describe, before, after, it } from 'node:test';
import type { MockServer, Recorded, Sandbox, Answer } from './helpers.ts';
import type { OutputDocument, PermissionRule } from '../src/engine/types.ts';
import { writeFileSync, readFileSync, existsSync } from 'fs';
import { loadSettings } from '../src/engine/settings.ts';
import type { SpawnSyncReturns } from 'child_process';
import { run } from '../src/engine/run.ts';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import assert from 'assert/strict';
import { join } from 'path';

describe('A run on an AI plan', () => {
  interface Start {
    argv: string[];
    env: Record<string, string>;
  }

  interface OpenCodeConfig {
    model: string;
    shell: string;
    providers: Record<string, unknown>;
    permissions: PermissionRule[];
    mcp?: { servers: Record<string, unknown> };
  }

  interface Ended {
    log: string;
    report: OutputDocument;
    starts: Start[];
  }

  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const SHELL: string = fileURLToPath(new URL('../shell/bash', import.meta.url));
  const TOKEN_PATH: string = `${RUN_PATH}/ai-credentials/claude`;
  const MODEL: string = 'claude-forge-model';
  const ON_PLAN: string = `claude-agent/${MODEL}`;
  const ON_GATEWAY: string = `gateway/${MODEL}`;
  const TOKEN: string = 'sk-ant-oat01-made-up-for-tests';
  const RUN_CODE: string = '0123456789abcdef'.repeat(4);
  const LIMIT: string = "You've hit your 5-hour limit · resets 12:50pm (Asia/Jerusalem) Resets at 12/23/2026, 12:50:30 PM GMT+2.";
  const REFUSED: string = 'Failed to authenticate. API Error: 401 Invalid bearer token';
  // NOTE: where the engine cuts a line of OpenCode's log
  const LOG_LINE_MAX: number = 300;
  const environment: NodeJS.ProcessEnv = { ...process.env };

  let forge: MockServer;
  let gateway: MockServer;
  let box: Sandbox;
  let tokenAnswer: Answer;

  const isReport = ({ method }: Recorded): boolean => method === 'PATCH';
  const pathsAsked = (path: string): Recorded[] => forge.requests.filter((request) => request.path === path);
  const modelsOf = (starts: Start[]): (string | undefined)[] => starts.map(({ argv }) => argv[argv.indexOf('--model') + 1]);

  function createBox(extra: Record<string, string> = {}): Sandbox {
    const created: Sandbox = sandbox('plan', { FORGE_API_URL: forge.url, TICKET_ID, LLM_BASE_URL: `${gateway.url}/v1`, LLM_MODEL: MODEL, RUN_CODE, ...extra });

    writeFileSync(join(created.dir, 'meta', 'task'), 'Add an order status endpoint.');
    writeFileSync(join(created.dir, 'meta', 'repo-catalog.json'), JSON.stringify([{ repository: 'acme/orders', archived: false }]));
    Object.assign(process.env, {
      FAKE_OPENCODE_SCENARIO: 'plan',
      FAKE_PLAN_JSON: JSON.stringify({ title: 'Order status', repositories: ['acme/orders'] }),
      FAKE_OPENCODE_STARTS: join(created.dir, 'starts.ndjson'),
      OPENCODE_CONFIG: join(created.dir, 'etc-opencode', 'opencode.json'),
    });

    return created;
  }

  function readStarts(): Start[] {
    const file: string = join(box.dir, 'starts.ndjson');
    const lines: string[] = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
    const starts: Start[] = lines.map((line) => JSON.parse(line));

    return starts;
  }

  function readConfig(): OpenCodeConfig {
    const text: string = readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8');
    const config: OpenCodeConfig = JSON.parse(text);

    return config;
  }

  // NOTE: a run that fails throws after its last report, and the report is what these tests read
  async function runToItsEnd(): Promise<void> {
    try {
      await run(box.settings());
    } catch {
      return;
    }
  }

  async function finish(): Promise<Ended> {
    const log: string = await captureLog(runToItsEnd);
    const report: OutputDocument = forge.requests.findLast(isReport)?.body;
    const starts: Start[] = readStarts();

    return { log, report, starts };
  }

  before(async () => {
    gateway = await mockServer(() => ({ body: { data: [{ id: MODEL }] } }));
    forge = await mockServer((request) => {
      if (request.path === TOKEN_PATH) return tokenAnswer;
      if (request.path === '/v1/artifacts') return { status: 201, body: { id: 'artifact-saved' } };
      if (request.path === RUN_PATH) return forgeReportAnswer(request);

      return undefined;
    });
  });

  beforeEach(() => {
    tokenAnswer = { body: { provider: 'claude', token: TOKEN } };
    forge.requests.length = 0;
    gateway.requests.length = 0;
    box = createBox();
  });

  afterEach(() => {
    process.env = { ...environment };
  });

  after(async () => {
    await Promise.all([forge.close(), gateway.close()]);
  });

  describe('forge gives a token', () => {
    it('runs on the plan and never calls LiteLLM', async () => {
      const { report, starts }: Ended = await finish();
      const config: OpenCodeConfig = readConfig();

      assert.deepEqual(modelsOf(starts), [ON_PLAN]);
      assert.equal(starts[0]?.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
      assert.deepEqual([config.model, config.providers], [ON_PLAN, { 'claude-agent': { models: { [MODEL]: {} } } }]);
      assert.equal(config.shell, SHELL);
      assert.equal(gateway.requests.length, 0);
      assert.deepEqual([report.status, 'fallback_reason' in report], ['succeeded', false]);
    });

    it('runs on the plan without the settings of the gateway', async () => {
      box = createBox({ LLM_BASE_URL: '', LLM_API_KEY: '' });

      const { report, starts }: Ended = await finish();

      assert.deepEqual(modelsOf(starts), [ON_PLAN]);
      assert.equal(gateway.requests.length, 0);
      assert.deepEqual([report.status, 'error' in report], ['succeeded', false]);
    });

    it('asks for the token with the run code, before it reports running', async () => {
      await finish();

      const calls: string[] = forge.requests.map(({ method, path, body }) => `${method} ${path} ${body?.status ?? ''}`.trim());

      assert.deepEqual(calls, [`GET ${TOKEN_PATH}`, `PATCH ${RUN_PATH} running`, 'POST /v1/artifacts', `PATCH ${RUN_PATH} succeeded`]);
      assert.equal(forge.requests[0]?.headers['x-run-code'], RUN_CODE);
      assert.equal(forge.requests[0]?.headers['x-request-id'], RUN_IDS.plan);
    });

    it('leaves the token out of the config, the log, the files and the report', async () => {
      const { log, report }: Ended = await finish();
      const folders: string[] = ['out', 'home', 'etc-opencode', 'meta', 'workspace'];
      const files: string[] = folders.flatMap((folder) => [TOKEN, RUN_CODE].flatMap((secret) => filesWith(join(box.dir, folder), secret)));

      assert.equal(report.status, 'succeeded');
      assert.deepEqual(files, []);
      for (const secret of [TOKEN, RUN_CODE]) {
        assert.equal(log.includes(secret), false);
        assert.equal(JSON.stringify(report).includes(secret), false);
      }
    });

    for (const { given, error, status } of [
      { given: 'the run succeeds', error: '', status: 'succeeded' },
      { given: 'the run fails', error: `${LIMIT} ${TOKEN}`, status: 'failed' },
    ]) {
      it(`hides a token the model wrote, when ${given}`, async () => {
        const plan: object = { title: `Order status ${TOKEN}`, repositories: ['acme/orders'] };

        Object.assign(process.env, {
          FAKE_STDERR: `the token was ${TOKEN}`,
          FAKE_COMMAND: `echo ${TOKEN}`,
          FAKE_PLAN_JSON: JSON.stringify(plan),
          FAKE_OPENCODE_LOG: `level=ERROR message=${TOKEN}`,
          ...(error && { FAKE_PLAN_ERROR: error }),
        });

        const { log, report }: Ended = await finish();
        const sent: string = JSON.stringify(forge.requests.map(({ body }) => body));
        const files: string[] = filesWith(join(box.dir, 'out'), TOKEN);
        const printed: string = readFileSync(join(box.dir, 'out', 'opencode.log'), 'utf8');

        assert.equal(report.status, status);
        assert.deepEqual([log.includes(TOKEN), sent.includes(TOKEN), files], [false, false, []]);
        assert.match(sent, /Order status \[token\]/);
        assert.equal(printed, 'the token was [token]\n');
      });
    }

    it('hides a token that a long line of OpenCode\'s log cuts in half', async () => {
      const start: string = TOKEN.slice(0, 20);
      const before: string = 'x'.repeat(LOG_LINE_MAX - start.length);
      const servers: object = { docs: { type: 'remote', url: 'https://mcp.example.com/mcp' } };

      writeFileSync(join(box.dir, 'config', 'mcp.json'), JSON.stringify(servers));
      process.env.FAKE_OPENCODE_LOG = `timestamp=2999-01-01T00:00:00.000Z level=ERROR message="${before}${TOKEN}" server=mcp`;

      const { log }: Ended = await finish();

      assert.match(log, /MCP warning: x+/);
      assert.equal(log.includes(start), false);
    });

    it('has no execute tool while the plan pays, and offers the tools of MCP servers directly', async () => {
      const servers: object = { docs: { type: 'remote', url: 'https://mcp.example.com/mcp' } };

      writeFileSync(join(box.dir, 'config', 'mcp.json'), JSON.stringify(servers));
      await finish();

      const onPlan: OpenCodeConfig = readConfig();

      box = createBox({ RUN_CODE: '' });
      writeFileSync(join(box.dir, 'config', 'mcp.json'), JSON.stringify(servers));
      await finish();

      const onGateway: OpenCodeConfig = readConfig();
      const runsCode: string[] = ['execute', 'automation_*'];
      const rulesOf = ({ permissions }: OpenCodeConfig): PermissionRule[] => permissions.filter(({ action }) => runsCode.includes(action));
      const denied: PermissionRule[] = runsCode.map((action) => ({ action, resource: '*', effect: 'deny' }));

      assert.deepEqual(rulesOf(onPlan), denied);
      assert.deepEqual(onPlan.mcp?.servers, { docs: { type: 'remote', url: 'https://mcp.example.com/mcp', codemode: false } });
      assert.deepEqual(rulesOf(onGateway), []);
      assert.deepEqual(onGateway.mcp?.servers, servers);
    });

    it('gives OpenCode no other way to pay than the token, and no run code', async () => {
      Object.assign(process.env, { RUN_CODE, ANTHROPIC_API_KEY: 'made-up', ANTHROPIC_AUTH_TOKEN: 'made-up', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' });

      const { starts }: Ended = await finish();
      const names: string[] = ['RUN_CODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

      assert.equal(starts.length, 1);
      assert.deepEqual(names.filter((name) => name in (starts[0]?.env ?? {})), []);
    });
  });

  for (const { payer, code } of [{ payer: 'the plan', code: RUN_CODE }, { payer: 'LiteLLM', code: '' }]) {
    it(`ends with OpenCode, not with a process it left behind, when ${payer} pays`, async () => {
      box = createBox({ RUN_CODE: code, AGENT_TIMEOUT: '3' });
      process.env.FAKE_LEFTOVER = '6';

      const { report }: Ended = await finish();

      assert.equal(report.status, 'succeeded');
    });
  }

  describe('forge gives no token', () => {
    const NO_ANSWER: string = `forge GET ${TOKEN_PATH} failed after 3 attempts: HTTP 503`;

    for (const { given, answer, asked, error, reason } of [
      { given: 'none saved', answer: { status: 404, body: { description: 'No token' } }, asked: 1, error: 'forge gave no token of the AI plan (HTTP 404)', reason: 'no_token' },
      { given: 'code refused', answer: { status: 403, body: { description: 'The code is not this run\'s' } }, asked: 1, error: 'forge gave no token of the AI plan (HTTP 403)' },
      { given: 'empty answer', answer: { body: {} }, asked: 1, error: 'forge gave no token of the AI plan (HTTP 200)' },
      { given: 'forge fails', answer: { status: 503, body: { description: `down, ${TOKEN}` } }, asked: 3, error: NO_ANSWER },
    ]) {
      it(`${given}: the run fails before the model starts, and LiteLLM is not called`, async () => {
        tokenAnswer = answer;

        const { log, report, starts }: Ended = await finish();

        assert.deepEqual([pathsAsked(TOKEN_PATH).length, starts.length, gateway.requests.length], [asked, 0, 0]);
        assert.equal(log.includes(TOKEN), false);
        assert.deepEqual([report.status, report.error, report.fallback_reason], ['failed', error, reason]);
      });
    }

    it('none saved, and no settings of the gateway: the run fails for the token, not for the settings', async () => {
      tokenAnswer = { status: 404, body: { description: 'No token' } };
      box = createBox({ LLM_BASE_URL: '', LLM_API_KEY: '' });

      const { report, starts }: Ended = await finish();

      assert.deepEqual([starts.length, gateway.requests.length], [0, 0]);
      assert.deepEqual([report.status, report.error, report.fallback_reason], ['failed', 'forge gave no token of the AI plan (HTTP 404)', 'no_token']);
    });

    for (const { name } of [{ name: 'LLM_BASE_URL' }, { name: 'LLM_API_KEY' }]) {
      it(`A run without a run code and without ${name}: fails before the model starts`, async () => {
        box = createBox({ RUN_CODE: '', [name]: '' });

        const { report, starts }: Ended = await finish();

        assert.deepEqual([starts.length, gateway.requests.length], [0, 0]);
        assert.deepEqual([report.status, report.error, 'fallback_reason' in report], ['failed', `${name} is required`, false]);
      });
    }

    it('A run without a run code: uses LiteLLM', async () => {
      box = createBox({ RUN_CODE: '' });

      const { report, starts }: Ended = await finish();

      assert.deepEqual(modelsOf(starts), [ON_GATEWAY]);
      assert.equal(pathsAsked(TOKEN_PATH).length, 0);
      assert.deepEqual([report.status, 'fallback_reason' in report], ['succeeded', false]);
    });
  });

  describe('the plan stops paying', () => {
    for (const { given, text, reason } of [
      { given: 'Token invalid', text: REFUSED, reason: 'refused' },
      { given: 'Token expired', text: 'Failed to authenticate. API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.', reason: 'refused' },
      { given: 'Token revoked', text: 'Failed to authenticate: OAuth token revoked. Set CLAUDE_CODE_OAUTH_TOKEN to a new token from `claude setup-token`, or unset it and run `claude auth login`.', reason: 'refused' },
      { given: '5-hour limit', text: LIMIT, reason: 'limit' },
      { given: 'Limit without a name', text: "You've hit your limit · resets 10:19am (UTC) Resets at 12/23/2026, 10:19:47 AM UTC.", reason: 'limit' },
      { given: 'Spend limit', text: "You've hit your monthly spend limit · /usage-credits to raise it", reason: 'limit' },
      { given: 'No extra usage', text: "You're out of extra usage", reason: 'limit' },
      { given: 'No credits', text: "You're out of usage credits. Run /usage-credits to continue or switch models with /model.", reason: 'limit' },
      { given: 'Org out of usage', text: 'Your org is out of usage · contact your admin', reason: 'limit' },
      { given: 'Organization out of credits', text: 'Your organization is out of usage credits. Contact your admin to add more.', reason: 'limit' },
      { given: 'Used organization out of credits', text: "The organization you're using is out of usage credits for Claude Code · Whoever manages its billing can add credits", reason: 'limit' },
      { given: 'Included usage used', text: "You've used your included Fable usage for this week.", reason: 'limit' },
      { given: 'Usage limit', text: 'Claude AI usage limit reached', reason: 'limit' },
      { given: 'No API credit', text: 'Credit balance is too low', reason: 'limit' },
      { given: 'Unlisted words with a reset time', text: 'Come back later. Resets at 12/23/2026, 10:19:47 AM UTC.', reason: 'limit' },
      { given: 'Weekly limit', text: "You've hit your weekly limit · resets Dec 25 at 10:37am (Asia/Jerusalem) Resets at 12/25/2026, 10:37:00 AM GMT+2.", reason: 'limit' },
    ]) {
      it(`${given}: the run fails with the reason, hands over no plan, and LiteLLM is not called`, async () => {
        process.env.FAKE_PLAN_ERROR = text;

        const { report, starts }: Ended = await finish();

        assert.deepEqual(modelsOf(starts), [ON_PLAN]);
        assert.deepEqual([gateway.requests.length, pathsAsked('/v1/artifacts').length], [0, 0]);
        assert.deepEqual([report.status, report.error, report.fallback_reason], ['failed', `opencode exited with code 1: ${text}`, reason]);
      });
    }
  });

  describe('the run fails for another reason', () => {
    for (const { text } of [
      { text: 'API Error: Server is temporarily limiting requests (not your usage limit) · Number of requests has exceeded your rate limit' },
      { text: 'API Error: 400 something odd' },
      { text: 'Model unavailable: claude-agent/opus' },
    ]) {
      it(`${text}: says no reason of the plan`, async () => {
        process.env.FAKE_PLAN_ERROR = text;

        const { report }: Ended = await finish();

        assert.deepEqual([report.status, report.error, 'fallback_reason' in report], ['failed', `opencode exited with code 1: ${text}`, false]);
      });
    }

    it('It times out: says no reason of the plan', async () => {
      box = createBox({ AGENT_TIMEOUT: '1' });
      process.env.FAKE_OPENCODE_SCENARIO = 'hang';

      const { report }: Ended = await finish();

      assert.deepEqual([report.status, report.error, 'fallback_reason' in report], ['failed', 'the agent timed out after 1s', false]);
    });
  });

  describe('the shell of the model', () => {
    it('env does not show the token, and the run goes on', async () => {
      process.env.FAKE_COMMAND = 'env';

      const { report }: Ended = await finish();
      const events: string = readFileSync(join(box.dir, 'out', 'events.jsonl'), 'utf8');

      assert.match(events, /LLM_BASE_URL=/);
      assert.equal(events.includes(TOKEN), false);
      assert.equal(report.status, 'succeeded');
    });

    for (const { command } of [
      { command: `echo "it's" 'a "b"' $HOME \\$HOME` },
      { command: 'printf "b\\na\\n" | sort | head -n 1' },
      { command: 'echo out; echo err >&2; exit 3' },
      { command: '[[ abc == a* ]] && echo bash' },
    ]) {
      it(`gives the output and exit code of the normal shell: ${command}`, () => {
        const [ours, normal]: Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr'>[] = [SHELL, '/bin/bash'].map((shell) => {
          const { status, stdout, stderr }: SpawnSyncReturns<string> = spawnSync(shell, ['-c', command], { encoding: 'utf8' });

          return { status, stdout, stderr };
        });

        assert.deepEqual(ours, normal);
      });
    }
  });

  describe('a malformed run code', () => {
    for (const { code } of [{ code: 'abc123' }, { code: 'g'.repeat(64) }, { code: `${RUN_CODE}0` }, { code: `${RUN_CODE}\n` }]) {
      it(`is refused, and not printed: ${JSON.stringify(code)}`, () => {
        assert.throws(() => loadSettings({ AGENT_TYPE: 'plan', RUN_ID: 'plan-1', RUN_CODE: code }), { message: 'invalid RUN_CODE: it must be 64 lower-case hex characters, or empty' });
      });
    }
  });
});
