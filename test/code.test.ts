import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PULL_REQUEST_READ_PERMISSIONS, READ_PERMISSIONS, WRITE_PERMISSIONS } from '../src/engine/github-app.ts';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import { createRemote, forgeInstructions, forgeReportAnswer, githubAppRoutes, llmRoutes, mockServer, sandbox } from './helpers.ts';
import type { MockServer, Sandbox } from './helpers.ts';

let github: MockServer;
let llm: MockServer;
let forge: MockServer;
/** What GitHub answers when asked for the pull request of the run's branch. */
let pullRequests: () => unknown[] = () => [];
/** What GitHub says about pull request 12 of acme/orders, which fix mode asks for its branch. */
let pullRequest12: unknown = {};
/** What forge answers when asked for the instructions of a code run. */
let instructions: unknown = null;
const BRANCH = 'agent/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e';
const RUN_PATH = '/v1/tickets/35c396a1-bff2-46c2-9354-3b5216996597/runs/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e';
const TASK = 'Add an order status endpoint.';
const pr12 = { number: 12, html_url: 'https://github.com/acme/orders/pull/12', title: '[agent] Order status', draft: true, state: 'open', merged_at: null };

/** The commit a branch of the bare repository acme/<name> points at: what GitHub would have. */
function remoteSha(box: Sandbox, name: string, branch: string): string {
  return execFileSync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: join(box.dir, 'remotes', 'acme', `${name}.git`) }).toString().trim();
}

// NOTE: without forge, a plan run's output stands in for the ticket: its repositories, and its plan as an artifact with content
const planOutput = (result: Record<string, unknown>): unknown => ({
  version: 1,
  run_id: 'plan-1',
  agent_type: 'plan',
  status: 'succeeded',
  task: TASK,
  result: { title: 'Order status', artifacts: [{ type: 'plan', name: 'Order status', content: '## Goal\nDo it.\n' }], ...result },
});

before(async () => {
  github = await mockServer(githubAppRoutes, (request) => {
    if (request.path.startsWith('/repos/acme/orders/pulls?')) return { body: pullRequests() };
    if (request.path === '/repos/acme/orders/pulls/12') return { body: pullRequest12 };
    return undefined;
  });
  llm = await mockServer(llmRoutes);
  forge = await mockServer((request) => {
    if (request.method === 'PATCH' && request.path === RUN_PATH) return forgeReportAnswer(request);
    if (request.method === 'GET' && request.path === `${RUN_PATH}/instructions`) return instructions ? { body: instructions } : { status: 404, body: { description: 'Run has ended' } };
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

const forgeSandbox = (): Sandbox => codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' });

// NOTE: what the launcher builds for `--repo acme/orders@main --context-repo acme/types`: one repository to change, one to read
const twoRepos = { repositories: ['acme/orders'], bases: { 'acme/orders': 'main' }, reference_repositories: ['acme/types'] };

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
  assert.deepEqual(repos.map((r: any) => [r.repository, r.dir, r.access, r.base]), [['acme/orders', 'orders', 'write', 'main'], ['acme/types', 'types', 'read', 'main']]);
  const branchOf = (dir: string): string => execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: join(box.dir, 'workspace', dir) }).toString().trim();
  assert.equal(branchOf('orders'), 'agent/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e');
  assert.equal(branchOf('types'), 'main');
  // The token is not stored in the clone.
  assert.doesNotMatch(readFileSync(join(box.dir, 'workspace', 'orders', '.git', 'config'), 'utf8'), /ghs_|credential/);

  // The plan reaches the agent the way every artifact of the ticket does: as a file.
  assert.equal(readFileSync(join(box.dir, 'workspace', '_input', 'artifacts', '1-plan.md'), 'utf8'), '## Goal\nDo it.\n');
  // No task in the request: the code agent continues the plan's task.
  assert.equal(readFileSync(join(box.dir, 'meta', 'task'), 'utf8'), TASK);
});

