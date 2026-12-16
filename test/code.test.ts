import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { READ_PERMISSIONS, WRITE_PERMISSIONS } from '../src/engine/github-app.ts';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import { createRemote, forgeReportAnswer, githubAppRoutes, llmRoutes, mockServer, sandbox } from './helpers.ts';
import type { MockServer, Sandbox } from './helpers.ts';

let github: MockServer;
let llm: MockServer;
let forge: MockServer;
/** What GitHub answers when asked for the pull request of the run's branch. */
let pullRequests: () => unknown[] = () => [];
/** What forge answers when asked for the prompt of a code run. */
let forgePrompt: unknown = null;
const BRANCH = 'agent/code-20261208-101500-a3f2';
const RUN_PATH = '/v1/tickets/FAC-12/runs/code-20261208-101500-a3f2';
const pr12 = { number: 12, html_url: 'https://github.com/acme/orders/pull/12', title: '[agent] Order status', draft: true, state: 'open', merged_at: null };

/** The commit a branch of the bare repository acme/<name> points at: what GitHub would have. */
function remoteSha(box: Sandbox, name: string, branch: string): string {
  return execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: join(box.dir, 'remotes', 'acme', `${name}.git`) }).toString().trim();
}

const planOutput = (repos: unknown[]): unknown => ({
  version: 1,
  run_id: 'plan-1',
  agent_type: 'plan',
  status: 'succeeded',
  task: 'Add an order status endpoint.',
  result: { title: 'Order status', repos, plan_md: '## Goal\nDo it.\n' },
});

before(async () => {
  github = await mockServer(githubAppRoutes, (request) => (request.path.startsWith('/repos/acme/orders/pulls?') ? { body: pullRequests() } : undefined));
  llm = await mockServer(llmRoutes);
  forge = await mockServer((request) => {
    if (request.method === 'PATCH' && request.path === RUN_PATH) return forgeReportAnswer(request);
    if (request.method === 'GET' && request.path === `${RUN_PATH}/prompt`) return forgePrompt ? { body: forgePrompt } : undefined;
    if (request.method === 'GET' && request.path === '/v1/tickets/FAC-12') return { body: { id: 'FAC-12', artifacts: [] } };
    return undefined;
  });
});
after(async () => {
  await Promise.all([github.close(), llm.close(), forge.close()]);
});

