import { artifactRoutes, captureLog, forgeInstructions, forgeReportAnswer, githubAppRoutes, isMessages, isReport, messagesRoutes } from './helpers.ts';
import type { AgentModel, NamedModels, RunModels, SubagentSetting } from '../src/engine/types.ts';
import { mockServer, offers, runFake, RUN_IDS, sandbox, TICKET_ID } from './helpers.ts';
import type { Answer, Ended, MockServer, Recorded, Sandbox } from './helpers.ts';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { describeModels, resolveModels } from '../src/engine/run-models.ts';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import assert from 'assert/strict';
import { join } from 'path';

describe('The models of a run', () => {
  const RUN_PATH: string = `/v1/tickets/${TICKET_ID}/runs/${RUN_IDS.plan}`;
  const TASK: string = 'Add an order status endpoint.';
  const WORKER: string = 'claude-worker';
  const SUB: string = 'claude-sub';
  const OTHER: string = 'other-model';

  let instructions: Record<string, unknown>;
  let gateway: MockServer;
  let github: MockServer;
  let forge: MockServer;
  let box: Sandbox;
  // NOTE: false for a gateway without the Anthropic Messages API
  let servesMessages: boolean;

  const lastReport = (): Recorded['body'] => forge.requests.findLast(isReport)?.body;
  const metaFile = (name: string): string => join(box.dir, 'meta', name);

  function readMeta(name: string): string | null {
    const file: string = metaFile(name);
    const text: string | null = existsSync(file) ? readFileSync(file, 'utf8') : null;

    return text;
  }

  function createBox(extra: Record<string, string> = {}): Sandbox {
    const created: Sandbox = sandbox('plan', { GITHUB_API_URL: github.url, FORGE_API_URL: forge.url, LLM_BASE_URL: `${gateway.url}/v1`, TICKET_ID, ...extra });

    return created;
  }

  before(async () => {
    const offered: (request: Recorded) => Answer | undefined = offers([WORKER, SUB, OTHER]);
    const catalog: object[] = [{ full_name: 'acme/orders', topics: [], default_branch: 'main', archived: false }];
    github = await mockServer(githubAppRoutes, ({ path }) => (path.startsWith('/installation/repositories') ? { body: { repositories: catalog } } : undefined));
    gateway = await mockServer(offered, (request) => (servesMessages ? messagesRoutes(request) : undefined));
    forge = await mockServer(artifactRoutes, (request) => {
      if (request.path === `${RUN_PATH}/instructions`) return { body: instructions };
      if (request.path === `${RUN_PATH}/ai-credentials/claude`) return { body: { token: 'sk-ant-oat01-made-up-for-tests' } };
      const report: Answer | undefined = request.path === RUN_PATH ? forgeReportAnswer(request) : undefined;

      return report;
    });
  });

  beforeEach(() => {
    forge.requests.length = 0;
    github.requests.length = 0;
    gateway.requests.length = 0;
    servesMessages = true;
    instructions = forgeInstructions(TASK);
    box = createBox();
  });

  afterEach(() => {
    delete process.env.FAKE_OPENCODE_STARTS;
  });

  after(async () => {
    await Promise.all([github.close(), gateway.close(), forge.close()]);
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
        const listed: SubagentSetting[] | null = saved ? JSON.parse(saved) : null;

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

  describe('what a subagent gets', () => {
    const worker: AgentModel = { model: WORKER, effort: 'high' };

    for (const { given, named, expected } of [
      { given: 'a model and an effort: both', named: { model: SUB, effort: 'low' }, expected: { model: SUB, effort: 'low' } },
      { given: 'only a model: that model with no effort', named: { model: SUB }, expected: { model: SUB } },
      { given: 'only the worker\'s own model: that model with no effort', named: { model: WORKER }, expected: { model: WORKER } },
      { given: 'only an effort: the worker\'s model with it', named: { effort: 'low' }, expected: { model: WORKER, effort: 'low' } },
      { given: 'neither: the worker\'s model and effort', named: {}, expected: { model: WORKER, effort: 'high' } },
    ] as const) {
      it(given, () => {
        const models: RunModels = resolveModels({ worker, subagents: [{ name: 'standards', ...named }] });

        assert.deepEqual(models, { worker, subagents: [{ name: 'standards', ...expected }] });
      });
    }

    it('neither, and the worker has no effort: the worker\'s model with no effort', () => {
      const models: RunModels = resolveModels({ worker: { model: WORKER }, subagents: [{ name: 'standards' }] });

      assert.deepEqual(models, { worker: { model: WORKER }, subagents: [{ name: 'standards', model: WORKER }] });
    });

    for (const { given, named, expected } of [
      { given: 'is the worker\'s when forge names none', named: { worker: { model: WORKER }, subagents: [{ name: 'a' }, { name: 'b', model: SUB }] }, expected: { worker: { model: WORKER, effort: 'medium' }, subagents: [{ name: 'a', model: WORKER, effort: 'medium' }, { name: 'b', model: SUB }] } },
      { given: 'gives way to forge\'s', named: { worker, subagents: [{ name: 'a' }] }, expected: { worker, subagents: [{ name: 'a', model: WORKER, effort: 'high' }] } },
      { given: 'is not used without subagents', named: { worker: { model: WORKER }, subagents: [] }, expected: { worker: { model: WORKER }, subagents: [] } },
    ] satisfies { given: string; named: NamedModels; expected: RunModels }[]) {
      it(`the deployment's effort ${given}`, () => {
        const models: RunModels = resolveModels(named, 'medium');

        assert.deepEqual(models, expected);
      });
    }

    it('the log line names every model and effort, and no effort for an agent without one', () => {
      const text: string = describeModels({
        worker: { model: 'claude-opus-5-5', effort: 'high' },
        subagents: [{ name: 'dod_scope_checker', model: 'claude-sonnet-5-5', effort: 'low' }, { name: 'cost_estimator', model: 'claude-opus-5-5', effort: 'high' }, { name: 'standards', model: 'claude-haiku-5-5' }],
      });

      assert.equal(text, 'model=claude-opus-5-5 effort=high subagents=[dod_scope_checker=claude-sonnet-5-5#low cost_estimator=claude-opus-5-5#high standards=claude-haiku-5-5]');
    });
  });

  describe('what OpenCode is started with', () => {
    interface Entry {
      settings?: Record<string, unknown>;
      variants?: object[];
      package?: string;
    }

    interface Started {
      models: Record<string, Entry>;
      agents: Record<string, object> | undefined;
      // NOTE: the value of --model
      model: string;
      // NOTE: the line of the log that names the models
      line: string;
      log: string;
    }

    const RUN_CODE: string = '0123456789abcdef'.repeat(4);
    const agent = (name: string, model: string): object => ({ description: `The agent ${name} of this run's instructions`, mode: 'subagent', model });
    const deployed = (options: object): Record<string, string> => ({ LLM_MODEL_OPTIONS: JSON.stringify(options) });

    async function start(extra: Record<string, unknown>, env: Record<string, string> = {}): Promise<Started> {
      instructions = forgeInstructions(TASK, {}, { model: WORKER, ...extra });
      box = createBox({ LLM_API: 'anthropic', ...env });
      await prepare(box.settings());

      const { log }: Ended = await runFake(box, { FAKE_OPENCODE_SCENARIO: 'plan', FAKE_PLAN_JSON: JSON.stringify({ title: 'Order status', repositories: ['acme/orders'] }) });
      const { providers, agents }: { providers: Record<string, { models: Record<string, Entry> }>; agents?: Record<string, object> } = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
      const { argv }: { argv: string[] } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
      const models: Record<string, Entry> = Object.values(providers)[0]?.models ?? {};
      const model: string = argv[argv.indexOf('--model') + 1] ?? '';
      const line: string = log.split('\n').find((text) => text.startsWith('[agent] type=')) ?? '';

      return { models, agents, model, line, log };
    }

    for (const { api, setting } of [{ api: 'anthropic', setting: 'effort' }, { api: 'openai', setting: 'reasoningEffort' }]) {
      it(`registers every model with the efforts it is used with, and every subagent with its model: ${api}`, async () => {
        const subagents: object[] = [{ name: 'a', model: SUB, effort: 'low' }, { name: 'b', model: SUB, effort: 'max' }, { name: 'c', model: OTHER }, { name: 'd', effort: 'low' }, { name: 'e' }, { name: 'f', model: WORKER }];
        const variant = (id: string): object => ({ id, settings: { [setting]: id } });
        const { models, agents, model, line }: Started = await start({ effort: 'high', subagents }, { LLM_API: api });
        const variants: (object[] | undefined)[] = [WORKER, SUB, OTHER].map((name) => models[name]?.variants);

        assert.deepEqual(Object.keys(models), [WORKER, SUB, OTHER]);
        assert.deepEqual(variants, [[variant('high'), variant('low')], [variant('low'), variant('max')], undefined]);
        assert.deepEqual(agents, {
          a: agent('a', `gateway/${SUB}#low`),
          b: agent('b', `gateway/${SUB}#max`),
          c: agent('c', `gateway/${OTHER}`),
          d: agent('d', `gateway/${WORKER}#low`),
          e: agent('e', `gateway/${WORKER}#high`),
          f: agent('f', `gateway/${WORKER}`),
        });

        assert.equal(model, `gateway/${WORKER}#high`);
        assert.match(line, /^\[agent\] type=plan model=claude-worker effort=high subagents=\[a=claude-sub#low b=claude-sub#max c=other-model d=claude-worker#low e=claude-worker#high f=claude-worker\] skills=\[.*\]$/);
      });
    }

    it('gives an older forge\'s run the config, the arguments and the log line it always had', async () => {
      const { models, agents, model, line }: Started = await start({}, deployed({ settings: { reasoningEffort: 'medium', timeout: 5 } }));

      assert.deepEqual([models, agents, model], [{ [WORKER]: { settings: { effort: 'medium', timeout: 5 } } }, undefined, `gateway/${WORKER}`]);
      assert.match(line, /^\[agent\] type=plan model=claude-worker skills=\[.*\]$/);
    });

    it('gives the worker its effort in a run without subagents, and keeps the deployment\'s options', async () => {
      const { models, agents, model }: Started = await start({ effort: 'high', subagents: [] }, deployed({ settings: { reasoningEffort: 'medium' } }));

      assert.deepEqual(models, { [WORKER]: { settings: { effort: 'medium' }, variants: [{ id: 'high', settings: { effort: 'high' } }] } });
      assert.deepEqual([agents, model], [undefined, `gateway/${WORKER}#high`]);
    });

    for (const { api, setting } of [{ api: 'anthropic', setting: 'effort' }, { api: 'openai', setting: 'reasoningEffort' }]) {
      it(`takes the deployment's effort out of every model, and makes it the worker's: ${api}`, async () => {
        const options: Record<string, string> = deployed({ limit: { context: 1 }, settings: { reasoningEffort: 'medium', timeout: 5 } });
        const { models, agents, model }: Started = await start({ subagents: [{ name: 'a', model: OTHER }, { name: 'b' }] }, { LLM_API: api, ...options });

        assert.deepEqual(models[OTHER], { limit: { context: 1 }, settings: { timeout: 5 } });
        assert.deepEqual([models[WORKER]?.settings, models[WORKER]?.variants], [{ timeout: 5 }, [{ id: 'medium', settings: { [setting]: 'medium' } }]]);
        assert.deepEqual(agents, { a: agent('a', `gateway/${OTHER}`), b: agent('b', `gateway/${WORKER}#medium`) });
        assert.equal(model, `gateway/${WORKER}#medium`);
      });
    }

    it('lets forge\'s effort for the worker win over the deployment\'s, and leaves out settings that held nothing else', async () => {
      const { models, model }: Started = await start({ effort: 'low', subagents: [{ name: 'a', model: SUB }] }, deployed({ settings: { reasoningEffort: 'medium' } }));

      assert.deepEqual(models, { [WORKER]: { variants: [{ id: 'low', settings: { effort: 'low' } }] }, [SUB]: {} });
      assert.equal(model, `gateway/${WORKER}#low`);
    });

    it('keeps the variants of the deployment, which win over its own with the same id', async () => {
      const variants: object[] = [{ id: 'fast', settings: { speed: 'fast' } }, { id: 'low', settings: { effort: 'low', budget: 1 } }];
      const { models }: Started = await start({ effort: 'high', subagents: [{ name: 'a', effort: 'low' }] }, deployed({ variants }));

      assert.deepEqual(models, { [WORKER]: { variants: [...variants, { id: 'high', settings: { effort: 'high' } }] } });
    });

    it('names the effort of the deployment\'s variants as each model\'s API reads it', async () => {
      const variants: object[] = [{ id: 'high', settings: { reasoningEffort: 'high', budget: 1 } }, { id: 'low', settings: { effort: 'low' } }];
      const { models }: Started = await start({ effort: 'high', subagents: [{ name: 'a', model: OTHER, effort: 'low' }] }, { LLM_API: 'auto', ...deployed({ variants }) });

      assert.deepEqual(models[WORKER]?.variants, [{ id: 'high', settings: { effort: 'high', budget: 1 } }, { id: 'low', settings: { effort: 'low' } }]);
      assert.deepEqual(models[OTHER]?.variants, [{ id: 'high', settings: { reasoningEffort: 'high', budget: 1 } }, { id: 'low', settings: { reasoningEffort: 'low' } }]);
    });

    it('does the same on an AI plan, without the deployment\'s options and without the gateway', async () => {
      const env: Record<string, string> = { RUN_CODE, ...deployed({ limit: { context: 1 }, settings: { reasoningEffort: 'medium' } }) };
      const { models, agents, model, line }: Started = await start({ effort: 'high', subagents: [{ name: 'a', model: SUB, effort: 'low' }, { name: 'b', model: SUB }, { name: 'c' }] }, env);

      assert.deepEqual(models, { [WORKER]: { variants: [{ id: 'high', settings: { effort: 'high' } }] }, [SUB]: { variants: [{ id: 'low', settings: { effort: 'low' } }] } });
      assert.deepEqual(agents, { a: agent('a', `claude-agent/${SUB}#low`), b: agent('b', `claude-agent/${SUB}`), c: agent('c', `claude-agent/${WORKER}#high`) });
      assert.deepEqual([model, gateway.requests.length], [`claude-agent/${WORKER}#high`, 0]);
      assert.match(line, /^\[agent\] type=plan model=claude-worker effort=high subagents=\[a=claude-sub#low b=claude-sub c=claude-worker#high\] skills=\[.*\]$/);
    });

    it('starts every subagent on an AI plan without the settings of the gateway', async () => {
      const subagents: object[] = [{ name: 'a', model: SUB, effort: 'low' }, { name: 'b', model: SUB }, { name: 'c' }];
      const { agents, model }: Started = await start({ effort: 'high', subagents }, { RUN_CODE, LLM_BASE_URL: '', LLM_API_KEY: '' });

      assert.deepEqual(agents, { a: agent('a', `claude-agent/${SUB}#low`), b: agent('b', `claude-agent/${SUB}`), c: agent('c', `claude-agent/${WORKER}#high`) });
      assert.deepEqual([model, lastReport().status, gateway.requests.length], [`claude-agent/${WORKER}#high`, 'succeeded', 0]);
    });

    it('does not make the deployment\'s effort the worker\'s on an AI plan', async () => {
      const { models, model }: Started = await start({ subagents: [{ name: 'a' }] }, { RUN_CODE, ...deployed({ settings: { reasoningEffort: 'medium' } }) });

      assert.deepEqual([models, model], [{ [WORKER]: {} }, `claude-agent/${WORKER}`]);
    });

    for (const { name, content, needs } of [
      { name: 'subagents.json', content: '[{"name":', needs: 'a list of subagents, each with a name, as prepare saves them' },
      { name: 'subagents.json', content: '[{"model":"claude-sub"}]', needs: 'a list of subagents, each with a name, as prepare saves them' },
      { name: 'effort', content: 'huge', needs: 'one of low, medium, high, xhigh, max, as prepare saves it' },
    ]) {
      it(`fails the run and names the file when ${name} holds ${content}`, async () => {
        const message: string = `${metaFile(name)} is not usable: it needs ${needs}`;
        await prepare(box.settings());
        writeFileSync(metaFile(name), content);

        await assert.rejects(run(box.settings()), { message });

        assert.deepEqual([lastReport().status, lastReport().error], ['failed', message]);
      });
    }

    describe('on which API of the gateway', () => {
      const OPENAI: string = '@opencode/ai/providers/openai-compatible';
      const ANTHROPIC: string = '@opencode/ai/providers/anthropic';
      const url = (): string => `${gateway.url}/v1/messages`;
      const routeChecks = (): number => gateway.requests.filter(isMessages).length;
      const packagesOf = (models: Record<string, Entry>): Record<string, string | undefined> => Object.fromEntries(Object.entries(models).map(([name, entry]) => [name, entry.package]));
      const apiLines = (log: string): string[] => log.split('\n').filter((line) => line.startsWith('[agent] LLM API:'));

      it('auto: a Claude worker with another model beside it uses both, and the efforts go under each one\'s name', async () => {
        const { models, log }: Started = await start({ effort: 'high', subagents: [{ name: 'a', model: OTHER, effort: 'low' }, { name: 'b', model: SUB }] }, { LLM_API: 'auto' });

        assert.deepEqual(models, {
          [WORKER]: { variants: [{ id: 'high', settings: { effort: 'high' } }] },
          [OTHER]: { package: OPENAI, variants: [{ id: 'low', settings: { reasoningEffort: 'low' } }] },
          [SUB]: {},
        });

        assert.deepEqual([routeChecks(), apiLines(log)], [1, [`[agent] LLM API: Anthropic Messages (${url()})`, `[agent] LLM API: OpenAI-compatible for ${OTHER}`]]);
      });

      it('auto: a worker on another model with Claude subagents checks the route once', async () => {
        const subagents: object[] = [{ name: 'a', model: SUB, effort: 'low' }, { name: 'b', model: 'claude-worker' }];
        const { models, model }: Started = await start({ model: OTHER, subagents }, { LLM_API: 'auto', ...deployed({ settings: { reasoningEffort: 'medium' } }) });

        assert.deepEqual(models, {
          [OTHER]: { variants: [{ id: 'medium', settings: { reasoningEffort: 'medium' } }] },
          [SUB]: { package: ANTHROPIC, variants: [{ id: 'low', settings: { effort: 'low' } }] },
          [WORKER]: { package: ANTHROPIC },
        });

        assert.deepEqual([model, routeChecks()], [`gateway/${OTHER}#medium`, 1]);
      });

      it('auto: without a Claude model the route is not checked', async () => {
        const { models, log }: Started = await start({ model: OTHER, subagents: [{ name: 'a', effort: 'low' }] }, { LLM_API: 'auto' });

        assert.deepEqual([packagesOf(models), routeChecks(), apiLines(log)], [{ [OTHER]: undefined }, 0, []]);
      });

      it('auto: request fields of the deployment keep every model on the OpenAI-compatible API, also when only a subagent is on Claude', async () => {
        const body: object = { reasoning_effort: 'low' };
        const { models, log }: Started = await start({ model: OTHER, subagents: [{ name: 'a', model: SUB }] }, { LLM_API: 'auto', ...deployed({ body }) });
        const [line = '']: string[] = apiLines(log);

        assert.deepEqual(models, { [OTHER]: { body }, [SUB]: { body, compatibility: { cacheFormat: 'anthropic' } } });
        assert.deepEqual([routeChecks(), apiLines(log).length], [0, 1]);
        assert.ok(line.includes('LLM_MODEL_OPTIONS holds request fields (body)'), line);
      });

      it('auto: a gateway without the Anthropic Messages API serves every model over the other one', async () => {
        servesMessages = false;
        const { models, log }: Started = await start({ model: OTHER, subagents: [{ name: 'a', model: SUB, effort: 'low' }] }, { LLM_API: 'auto' });

        assert.deepEqual(models, { [OTHER]: {}, [SUB]: { compatibility: { cacheFormat: 'anthropic' }, variants: [{ id: 'low', settings: { reasoningEffort: 'low' } }] } });
        assert.deepEqual([routeChecks(), apiLines(log).length], [1, 1]);
      });

      it('an API the deployment names is the one of every model', async () => {
        const { models, log }: Started = await start({ subagents: [{ name: 'a', model: OTHER }] }, { LLM_API: 'anthropic' });

        assert.deepEqual([packagesOf(models), apiLines(log)], [{ [WORKER]: undefined, [OTHER]: undefined }, [`[agent] LLM API: Anthropic Messages (${url()})`]]);
      });

      it('a package of the deployment\'s options wins', async () => {
        const { models }: Started = await start({ subagents: [{ name: 'a', model: OTHER }] }, { LLM_API: 'auto', ...deployed({ package: 'our-package' }) });

        assert.deepEqual(packagesOf(models), { [WORKER]: 'our-package', [OTHER]: 'our-package' });
      });
    });

    for (const { given, subagents, missing } of [
      { given: 'one model', subagents: [{ name: 'a', model: 'gone' }, { name: 'b', model: 'claude-sub' }], missing: "model 'gone' is" },
      { given: 'two models', subagents: [{ name: 'a', model: 'gone' }, { name: 'b', model: 'lost' }], missing: "models 'gone', 'lost' are" },
    ]) {
      it(`fails before OpenCode starts when the gateway does not offer ${given} of the subagents`, async () => {
        const record: string = join(box.dir, 'starts.ndjson');
        const message: string = `${missing} not offered by the LLM gateway at ${gateway.url}/v1 (offered: ${WORKER}, ${SUB}, ${OTHER})`;
        instructions = forgeInstructions(TASK, {}, { model: WORKER, subagents });
        await prepare(box.settings());
        process.env.FAKE_OPENCODE_STARTS = record;

        await assert.rejects(run(box.settings()), { message });

        assert.deepEqual([lastReport().status, lastReport().error, existsSync(record)], ['failed', message, false]);
      });
    }

    it('fails when the gateway does not answer', async () => {
      const down: string = 'http://127.0.0.1:1/v1';
      instructions = forgeInstructions(TASK, {}, { model: OTHER, subagents: [{ name: 'a' }] });
      box = createBox({ LLM_BASE_URL: down });
      await prepare(box.settings());

      await assert.rejects(run(box.settings()), { message: `the LLM gateway is not reachable at ${down}: fetch failed` });
    });
  });
});