test('code: repositories that reach outside the organization get no token at all', async () => {
  for (const [result, message] of [
    [{ repositories: ['other-org/secrets'] }, /other-org\/secrets is not in the acme organization/],
    [{ repositories: ['acme/../x'] }, /bad repository name/],
    [{ repositories: ['acme/orders'], bases: { 'acme/orders': '--upload-pack=evil' } }, /acme\/orders: bad base branch/],
    [{ repositories: ['acme/orders', 'acme/Orders'] }, /acme\/Orders is listed more than once/],
    [{ repositories: ['acme/orders'], reference_repositories: ['other-org/secrets'] }, /other-org\/secrets is not in the acme organization/],
    [{ repositories: ['acme/orders'], reference_repositories: ['acme/orders'] }, /acme\/orders is listed more than once/],
    [{ repositories: [{ repo: 'acme/orders', access: 'write' }] }, /result\.repositories is not a list of owner\/name/],
    [{ repositories: [] }, /the ticket lists no repositories/],
    [{}, /the ticket lists no repositories/],
  ] as const) {
    const box = codeSandbox(planOutput({ ...result }));
    await assert.rejects(prepare(box.settings()), message);
    assert.equal(github.requests.length, 0, 'no call to GitHub before the repositories are valid');
    assert.ok(!existsSync(join(box.dir, 'token', 'token')));
  }
});

test('code: prepare refuses to continue from a run that did not succeed, or without any input', async () => {
  const failed = codeSandbox({ ...(planOutput(twoRepos) as object), status: 'failed' });
  await assert.rejects(prepare(failed.settings()), /the previous run did not succeed \(run plan-1, status: failed\)/);
  // What a plan run that changes no repository ends as.
  const nothingToDo = codeSandbox({ ...(planOutput({}) as object), status: 'incomplete' });
  await assert.rejects(prepare(nothingToDo.settings()), /the previous run did not succeed \(run plan-1, status: incomplete\)/);
  assert.equal(github.requests.length, 0);
  const none = codeSandbox(null);
  writeFileSync(join(none.dir, 'input', 'task'), TASK);
  await assert.rejects(prepare(none.settings()), /nothing to change: the ticket lists no repositories/);
});

test('code: with forge, the repositories are the ticket\'s, which its plan run named', async () => {
  instructions = forgeInstructions(`Implement ticket GM-12.\n\n## Plan\nDo it.`, { repositories: ['acme/orders'], artifacts: undefined });
  const box = forgeSandbox();
  forge.requests.length = 0;
  await prepare(box.settings());
  assert.equal(`${forge.requests[0]?.method} ${forge.requests[0]?.path}`, `GET ${RUN_PATH}/instructions`);
  assert.deepEqual(github.requests.filter((r) => r.method === 'POST').map((r) => r.body), [{ repositories: ['orders'], permissions: WRITE_PERMISSIONS }]);
  assert.ok(existsSync(join(box.dir, 'workspace', 'orders', 'README.md')));
  // The task is forge's own wording, and it carries the plan.
  assert.equal(readFileSync(join(box.dir, 'meta', 'task'), 'utf8'), 'Implement ticket GM-12.\n\n## Plan\nDo it.');

  // A ticket whose plan named no repository gives the run nothing to change.
  instructions = forgeInstructions(TASK);
  await assert.rejects(prepare(forgeSandbox().settings()), /nothing to change: the ticket lists no repositories/);

  instructions = null;
  await assert.rejects(prepare(forgeSandbox().settings()), /forge has no instructions for run 7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e of ticket 35c396a1-bff2-46c2-9354-3b5216996597/);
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
    branch: 'agent/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e',
    // Exactly the fields forge's contract has for a pull request. What GitHub says about it now is in the log.
    pull_requests: [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }],
    unpublished: [],
  });
  assert.equal(github.requests[0]?.path, '/repos/acme/orders/pulls?head=acme%3Aagent%2F7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e&state=all&per_page=1');
  assert.match(github.requests[0]?.headers.authorization ?? '', /^Bearer ghs_test_.*_orders$/);
  const { prompt } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.match(prompt, /orders\/ {3}acme\/orders {3}CHANGE IT: you are on branch agent\/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e \(created from main\)/);
  assert.match(prompt, /types\/ {3}acme\/types {3}READ ONLY/);
  assert.match(prompt, /- The ticket's plan is in _input\/artifacts\/1-plan\.md\. If the task above does not already carry it, read it first\./);
  assert.match(prompt, /- The ticket has 1 attached resource /);
  // The commit was made with the agent's identity.
  const author = execFileSync('git', ['log', '-1', '--format=%an <%ae>'], { cwd: join(box.dir, 'workspace', 'orders') }).toString().trim();
  assert.equal(author, 'grey-mother-agent <grey-mother-agent@users.noreply.github.com>');
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  for (const resource of ['*gh pr merge*', '*gh pr ready*']) {
    assert.ok(config.permissions.some((rule: any) => rule.resource === resource && rule.effect === 'deny'), resource);
  }
});

