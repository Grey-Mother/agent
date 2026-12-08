import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { READ_PERMISSIONS } from '../src/engine/github-app.ts';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import { githubAppRoutes, llmRoutes, mockServer, sandbox } from './helpers.ts';
import type { MockServer, Sandbox } from './helpers.ts';

let github: MockServer;
let llm: MockServer;
let state: MockServer;

const catalog = [
  { full_name: 'acme/Orders', description: 'Order | service', language: 'TypeScript', topics: ['api'], default_branch: 'main', archived: false, pushed_at: '2026-12-01T00:00:00Z' },
  { full_name: 'acme/legacy', description: null, language: null, topics: [], default_branch: 'master', archived: true, pushed_at: null },
];

before(async () => {
  github = await mockServer(githubAppRoutes, (request) =>
    request.path.startsWith('/installation/repositories') ? { body: { repositories: catalog } } : undefined,
  );
  llm = await mockServer(llmRoutes);
  state = await mockServer((request) => (request.method === 'POST' ? { status: 204 } : undefined));
});
after(async () => {
  await Promise.all([github.close(), llm.close(), state.close()]);
});

function planSandbox(extra: Record<string, string> = {}): Sandbox {
  const box = sandbox('plan', { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1`, STATE_API_URL: state.url, STATE_API_TOKEN: 'state-secret', TICKET_ID: 'FAC-12', ...extra });
  writeFileSync(join(box.dir, 'input', 'task'), 'Add an order status endpoint.');
  writeFileSync(join(box.dir, 'context', 'architecture.md'), '# Architecture\n');
  return box;
}

test('plan: prepare mints a read-only token for all repositories and writes the catalog', async () => {
  const box = planSandbox();
  github.requests.length = 0;
  await prepare(box.settings());

  const minted = github.requests.find((r) => r.method === 'POST');
  assert.deepEqual(minted?.body, { permissions: READ_PERMISSIONS });
  assert.equal(statSync(join(box.dir, 'token', 'token')).mode & 0o777, 0o440);
  const reposMd = readFileSync(join(box.dir, 'workspace', '_context', 'REPOS.md'), 'utf8');
  assert.match(reposMd, /\| acme\/Orders \| TypeScript \| Order {3}service \| api \| 2026-12-01 \|/);
  assert.doesNotMatch(reposMd, /legacy/);
  assert.ok(existsSync(join(box.dir, 'workspace', '_context', 'architecture.md')));
  assert.equal(readFileSync(join(box.dir, 'meta', 'task'), 'utf8'), 'Add an order status endpoint.');
  // The plan agent starts from the task: it must not ask the State API for a previous output.
  assert.equal(state.requests.filter((r) => r.method === 'GET').length, 0);
});

test('plan: the run reports started and finished, and the result uses GitHub\'s spelling of repository names', async () => {
  const box = planSandbox();
  await prepare(box.settings());
  state.requests.length = 0;
  process.env.FAKE_OPENCODE_SCENARIO = 'plan';
  process.env.FAKE_PLAN_JSON = JSON.stringify({ title: 'Order status', repos: [{ repo: 'acme/orders', access: 'write', changes: 'Add the endpoint.' }] });
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  process.env.STATE_API_TOKEN = 'must-not-reach-opencode';

  const document = await run(box.settings());

  assert.equal(document.status, 'succeeded');
  assert.equal(document.ticket_id, 'FAC-12');
  assert.equal(document.summary, 'All done.\nSecond line.');
  assert.deepEqual(document.result, {
    title: 'Order status',
    repos: [{ repo: 'acme/Orders', access: 'write', base: null, changes: 'Add the endpoint.' }],
    plan_md: '## Goal\nAdd an order status endpoint.\n',
  });
  assert.deepEqual(document.usage, { model: 'test-model', steps: 2, input_tokens: 1100, output_tokens: 220, reasoning_tokens: 30, cache_read_tokens: 400, cache_write_tokens: 50, cost: 0.3, errors: 0 });

  const [started, finished] = state.requests;
  assert.equal(started?.path, '/v1/tickets/FAC-12/runs/plan-20261208-101500-a3f2/started');
  assert.equal(started?.headers.authorization, 'Bearer state-secret');
  assert.deepEqual({ ...started?.body, started_at: '' }, { version: 1, run_id: 'plan-20261208-101500-a3f2', ticket_id: 'FAC-12', agent_type: 'plan', model: 'test-model', started_at: '' });
  assert.equal(finished?.path, '/v1/tickets/FAC-12/runs/plan-20261208-101500-a3f2/finished');
  assert.deepEqual(finished?.body, JSON.parse(JSON.stringify(document)));
  assert.equal(readFileSync(join(box.dir, 'termination-log'), 'utf8'), 'plan ready: 1 repo(s) to change: acme/Orders');

  // What OpenCode was started with.
  const call = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.deepEqual(call.argv.slice(0, 10), ['run', '--standalone', '--archived', '--auto', '--format', 'json', '--model', 'gateway/test-model', '--title', 'plan-20261208-101500-a3f2']);
  assert.match(call.prompt, /^Add an order status endpoint\.\n\n---\nRun context/);
  assert.match(call.prompt, /git clone --depth 1 https:\/\/github\.com\/acme\/<name>\.git/);
  assert.equal(call.env.STATE_API_TOKEN, undefined);
  assert.equal(call.env.LLM_API_KEY, 'sk-virtual');
  assert.match(call.env.GH_TOKEN, /^ghs_test_/);

  // OpenCode's config: the type's rules come after the shared ones, so they win.
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  assert.equal(config.model, 'gateway/test-model');
  assert.deepEqual(config.permissions[0], { action: '*', resource: '*', effect: 'allow' });
  assert.deepEqual(config.permissions.at(-1), { action: 'shell', resource: '*gh pr create*', effect: 'deny' });
  assert.match(readFileSync(join(box.dir, 'home', '.config', 'opencode', 'AGENTS.md'), 'utf8'), /^# Planning agent/);
});

test('plan: a plan that names an unknown repository fails the run, and the failure is reported', async () => {
  const box = planSandbox();
  await prepare(box.settings());
  state.requests.length = 0;
  process.env.FAKE_OPENCODE_SCENARIO = 'plan';
  process.env.FAKE_PLAN_JSON = JSON.stringify({ repos: [{ repo: 'acme/does-not-exist', access: 'write' }] });

  await assert.rejects(run(box.settings()), /unknown repository: acme\/does-not-exist/);

  const finished = state.requests.at(-1);
  assert.equal(finished?.body.status, 'failed');
  assert.match(finished?.body.error, /unknown repository/);
  assert.equal(finished?.body.usage.steps, 2);
});

test('plan: an OpenCode error fails the run with its message', async () => {
  const box = planSandbox({ STATE_API_URL: '', TICKET_ID: '' });
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'error';
  await assert.rejects(run(box.settings()), /opencode exited with code 1: model overloaded/);
  const document = JSON.parse(readFileSync(join(box.dir, 'out', 'output.json'), 'utf8'));
  assert.equal(document.status, 'failed');
  assert.equal(document.ticket_id, null);
});

test('plan: the timeout stops OpenCode', async () => {
  const box = planSandbox({ STATE_API_URL: '', TICKET_ID: '', AGENT_TIMEOUT: '1' });
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'hang';
  await assert.rejects(run(box.settings()), /timed out after 1s/);
});

test('plan: a model the gateway does not offer fails before OpenCode starts', async () => {
  const box = planSandbox({ LLM_MODEL: 'missing-model' });
  await prepare(box.settings());
  state.requests.length = 0;
  await assert.rejects(run(box.settings()), /model 'missing-model' is not offered by the LLM gateway .* \(offered: test-model\)/);
  // Never started, but the failure is still reported.
  assert.deepEqual(state.requests.map((r) => r.path.split('/').at(-1)), ['finished']);
});

test('plan: a ConfigMap can replace the system prompt and add skills', async () => {
  const box = planSandbox({ STATE_API_URL: '', TICKET_ID: '' });
  writeFileSync(join(box.dir, 'config', 'system-prompt.md'), '# Our own planning rules\n');
  writeFileSync(join(box.dir, 'config', 'skill.service-map.md'), '---\ndescription: Where services live.\n---\n');
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'plan';
  process.env.FAKE_PLAN_JSON = JSON.stringify({ repos: [] });
  await run(box.settings());
  const userDir = join(box.dir, 'home', '.config', 'opencode');
  assert.equal(readFileSync(join(userDir, 'AGENTS.md'), 'utf8'), '# Our own planning rules\n');
  assert.ok(existsSync(join(userDir, 'skills', 'service-map', 'SKILL.md')));
});

test('prepare: a failure is reported to the State API as finished, because the agent container never starts', async () => {
  const box = planSandbox();
  writeFileSync(join(box.dir, 'input', 'task'), '   ');
  state.requests.length = 0;
  await assert.rejects(prepare(box.settings()), /the plan agent needs a task/);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0]?.path, '/v1/tickets/FAC-12/runs/plan-20261208-101500-a3f2/finished');
  assert.equal(state.requests[0]?.body.status, 'failed');
  assert.equal(state.requests[0]?.body.error, 'prepare failed: the plan agent needs a task');
  assert.ok(!existsSync(join(box.dir, 'token', 'token')));
});

test('a State API without a ticket is refused', async () => {
  const box = planSandbox({ TICKET_ID: '' });
  await assert.rejects(prepare(box.settings()), /STATE_API_URL is set but TICKET_ID is empty/);
});