function codeSandbox(plan: unknown, extra: Record<string, string> = {}): Sandbox {
  const box = sandbox('code', { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1`, ...extra });
  createRemote(box, 'orders');
  createRemote(box, 'types');
  if (plan) writeFileSync(join(box.dir, 'input', 'input.json'), JSON.stringify(plan));
  github.requests.length = 0;
  return box;
}

const twoRepos = [
  { repo: 'acme/orders', access: 'write', base: 'main', changes: 'Add the endpoint.' },
  { repo: 'acme/types', access: 'read', changes: 'Shared types.' },
];

test('code: prepare mints a write token for the repositories to change only, and a separate read token that does not stay', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  await prepare(box.settings());

  const minted = github.requests.filter((r) => r.method === 'POST').map((r) => r.body);
  assert.deepEqual(minted, [
    { repositories: ['orders'], permissions: WRITE_PERMISSIONS },
    { repositories: ['types'], permissions: READ_PERMISSIONS },
  ]);
  // Only the write token is left for the agent container.
  assert.deepEqual(readdirSync(join(box.dir, 'token')), ['token']);
  assert.match(readFileSync(join(box.dir, 'token', 'token'), 'utf8'), /_orders$/);

  const repos = JSON.parse(readFileSync(join(box.dir, 'meta', 'repos.json'), 'utf8'));
  assert.deepEqual(repos.map((r: any) => [r.repo, r.dir, r.access, r.base]), [['acme/orders', 'orders', 'write', 'main'], ['acme/types', 'types', 'read', 'main']]);
  const branchOf = (dir: string): string => execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: join(box.dir, 'workspace', dir) }).toString().trim();
  assert.equal(branchOf('orders'), 'agent/code-20261208-101500-a3f2');
  assert.equal(branchOf('types'), 'main');
  // The token is not stored in the clone.
  assert.doesNotMatch(readFileSync(join(box.dir, 'workspace', 'orders', '.git', 'config'), 'utf8'), /ghs_|credential/);

  assert.equal(readFileSync(join(box.dir, 'workspace', '_input', 'plan.md'), 'utf8'), '## Goal\nDo it.\n');
  assert.equal(JSON.parse(readFileSync(join(box.dir, 'workspace', '_input', 'plan.json'), 'utf8')).plan_md, undefined);
  // No task in the request: the code agent continues the plan's task.
  assert.equal(readFileSync(join(box.dir, 'meta', 'task'), 'utf8'), 'Add an order status endpoint.');
});

test('code: a plan that reaches outside the organization gets no token at all', async () => {
  for (const [repos, message] of [
    [[{ repo: 'other-org/secrets', access: 'write' }], /other-org\/secrets is not in the acme organization/],
    [[{ repo: 'acme/orders', access: 'admin' }], /access must be "write" or "read"/],
    [[{ repo: 'acme/../x', access: 'write' }], /bad repository name/],
    [[{ repo: 'acme/orders', access: 'write', base: '--upload-pack=evil' }], /bad base branch/],
    [[{ repo: 'acme/types', access: 'read' }], /no repository to change/],
    [[{ repo: 'acme/orders', access: 'write' }, { repo: 'acme/Orders', access: 'read' }], /acme\/Orders is listed more than once/],
    [[], /lists no repositories/],
  ] as const) {
    const box = codeSandbox(planOutput([...repos]));
    await assert.rejects(prepare(box.settings()), message);
    assert.equal(github.requests.length, 0, 'no call to GitHub before the plan is valid');
    assert.ok(!existsSync(join(box.dir, 'token', 'token')));
  }
});

test('code: prepare refuses to continue from a run that did not succeed, or without any input', async () => {
  const failed = codeSandbox({ ...(planOutput(twoRepos) as object), status: 'failed' });
  await assert.rejects(prepare(failed.settings()), /the previous run did not succeed \(run plan-1, status: failed\)/);
  // What a plan run that changes no repository ends as.
  const nothingToDo = codeSandbox({ ...(planOutput([]) as object), status: 'incomplete' });
  await assert.rejects(prepare(nothingToDo.settings()), /the previous run did not succeed \(run plan-1, status: incomplete\)/);
  assert.equal(github.requests.length, 0);
  const none = codeSandbox(null);
  await assert.rejects(prepare(none.settings()), /the code agent needs the previous agent's output/);
});

test('code: with forge, prepare fetches the plan for its run', async () => {
  forgePrompt = planOutput([twoRepos[0]]);
  const box = codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: 'FAC-12' });
  forge.requests.length = 0;
  await prepare(box.settings());
  assert.equal(`${forge.requests[0]?.method} ${forge.requests[0]?.path}`, `GET ${RUN_PATH}/prompt`);
  assert.ok(existsSync(join(box.dir, 'workspace', 'orders', 'README.md')));

  forgePrompt = null;
  const empty = codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: 'FAC-12' });
  await assert.rejects(prepare(empty.settings()), /forge has no prompt for run code-20261208-101500-a3f2 of ticket FAC-12/);
});

test('code: a pushed branch with a pull request on GitHub is a success', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = BRANCH;
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  pullRequests = () => [{ ...pr12, head: { sha: remoteSha(box, 'orders', BRANCH) } }];
  github.requests.length = 0;

  const document = await run(box.settings());

  assert.equal(document.status, 'succeeded');
  assert.deepEqual(document.result, {
    branch: 'agent/code-20261208-101500-a3f2',
    // Exactly the fields forge's contract has for a pull request. What GitHub says about it now is in the log.
    pull_requests: [{ repo: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }],
    unpublished: [],
  });
  assert.equal(github.requests[0]?.path, '/repos/acme/orders/pulls?head=acme%3Aagent%2Fcode-20261208-101500-a3f2&state=all&per_page=1');
  assert.match(github.requests[0]?.headers.authorization ?? '', /^Bearer ghs_test_.*_orders$/);
  const { prompt } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.match(prompt, /orders\/ {3}acme\/orders {3}CHANGE IT: you are on branch agent\/code-20261208-101500-a3f2 \(created from main\)/);
  assert.match(prompt, /types\/ {3}acme\/types {3}READ ONLY/);
  assert.match(prompt, /The plan to implement is in _input\/plan\.md/);
  // The commit was made with the agent's identity.
  const author = execFileSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: join(box.dir, 'workspace', 'orders') }).toString().trim();
  assert.equal(author, 'grey-mother-agent <grey-mother-agent@users.noreply.github.com>');
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  for (const resource of ['*gh pr merge*', '*gh pr ready*']) {
    assert.ok(config.permissions.some((rule: any) => rule.resource === resource && rule.effect === 'deny'), resource);
  }
});

test('code: with forge, the report that ends the run fits forge\'s contract', async () => {
  forgePrompt = planOutput(twoRepos);
  const box = codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: 'FAC-12' });
  await prepare(box.settings());
  forgePrompt = null;
  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = BRANCH;
  pullRequests = () => [{ ...pr12, head: { sha: remoteSha(box, 'orders', BRANCH) } }];
  forge.requests.length = 0;

  // The test's forge refuses a report with 400 as forge does, and the run would then fail.
  const document = await run(box.settings());

  const ended = forge.requests.at(-1)?.body;
  assert.deepEqual(forge.requests.map((r) => `${r.method} ${r.body.status}`), ['PATCH running', 'PATCH succeeded']);
  assert.deepEqual(ended, JSON.parse(JSON.stringify(document)));
  assert.deepEqual(ended.result.pull_requests, [{ repo: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }]);
  // A code run has nothing to add to the ticket's artifacts: forge keeps its pull requests itself.
  assert.ok(!('artifacts' in ended.result));
});

test('code: "pushed" is what GitHub has at the pull request\'s head, not what the clone says about its remote', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  const baseSha = remoteSha(box, 'orders', 'main');
  await prepare(box.settings());
  // The model commits, does not push, and points "origin" at a repository of its own that has the commit.
  process.env.FAKE_OPENCODE_SCENARIO = 'code-fake-remote';
  process.env.FAKE_BRANCH = BRANCH;
  pullRequests = () => [{ ...pr12, head: { sha: baseSha } }];

  await assert.rejects(run(box.settings()), /incomplete: work left unpublished: acme\/orders has commits that were not pushed/);

  // The clone's own view of "origin" would have passed.
  const clone = join(box.dir, 'workspace', 'orders');
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: clone }).toString().trim();
  assert.equal(git('ls-remote', 'origin', `refs/heads/${BRANCH}`).split('\t')[0], git('rev-parse', 'HEAD'));
  const document = JSON.parse(readFileSync(join(box.dir, 'out', 'output.json'), 'utf8'));
  assert.equal(document.status, 'incomplete');
  assert.equal(document.result.pull_requests.length, 1);
});

test('code: commits without a pull request make the run incomplete, whatever the model said', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'code-unpushed';
  pullRequests = () => [];

  await assert.rejects(run(box.settings()), /incomplete: work left unpublished: acme\/orders has commits but no pull request/);

  const document = JSON.parse(readFileSync(join(box.dir, 'out', 'output.json'), 'utf8'));
  assert.equal(document.status, 'incomplete');
  assert.equal(document.summary, 'All done.\nSecond line.');
  assert.deepEqual(document.result.unpublished, [{ repo: 'acme/orders', problem: 'has commits but no pull request' }]);
});

test('code: nothing changed is a success with no pull requests', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'ok';
  pullRequests = () => [];
  const document = await run(box.settings());
  assert.equal(document.status, 'succeeded');
  assert.deepEqual((document.result as any).pull_requests, []);
  assert.equal(readFileSync(join(box.dir, 'termination-log'), 'utf8'), 'no changes');
});

const FIX_BRANCH = 'agent/code-earlier-run';
const fixInput = (fix: unknown): unknown => {
  const plan = planOutput(twoRepos) as any;
  return { ...plan, result: { ...plan.result, fix } };
};

/** Gives acme/orders the branch an earlier code run pushed, one commit past main. */
function pushEarlierBranch(box: Sandbox): string {
  const seed = join(box.dir, 'seed-orders');
  const env = { ...process.env, HOME: join(box.dir, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: seed, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('checkout', '--quiet', '-b', 'earlier');
  writeFileSync(join(seed, 'status.ts'), 'export const status = 1;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'Earlier run');
  git('push', '--quiet', join(box.dir, 'remotes', 'acme', 'orders.git'), `HEAD:refs/heads/${FIX_BRANCH}`);
  return git('rev-parse', 'HEAD');
}

test('code: fix mode pushes to the pull request\'s branch and may read and reply on review threads', async () => {
  const box = codeSandbox(fixInput({ branch: FIX_BRANCH, pull_requests: [{ repo: 'acme/orders', url: 'https://github.com/acme/orders/pull/12' }] }));
  const earlier = pushEarlierBranch(box);
  await prepare(box.settings());

  // The clone starts at the earlier run's commits, on that branch: no new branch.
  const clone = join(box.dir, 'workspace', 'orders');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone }).toString().trim(), earlier);
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: clone }).toString().trim(), FIX_BRANCH);

  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = FIX_BRANCH;
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  pullRequests = () => [{ ...pr12, head: { sha: remoteSha(box, 'orders', FIX_BRANCH) } }];
  github.requests.length = 0;

  const document = await run(box.settings());

  assert.equal(document.status, 'succeeded');
  assert.equal((document.result as any).branch, FIX_BRANCH);
  assert.equal((document.result as any).pull_requests[0]?.url, 'https://github.com/acme/orders/pull/12');
  assert.equal(github.requests[0]?.path, '/repos/acme/orders/pulls?head=acme%3Aagent%2Fcode-earlier-run&state=all&per_page=1');
  const { prompt } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.match(prompt, /CHANGE IT: you are on branch agent\/code-earlier-run, the branch of its open pull request/);
  assert.match(prompt, /FIX MODE/);
  assert.match(prompt, /If the task has a "Changes requested at code review" section/);
  assert.match(prompt, /Don't change anything that no thread and no such section asks for\./);
  assert.match(prompt, /node \S+\/agents\/code\/review-threads\.mjs list <pull request url>/);
  assert.match(prompt, /node \S+\/agents\/code\/review-threads\.mjs reply <thread id> \/tmp\/reply\.md/);
  assert.doesNotMatch(prompt, /open a DRAFT pull request/);
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  const effect = (command: string): string | undefined =>
    config.permissions.findLast((rule: any) => rule.action === 'shell' && new RegExp(`^${rule.resource.split('*').map((s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(command))?.effect;
  // Only the script talks to GitHub's API: no text in a gh api command gets it through.
  assert.equal(effect('node /opt/agent/agents/code/review-threads.mjs reply T /tmp/reply.md'), undefined);
  assert.equal(effect('gh api graphql -f query=\'mutation { mergePullRequest } # reviewThreads\''), 'deny');
  assert.equal(effect('gh api graphql -f query="$(cat /tmp/q.graphql)" -f x=reviewThreads'), 'deny');
  assert.equal(effect('gh api repos/acme/orders/pulls/12/merge -X PUT'), 'deny');
});

test('code: the review threads script sends only its two fixed queries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-threads-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "$@" >&2\ncat\n', { mode: 0o755 });
  writeFileSync(join(dir, 'reply.md'), '@/etc/passwd "quoted" $(id)\n');
  const script = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, '../agents/code/review-threads.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });

  const list = script('list', 'https://github.com/acme/orders/pull/12');
  assert.equal(list.stderr.trim(), 'api graphql --input -');
  assert.match(JSON.parse(list.stdout).query, /^query\(.*reviewThreads/s);
  assert.deepEqual(JSON.parse(list.stdout).variables, { owner: 'acme', name: 'orders', number: 12 });

  const reply = script('reply', 'T) { mergePullRequest', join(dir, 'reply.md'));
  assert.match(JSON.parse(reply.stdout).query, /^mutation\(.*addPullRequestReviewThreadReply/s);
  assert.doesNotMatch(JSON.parse(reply.stdout).query, /mergePullRequest/);
  assert.deepEqual(JSON.parse(reply.stdout).variables, { thread: 'T) { mergePullRequest', body: '@/etc/passwd "quoted" $(id)\n' });

  for (const args of [[], ['list', 'acme/orders'], ['reply', 'T'], ['merge', 'T', 'x']]) assert.equal(script(...args).status, 2);
});

test('code: without fix mode, gh api stays denied', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = BRANCH;
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  pullRequests = () => [{ ...pr12, head: { sha: remoteSha(box, 'orders', BRANCH) } }];
  await run(box.settings());
  const { prompt } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.doesNotMatch(prompt, /Changes requested at code review/);
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  assert.ok(!config.permissions.some((rule: any) => rule.resource.endsWith('/agents/code/*')));
});

test('code: a fix input that names another branch or repository gets no token', async () => {
  const pr = { repo: 'acme/orders', url: 'https://github.com/acme/orders/pull/12' };
  for (const [fix, message] of [
    [{ branch: '--upload-pack=evil', pull_requests: [pr] }, /bad branch/],
    [{ branch: FIX_BRANCH, pull_requests: [] }, /lists no pull requests/],
    [{ branch: FIX_BRANCH, pull_requests: [{ ...pr, url: 'https://github.com/acme/other/pull/1' }] }, /acme\/orders: bad pull request URL/],
    [{ branch: FIX_BRANCH, pull_requests: [{ repo: 'acme/types', url: 'https://github.com/acme/types/pull/1' }] }, /not a repository the plan changes: acme\/types/],
  ] as const) {
    const box = codeSandbox(fixInput(fix));
    await assert.rejects(prepare(box.settings()), message);
    assert.equal(github.requests.length, 0, 'no call to GitHub before the fix input is valid');
  }
});