test('code: with forge, the report that ends the run fits forge\'s contract', async () => {
  instructions = forgeInstructions(TASK, { repositories: ['acme/orders'] });
  const box = forgeSandbox();
  await prepare(box.settings());
  instructions = null;
  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = BRANCH;
  pullRequests = () => [{ ...pr12, head: { sha: remoteSha(box, 'orders', BRANCH) } }];
  forge.requests.length = 0;

  // The test's forge refuses a report with 400 as forge does, and the run would then fail.
  const document = await run(box.settings());

  const ended = forge.requests.at(-1)?.body;
  assert.deepEqual(forge.requests.map((r) => `${r.method} ${r.body.status}`), ['PATCH running', 'PATCH succeeded']);
  assert.deepEqual(ended, JSON.parse(JSON.stringify(document)));
  assert.deepEqual(ended.result.pull_requests, [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }]);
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
  assert.deepEqual(document.result.unpublished, [{ repository: 'acme/orders', problem: 'has commits but no pull request' }]);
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
// NOTE: forge saves a pull request's repository lower-cased, whatever the ticket's repositories spell
const ticketPr12 = { repository: 'ACME/Orders', number: 12, url: 'https://github.com/acme/orders/pull/12' };
// NOTE: a build run of a ticket that has pull requests not merged yet: a person asked for changes at code review
// NOTE: pull request 12 as GitHub has it while it can take a fix: open, and its branch is the earlier run's, in the same repository
const openPullRequest12 = { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: FIX_BRANCH, repo: { full_name: 'acme/orders' } } };
const fixInstructions = (pulls: unknown[], repositories: string[] = ['acme/orders', 'acme/types']): unknown =>
  forgeInstructions(`${TASK}\n\n## Changes requested at code review\n- Split the migration (someone, 2026-12-16T09:30:00.000Z)`, { repositories, pull_requests: pulls });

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
  instructions = fixInstructions([ticketPr12]);
  const box = forgeSandbox();
  const earlier = pushEarlierBranch(box);
  // Only GitHub knows whether the pull request is still open, and its branch.
  pullRequest12 = openPullRequest12;
  await prepare(box.settings());

  // A token that can only read pull requests asks GitHub first, and is revoked. Then the repository
  // with the open pull request is changed, and the ticket's other one is only read.
  assert.deepEqual(github.requests.filter((r) => r.method === 'POST').map((r) => r.body), [
    { repositories: ['orders'], permissions: PULL_REQUEST_READ_PERMISSIONS },
    { repositories: ['orders'], permissions: WRITE_PERMISSIONS },
    { repositories: ['types'], permissions: READ_PERMISSIONS },
  ]);
  assert.equal(github.requests.filter((r) => r.method === 'DELETE').length, 2);
  assert.deepEqual(readdirSync(join(box.dir, 'token')), ['token']);
  // Fix mode is prepare's decision, kept where the model cannot change it.
  assert.deepEqual(JSON.parse(readFileSync(join(box.dir, 'meta', 'fix-pull-requests.json'), 'utf8')), [{ repository: 'acme/orders', number: 12, url: ticketPr12.url, branch: FIX_BRANCH }]);
  const repos = JSON.parse(readFileSync(join(box.dir, 'meta', 'repos.json'), 'utf8'));
  assert.deepEqual(repos.map((r: any) => [r.repository, r.access, r.base]), [['acme/orders', 'write', FIX_BRANCH], ['acme/types', 'read', 'main']]);

  // The clone starts at the earlier run's commits, on that branch: no new branch.
  const clone = join(box.dir, 'workspace', 'orders');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone }).toString().trim(), earlier);
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: clone }).toString().trim(), FIX_BRANCH);

  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = FIX_BRANCH;
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  pullRequests = () => [{ ...pr12, head: { sha: remoteSha(box, 'orders', FIX_BRANCH) } }];
  github.requests.length = 0;

  instructions = null;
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

