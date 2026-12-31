import { artifactRoutes, forgeInstructions, forgeReportAnswer, githubAppRoutes, mockServer, RUN_IDS, sandbox, streamingGateway, TICKET_ID } from './helpers.ts';
import type { Answer, MockServer, ModelAnswer, Recorded, Sandbox, StreamingGateway } from './helpers.ts';
import type { ForgeMcpServer, RunModels, SubagentSetting } from '../src/engine/types.ts';
import { childEnv, runOpenCode, writeOpenCodeConfig } from '../src/engine/opencode.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { after, afterEach, before, describe, it } from 'node:test';
import type { Settings } from '../src/engine/settings.ts';
import type { SpawnSyncReturns } from 'child_process';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import { spawnSync } from 'child_process';
import type { AddressInfo } from 'net';
import { createServer } from 'http';
import type { Server } from 'http';
import assert from 'assert/strict';
import { join } from 'path';

// NOTE: what the real OpenCode sends the gateway: it starts a subagent whose model or effort it cannot use on the worker's, without an error
describe('The real OpenCode', () => {
  interface Sent {
    path: string;
    model: string;
    // NOTE: undefined when the request has no effort field
    effort: string | undefined;
  }

  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const DOCKERFILE: URL = new URL('../Dockerfile', import.meta.url);
  const TIMEOUT_MS: number = 120_000;
  // NOTE: made-up names: in a pod of the agent, OpenCode merges that pod's own config, whose model entries can hold an effort
  const WORKER: string = 'claude-made-up-worker';
  const SUB: string = 'claude-made-up-sub';
  const OTHER: string = 'made-up-other';
  const TASK: string = 'TASK-OF-THE-WORKER';
  const MESSAGES: string = '/v1/messages';
  const COMPLETIONS: string = '/v1/chat/completions';
  const POD_CONFIG: string = '/etc/opencode/opencode.json';
  const OPENAI_PACKAGE: string = '@opencode/ai/providers/openai-compatible';
  const environment: NodeJS.ProcessEnv = { ...process.env };
  const wanted: string = /^ARG OPENCODE_VERSION=(.+)$/m.exec(readFileSync(DOCKERFILE, 'utf8'))?.[1] ?? '';
  const asked: SpawnSyncReturns<string> = spawnSync('opencode', ['--version'], { encoding: 'utf8' });
  const installed: string = /v?(\d+\.\d+\.\d+\S*)/.exec(asked.stdout ?? '')?.[1] ?? 'none';
  const problem: string = installed === wanted ? '' : `needs OpenCode ${wanted}, the version of the Dockerfile; installed: ${installed}`;
  // NOTE: CI installs that version, so there a missing one is a failure and not a reason to skip
  const skip: string | false = problem && !process.env.CI ? problem : false;

  let instructions: Record<string, unknown>;
  let subagents: SubagentSetting[];
  // NOTE: what the worker runs in its shell before it answers, or ''
  let command: string = '';
  // NOTE: the Code Mode script the worker runs before it answers, or ''
  let script: string = '';
  let gateway: StreamingGateway;
  let github: MockServer;
  let forge: MockServer;

  const markerOf = (name: string): string => `PROMPT-FOR-${name}.`;
  const isUser = ({ role }: { role: string }): boolean => role === 'user';
  const isWorker = (agent: string): boolean => agent === 'worker';

  // NOTE: by the first message of the conversation, as the worker's later ones quote the prompts it gave
  function agentOf({ body }: Recorded): string {
    const first: string = JSON.stringify(body.messages.find(isUser));
    const name: string | undefined = subagents.find((subagent) => first.includes(markerOf(subagent.name)))?.name;
    const agent: string = name ?? (first.includes(TASK) ? 'worker' : 'unknown');

    return agent;
  }

  function answerOf(request: Recorded): ModelAnswer {
    const ran: boolean = JSON.stringify(request.body.messages).includes('"tool_result"');
    if (command) return ran ? { text: 'Done.' } : { calls: [{ name: 'shell', input: { command, description: 'A command' } }] };
    if (script) return ran ? { text: 'Done.' } : { calls: [{ name: 'execute', input: { code: script } }] };
    const started: boolean = JSON.stringify(request.body.messages).includes(markerOf(subagents[0]?.name ?? ''));
    const agent: string = agentOf(request);
    if (!isWorker(agent) || started) return { text: 'Done.' };
    const calls: ModelAnswer['calls'] = subagents.map(({ name }) => ({ name: 'subagent', input: { agent: name, description: 'A check', prompt: markerOf(name) } }));

    return { calls };
  }

  // NOTE: what one agent sent, each different request once, so an agent with one entry sent the same in all of them
  function sentBy(agent: string): Sent[] {
    const all: string[] = gateway.requests
      .filter((request) => agentOf(request) === agent)
      .map(({ path, body }) => JSON.stringify([path, body.model, body.output_config?.effort ?? body.reasoning_effort]));

    const sent: Sent[] = [...new Set(all)].map((one) => {
      const [path, model, effort]: [string, string, string | null] = JSON.parse(one);
      const parsed: Sent = { path, model, effort: effort ?? undefined };

      return parsed;
    });

    return sent;
  }

  function sentByAgent(): Record<string, Sent[]> {
    const all: string[] = gateway.requests.map(agentOf);
    const agents: string[] = [...new Set(all)];
    const entries: [string, Sent[]][] = agents.map((agent) => [agent, sentBy(agent)]);
    const sent: Record<string, Sent[]> = Object.fromEntries(entries);

    return sent;
  }

  async function runWith(extra: Record<string, unknown>, env: Record<string, string>): Promise<Record<string, Sent[]>> {
    const box: Sandbox = sandbox('plan', { GITHUB_API_URL: github.url, FORGE_API_URL: forge.url, LLM_BASE_URL: `${gateway.url}/v1`, OPENCODE_BIN: 'opencode', AGENT_TIMEOUT: '90', TICKET_ID, ...env });
    const output: string = join(box.dir, 'workspace', '_output');
    instructions = forgeInstructions(TASK, {}, { model: WORKER, ...extra, subagents });
    gateway.requests.length = 0;
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'plan.md'), '## Goal\nAdd it.\n');
    writeFileSync(join(output, 'plan.json'), JSON.stringify({ title: 'Order status', repositories: ['acme/orders'] }));
    for (const name of Object.keys(process.env).filter((variable) => variable.startsWith('OPENCODE'))) delete process.env[name];
    Object.assign(process.env, { OPENCODE_CONFIG: join(box.dir, 'etc-opencode', 'opencode.json'), OPENCODE_DISABLE_MODELS_FETCH: '1' });

    await prepare(box.settings());
    await run(box.settings());
    const sent: Record<string, Sent[]> = sentByAgent();

    return sent;
  }

  before(async () => {
    const catalog: object[] = [{ full_name: 'acme/orders', topics: [], default_branch: 'main', archived: false }];
    github = await mockServer(githubAppRoutes, ({ path }) => (path.startsWith('/installation/repositories') ? { body: { repositories: catalog } } : undefined));
    gateway = await streamingGateway([WORKER, SUB, OTHER], answerOf);
    forge = await mockServer(artifactRoutes, (request) => {
      if (request.path === `${RUN_PATH}/instructions`) return { body: instructions };
      const report: Answer | undefined = request.path === RUN_PATH ? forgeReportAnswer(request) : undefined;

      return report;
    });
  });

  afterEach(() => {
    command = '';
    script = '';
    process.env = { ...environment };
  });

  after(async () => {
    await Promise.all([github.close(), gateway.close(), forge.close()]);
  });

  it('is the version of the image', { skip }, () => {
    assert.equal(problem, '');
  });

  for (const { api, path, podOptions } of [
    { api: 'anthropic', path: MESSAGES, podOptions: {} },
    // NOTE: the package in the config of an agent's pod wins over the test's, so there each model names its own
    { api: 'openai', path: COMPLETIONS, podOptions: existsSync(POD_CONFIG) ? { package: OPENAI_PACKAGE } : {} },
  ]) {
    it(`sends each agent's own model and effort: ${api}`, { skip, timeout: TIMEOUT_MS }, async () => {
      subagents = [{ name: 'both', model: SUB, effort: 'low' }, { name: 'other_model', model: SUB }, { name: 'same_model', model: WORKER }, { name: 'only_effort', effort: 'low' }, { name: 'only_name' }];

      const sent: Record<string, Sent[]> = await runWith({ effort: 'high' }, { LLM_API: api, LLM_MODEL_OPTIONS: JSON.stringify(podOptions) });

      assert.deepEqual(sent, {
        worker: [{ path, model: WORKER, effort: 'high' }],
        both: [{ path, model: SUB, effort: 'low' }],
        other_model: [{ path, model: SUB, effort: undefined }],
        same_model: [{ path, model: WORKER, effort: undefined }],
        only_effort: [{ path, model: WORKER, effort: 'low' }],
        only_name: [{ path, model: WORKER, effort: 'high' }],
      });
    });

    it(`sends the deployment's effort for the worker only, and not for a subagent with a model: ${api}`, { skip, timeout: TIMEOUT_MS }, async () => {
      subagents = [{ name: 'other_model', model: SUB }, { name: 'only_name' }];

      const sent: Record<string, Sent[]> = await runWith({}, { LLM_API: api, LLM_MODEL_OPTIONS: JSON.stringify({ ...podOptions, settings: { reasoningEffort: 'medium' } }) });

      assert.deepEqual(sent, {
        worker: [{ path, model: WORKER, effort: 'medium' }],
        other_model: [{ path, model: SUB, effort: undefined }],
        only_name: [{ path, model: WORKER, effort: 'medium' }],
      });
    });
  }

  // NOTE: OpenCode pastes {env:NAME} into the config's JSON text, which the engine's escaping counts on
  it('calls an MCP server of forge with its token as it is', { skip, timeout: TIMEOUT_MS }, async () => {
    const token: string = 'made-up-"quote"-\\back\\n-{env:HOME}-token';
    const received: unknown[] = [];
    const mcp: Server = createServer((request, response) => {
      received.push(request.headers['x-api-key']);
      response.writeHead(401).end();
    });

    await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve));
    const address: AddressInfo | string | null = mcp.address();
    assert.ok(typeof address === 'object' && address);
    const { port }: AddressInfo = address;
    const servers: ForgeMcpServer[] = [{ name: 'docs', url: `http://127.0.0.1:${port}/mcp`, header: 'X-API-Key', prefix: 'Key ', token }];
    const box: Sandbox = sandbox('plan', { LLM_BASE_URL: `${gateway.url}/v1`, OPENCODE_BIN: 'opencode', LLM_MODEL: WORKER, AGENT_TIMEOUT: '90' });
    const settings: Settings = box.settings();
    const models: RunModels = { worker: { model: WORKER }, subagents: [] };
    subagents = [];
    for (const name of Object.keys(process.env).filter((variable) => variable.startsWith('OPENCODE'))) delete process.env[name];
    Object.assign(process.env, { OPENCODE_CONFIG: join(box.dir, 'etc-opencode', 'opencode.json'), OPENCODE_DISABLE_MODELS_FETCH: '1' });

    const env: NodeJS.ProcessEnv = childEnv(settings, '', '', servers);
    const names: string[] = writeOpenCodeConfig(settings, [], env, '', models, 'openai', servers);
    await runOpenCode(settings, models.worker, TASK, env, names, '', [token], () => undefined);
    mcp.closeAllConnections();
    mcp.close();

    assert.deepEqual([...new Set(received)], [`Key ${token}`]);
  });

  // NOTE: the command starts a server that lasts, and on a shared database that server takes over the run's session
  it('keeps the session from an opencode command the model runs', { skip, timeout: TIMEOUT_MS }, async () => {
    subagents = [];
    command = 'opencode models >/dev/null 2>&1; sleep 3; opencode service stop >/dev/null 2>&1';

    await runWith({}, { LLM_API: 'anthropic' });

    const restarted: Recorded[] = gateway.requests.filter(({ body }) => JSON.stringify(body.messages).includes('The server restarted'));
    assert.deepEqual(restarted, []);
  });

  // NOTE: on by default since OpenCode 2.7.0: without the rule this script gets the list of sessions
  it("refuses a script's request to OpenCode's own API", { skip, timeout: TIMEOUT_MS }, async () => {
    subagents = [];
    script = 'const answer = await fetch("opencode:///api/session"); return answer.status;';

    await runWith({}, { LLM_API: 'anthropic' });

    const sent: string = JSON.stringify(gateway.requests.map(({ body }) => body.messages));
    assert.match(sent, /Permission denied: opencode_api/);
  });

  it('sends a Claude worker and another model to their own APIs', { skip, timeout: TIMEOUT_MS }, async () => {
    subagents = [{ name: 'with_effort', model: OTHER, effort: 'low' }, { name: 'without_effort', model: OTHER }];

    const sent: Record<string, Sent[]> = await runWith({ effort: 'high' }, { LLM_API: 'auto' });

    assert.deepEqual(sent, {
      worker: [{ path: MESSAGES, model: WORKER, effort: 'high' }],
      with_effort: [{ path: COMPLETIONS, model: OTHER, effort: 'low' }],
      without_effort: [{ path: COMPLETIONS, model: OTHER, effort: undefined }],
    });
  });
});