test('code: pull requests of the ticket that are not its repositories\' get no token', async () => {
  for (const [pulls, message] of [
    [[{ ...ticketPr12, repository: 'acme/web', url: 'https://github.com/acme/web/pull/12' }], /not a repository of the ticket: "acme\/web"/],
    [[{ ...ticketPr12, url: 'https://github.com/acme/other/pull/12' }], /acme\/orders: bad pull request URL/],
    [[{ ...ticketPr12, number: 13 }], /acme\/orders: bad pull request URL/],
    [[ticketPr12, { ...ticketPr12, repository: 'acme/orders' }], /acme\/orders: more than one pull request that is not merged/],
  ] as const) {
    instructions = fixInstructions([...pulls]);
    const box = forgeSandbox();
    await assert.rejects(prepare(box.settings()), message);
    assert.equal(github.requests.length, 0, 'no call to GitHub before the pull requests are valid');
  }
});

test('code: fix mode pushes only to a branch an agent run made, in the pull request\'s own repository', async () => {
  const head = openPullRequest12.head;
  for (const [onGitHub, message] of [
    [{ ...openPullRequest12, head: { ...head, ref: '--upload-pack=evil' } }, /cannot push fixes to https:\/\/github\.com\/acme\/orders\/pull\/12: bad branch: "--upload-pack=evil"/],
    // A pull request from a fork whose branch is called main would otherwise send the run to the repository's own main.
    [{ ...openPullRequest12, head: { ref: 'main', repo: { full_name: 'someone/orders' } } }, /its branch is in "someone\/orders", not in acme\/orders/],
    [{ ...openPullRequest12, head: { ...head, ref: 'main' } }, /its branch main is the branch it merges into/],
    [{ ...openPullRequest12, head: { ...head, ref: 'release/1' } }, /its branch release\/1 is not one an agent run pushed \(agent\/\.\.\.\)/],
  ] as const) {
    instructions = fixInstructions([ticketPr12]);
    pullRequest12 = onGitHub;
    const box = forgeSandbox();
    await assert.rejects(prepare(box.settings()), message);
    // GitHub was asked with a token that only reads pull requests: no write token was minted.
    assert.deepEqual(github.requests.filter((r) => r.method === 'POST').map((r) => r.body.permissions), [PULL_REQUEST_READ_PERMISSIONS]);
    assert.ok(!existsSync(join(box.dir, 'token', 'token')));
  }
});

test('code: a pull request closed or merged on GitHub is not fixed: the run is a first build', async () => {
  // Forge lists a pull request as not merged until it sees the merge, and keeps one that was closed to be redone.
  for (const onGitHub of [{ ...openPullRequest12, state: 'closed', merged: false }, { ...openPullRequest12, state: 'closed', merged: true }]) {
    instructions = fixInstructions([ticketPr12], ['acme/orders']);
    pullRequest12 = onGitHub;
    const box = forgeSandbox();
    await prepare(box.settings());
    const repos = JSON.parse(readFileSync(join(box.dir, 'meta', 'repos.json'), 'utf8'));
    assert.deepEqual(repos.map((r: any) => [r.repository, r.access, r.base]), [['acme/orders', 'write', 'main']]);
    assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: join(box.dir, 'workspace', 'orders') }).toString().trim(), BRANCH);
    assert.equal(readFileSync(join(box.dir, 'meta', 'fix-pull-requests.json'), 'utf8'), '[]');
  }
});

test('code: a ticket whose pull requests are all merged gets a first build, not fix mode', async () => {
  instructions = fixInstructions([{ ...ticketPr12, merged: '2026-12-17T11:00:00.000Z' }], ['acme/orders']);
  const box = forgeSandbox();
  await prepare(box.settings());
  const repos = JSON.parse(readFileSync(join(box.dir, 'meta', 'repos.json'), 'utf8'));
  assert.deepEqual(repos.map((r: any) => [r.repository, r.access, r.base]), [['acme/orders', 'write', 'main']]);
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: join(box.dir, 'workspace', 'orders') }).toString().trim(), BRANCH);
});
