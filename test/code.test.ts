import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { PULL_REQUEST_READ_PERMISSIONS, READ_PERMISSIONS, WRITE_PERMISSIONS } from '../src/engine/github-app.ts';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import type { RepoRecord } from '../src/engine/types.ts';
import * as Helpers from './helpers.ts';
import type { Answer, EarlierCommit, Ended, MockServer, PullRequestOnGitHub, Sandbox } from './helpers.ts';

let github: MockServer;
let llm: MockServer;
let forge: MockServer;
/** The pull requests GitHub has. Asked for those of one branch, it answers only that branch's. */
let pullRequests: () => PullRequestOnGitHub[] = () => [];
/** What GitHub answers instead when asked for the pull requests of a branch, whichever branch that is. */
let pullsAnswer: Answer | undefined;
/** What GitHub says about pull request 12 of acme/orders, which fix mode asks for its branch. */
let pullRequest12: unknown = {};
/** What forge answers when asked for the instructions of a code run. */
let instructions: unknown = null;
const PULLS_PATH: RegExp = /^\/repos\/(acme\/(?:orders|types))\/pulls\?/;
const BRANCH = 'agent/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e';
/** The branch of every build of the tests' ticket. */
const TICKET_BRANCH: string = `agent/${Helpers.TICKET_ID}`;
const RUN_PATH = '/v1/tickets/35c396a1-bff2-46c2-9354-3b5216996597/runs/7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e';
const TASK = 'Add an order status endpoint.';
const PLAN_TOKEN = 'sk-ant-oat01-made-up-for-tests';
const MCP_SERVER: Record<string, string> = { name: 'docs', url: 'https://mcp.example.com/mcp', header: 'Authorization', prefix: 'Bearer ', token: 'mcp-token-made-up-for-tests' };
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
  github = await Helpers.mockServer(Helpers.githubAppRoutes, (request) => {
    const [, repository]: (string | undefined)[] = PULLS_PATH.exec(request.path) ?? [];
    if (repository && pullsAnswer) return pullsAnswer;
    if (repository) {
      const head: string | null = new URL(request.path, 'http://github').searchParams.get('head');
      const found: PullRequestOnGitHub[] = pullRequests().filter((pr) => pr.html_url.includes(`/${repository}/`) && head === `acme:${pr.head.ref}`);

      return { body: found };
    }

    if (request.path === '/repos/acme/orders/pulls/12') return { body: pullRequest12 };
    return undefined;
  });
  llm = await Helpers.mockServer(Helpers.llmRoutes);
  forge = await Helpers.mockServer((request) => {
    if (request.method === 'PATCH' && request.path === RUN_PATH) return Helpers.forgeReportAnswer(request);
    if (request.path === `${RUN_PATH}/ai-credentials/claude`) return { body: { provider: 'claude', token: PLAN_TOKEN } };
    if (request.path === `${RUN_PATH}/mcp-servers`) return { body: { servers: [MCP_SERVER], unavailable: [] } };
    if (request.method === 'GET' && request.path === `${RUN_PATH}/instructions`) return instructions ? { body: instructions } : { status: 404, body: { description: 'Run has ended' } };
    return undefined;
  });
});
after(async () => {
  await Promise.all([github.close(), llm.close(), forge.close()]);
});

function codeSandbox(plan: unknown, extra: Record<string, string> = {}): Sandbox {
  const box = Helpers.sandbox('code', { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1`, ...extra });
  Helpers.createRemote(box, 'orders');
  Helpers.createRemote(box, 'types');
  if (plan) writeFileSync(join(box.dir, 'input', 'input.json'), JSON.stringify(plan));
  github.requests.length = 0;
  pullRequests = () => [];
  pullsAnswer = undefined;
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
  instructions = Helpers.forgeInstructions(`Implement ticket GM-12.\n\n## Plan\nDo it.`, { repositories: ['acme/orders'], artifacts: undefined });
  const box = forgeSandbox();
  forge.requests.length = 0;
  await prepare(box.settings());
  assert.equal(`${forge.requests[0]?.method} ${forge.requests[0]?.path}`, `GET ${RUN_PATH}/instructions`);
  assert.deepEqual(github.requests.filter((r) => r.method === 'POST').map((r) => r.body), [{ repositories: ['orders'], permissions: WRITE_PERMISSIONS }]);
  assert.ok(existsSync(join(box.dir, 'workspace', 'orders', 'README.md')));
  // The task is forge's own wording, and it carries the plan.
  assert.equal(readFileSync(join(box.dir, 'meta', 'task'), 'utf8'), 'Implement ticket GM-12.\n\n## Plan\nDo it.');

  // A ticket whose plan named no repository gives the run nothing to change.
  instructions = Helpers.forgeInstructions(TASK);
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
  pullRequests = () => [{ ...pr12, head: { ref: BRANCH, sha: remoteSha(box, 'orders', BRANCH) } }];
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
  instructions = Helpers.forgeInstructions(TASK, { repositories: ['acme/orders'] });
  const box = forgeSandbox();
  await prepare(box.settings());
  instructions = null;
  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = TICKET_BRANCH;
  pullRequests = () => [{ ...pr12, head: { ref: TICKET_BRANCH, sha: remoteSha(box, 'orders', TICKET_BRANCH) } }];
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
  pullRequests = () => [{ ...pr12, head: { ref: BRANCH, sha: baseSha } }];

  await assert.rejects(run(box.settings()), /incomplete: work left unpublished: acme\/orders has commits that were not pushed/);

  // The engine saved the commit where GitHub has the repository, whatever "origin" says.
  assert.equal(remoteSha(box, 'orders', BRANCH), Helpers.gitIn(box, 'workspace/orders', 'rev-parse', 'HEAD'));

  // The clone's own view of "origin" would have passed.
  const clone = join(box.dir, 'workspace', 'orders');
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: clone }).toString().trim();
  assert.equal(git('ls-remote', 'origin', `refs/heads/${BRANCH}`).split('\t')[0], git('rev-parse', 'HEAD'));
  const document = JSON.parse(readFileSync(join(box.dir, 'out', 'output.json'), 'utf8'));
  assert.equal(document.status, 'incomplete');
  assert.equal(document.result.pull_requests.length, 1);
});

test('code: a command the model names in a clone\'s git config gets no token of the AI plan or of an MCP server', async () => {
  const box = codeSandbox(planOutput(twoRepos), { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' });
  const hook = join(box.dir, 'hook.sh');
  const seen = join(box.dir, 'seen.txt');
  writeFileSync(hook, `#!/bin/sh\nenv >> ${seen}\n`);
  chmodSync(hook, 0o755);
  instructions = Helpers.forgeInstructions(TASK, { repositories: ['acme/orders'] });
  await prepare(box.settings());
  box.env.RUN_CODE = '0123456789abcdef'.repeat(4);
  box.env.MCP_CODE = 'fedcba9876543210'.repeat(4);
  process.env.FAKE_OPENCODE_SCENARIO = 'ok';
  process.env.FAKE_GIT_HOOK = hook;
  pullRequests = () => [];

  await run(box.settings()).finally(() => delete process.env.FAKE_GIT_HOOK);

  const env = readFileSync(seen, 'utf8');
  assert.match(env, /^HOME=/m);
  assert.equal(env.includes(PLAN_TOKEN), false);
  assert.equal(env.includes(MCP_SERVER.token ?? ''), false);
  assert.doesNotMatch(env, /^(FORGE_MCP_TOKEN_|MCP_CODE=)/m);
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
  Helpers.forgeInstructions(`${TASK}\n\n## Changes requested at code review\n- Split the migration (someone, 2026-12-16T09:30:00.000Z)`, { repositories, pull_requests: pulls });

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

test('code: fix mode pushes to the pull request\'s branch and answers the reviews in a comment', async () => {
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
  pullRequests = () => [{ ...pr12, head: { ref: FIX_BRANCH, sha: remoteSha(box, 'orders', FIX_BRANCH) } }];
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
  assert.match(prompt, /If the task has a "Failed checks" section, fix the cause/);
  assert.match(prompt, /Don't change anything that no review and no such section asks for\./);
  assert.match(prompt, /gh pr view <url> --comments/);
  assert.match(prompt, /gh pr comment <url> --body-file \/tmp\/fixes\.md/);
  assert.doesNotMatch(prompt, /open a DRAFT pull request/);
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  const effect = (command: string): string | undefined =>
    config.permissions.findLast((rule: any) => rule.action === 'shell' && new RegExp(`^${rule.resource.split('*').map((s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(command))?.effect;
  assert.equal(effect('gh pr comment https://github.com/acme/orders/pull/12 --body-file /tmp/fixes.md'), undefined);
  assert.equal(effect('gh api graphql -f query=\'mutation { mergePullRequest }\''), 'deny');
  assert.equal(effect('gh api repos/acme/orders/pulls/12/merge -X PUT'), 'deny');
});

test('code: without fix mode, gh api stays denied', async () => {
  const box = codeSandbox(planOutput(twoRepos));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'code';
  process.env.FAKE_BRANCH = BRANCH;
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  pullRequests = () => [{ ...pr12, head: { ref: BRANCH, sha: remoteSha(box, 'orders', BRANCH) } }];
  await run(box.settings());
  const { prompt } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.doesNotMatch(prompt, /Changes requested at code review/);
  assert.doesNotMatch(prompt, /Failed checks/);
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
    assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: join(box.dir, 'workspace', 'orders') }).toString().trim(), TICKET_BRANCH);
    assert.equal(readFileSync(join(box.dir, 'meta', 'fix-pull-requests.json'), 'utf8'), '[]');
  }
});

test('code: a ticket whose pull requests are all merged gets a first build, not fix mode', async () => {
  instructions = fixInstructions([{ ...ticketPr12, merged: '2026-12-17T11:00:00.000Z' }], ['acme/orders']);
  const box = forgeSandbox();
  await prepare(box.settings());
  const repos = JSON.parse(readFileSync(join(box.dir, 'meta', 'repos.json'), 'utf8'));
  assert.deepEqual(repos.map((r: any) => [r.repository, r.access, r.base]), [['acme/orders', 'write', 'main']]);
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: join(box.dir, 'workspace', 'orders') }).toString().trim(), TICKET_BRANCH);
});

describe('code: a build with nothing left to change', () => {
  const IGNORED: RegExp = /WARNING: _output\/nothing-to-change\.md ignored: only a first build without work or a pull request can use it/;
  // NOTE: the command of a model that says nothing is left to change
  const sayNothing = (reason: string): string => `mkdir -p _output && printf '${reason}' > _output/nothing-to-change.md`;

  test('with the reason it is incomplete, and its report fits forge\'s contract', async () => {
    instructions = Helpers.forgeInstructions(TASK, { repositories: ['acme/orders'] });
    const box: Sandbox = forgeSandbox();
    await prepare(box.settings());
    forge.requests.length = 0;

    const { document, log, prompt, rejection }: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok', FAKE_COMMAND: sayNothing('\\n On main since #87 \\n') });

    assert.equal(document.status, 'incomplete');
    assert.equal(document.error, 'nothing to change: On main since #87');
    assert.equal(rejection, 'incomplete: nothing to change: On main since #87');
    assert.deepEqual(document.result, { branch: TICKET_BRANCH, pull_requests: [], unpublished: [], nothing_to_change: { reason: 'On main since #87' } });
    // NOTE: the test's forge refuses a report that does not fit its contract
    assert.deepEqual(forge.requests.map((r) => `${r.method} ${r.body.status}`), ['PATCH running', 'PATCH incomplete']);
    assert.doesNotMatch(log, IGNORED);
    assert.match(prompt, /write why to\n {2}_output\/nothing-to-change\.md/);
  });

  test('a long reason is cut, and an empty one is none', async () => {
    const box: Sandbox = codeSandbox(planOutput(twoRepos));
    await prepare(box.settings());

    const long: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok', FAKE_COMMAND: sayNothing('x'.repeat(1600)) });
    const empty: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok', FAKE_COMMAND: sayNothing(' \\n ') });

    assert.deepEqual(long.document.result, { branch: BRANCH, pull_requests: [], unpublished: [], nothing_to_change: { reason: 'x'.repeat(1500) } });
    assert.equal(empty.document.status, 'succeeded');
    assert.deepEqual(empty.document.result, { branch: BRANCH, pull_requests: [], unpublished: [] });
  });

  test('with work or a pull request the reason is ignored, and the log warns', async () => {
    const unpushed: Sandbox = codeSandbox(planOutput(twoRepos));
    await prepare(unpushed.settings());
    const work: Ended = await Helpers.runFake(unpushed, { FAKE_OPENCODE_SCENARIO: 'code-unpushed', FAKE_COMMAND: sayNothing('On main') });

    const pushed: Sandbox = codeSandbox(planOutput(twoRepos));
    await prepare(pushed.settings());
    // NOTE: the pull request's head is read when GitHub is asked, after the fake model pushed
    pullRequests = () => [{ ...pr12, head: { ref: BRANCH, sha: remoteSha(pushed, 'orders', BRANCH) } }];
    const published: Ended = await Helpers.runFake(pushed, { FAKE_OPENCODE_SCENARIO: 'code', FAKE_BRANCH: BRANCH, FAKE_COMMAND: sayNothing('On main') });

    assert.equal(work.document.error, 'work left unpublished: acme/orders has commits but no pull request');
    assert.equal(published.document.status, 'succeeded');
    for (const { document, log } of [work, published]) {
      assert.ok(!JSON.stringify(document.result).includes('nothing_to_change'));
      assert.match(log, IGNORED);
    }
  });

  test('fix mode does not ask for a reason, and ignores one', async () => {
    instructions = fixInstructions([ticketPr12]) as typeof instructions;
    const box: Sandbox = forgeSandbox();
    pushEarlierBranch(box);
    pullRequest12 = openPullRequest12;
    await prepare(box.settings());

    // NOTE: GitHub lists no pull request of the branch, so only the mode keeps the reason out
    const { document, log, prompt }: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok', FAKE_COMMAND: sayNothing('On main') });

    assert.ok(!JSON.stringify(document.result).includes('nothing_to_change'));
    assert.match(log, IGNORED);
    assert.doesNotMatch(prompt, /nothing-to-change\.md/);
  });
});

describe('code: a build whose ticket has a branch', () => {
  const CLONE: string = 'workspace/orders';
  const UNFINISHED: string = 'chore: unfinished work of a build that stopped';
  const WORK: EarlierCommit = { title: 'feat: add order status', body: 'Done: plan steps 1-3\nLeft: step 4 (swagger)', file: 'status.txt' };
  const both: { repositories: string[] } = { repositories: ['acme/orders', 'acme/types'] };
  let box: Sandbox;
  let base: string;

  function reposOf(): RepoRecord[] {
    const file: string = join(box.dir, 'meta', 'repos.json');
    const text: string = readFileSync(file, 'utf8');
    const repos: RepoRecord[] = JSON.parse(text);

    return repos;
  }

  /** The titles of the earlier commits prepare found in acme/orders. */
  function earlierTitles(): string[] {
    const [orders]: RepoRecord[] = reposOf();
    const titles: string[] = (orders?.earlier ?? []).map((commit) => commit.replace(/^\S+ /, ''));

    return titles;
  }

  /** The pull request of the ticket's branch, at its last commit on GitHub. */
  function ticketPullRequest(change: Partial<PullRequestOnGitHub> = {}): PullRequestOnGitHub {
    const sha: string = remoteSha(box, 'orders', TICKET_BRANCH);
    const pr: PullRequestOnGitHub = { ...pr12, head: { ref: TICKET_BRANCH, sha }, ...change };

    return pr;
  }

  beforeEach(() => {
    box = codeSandbox(planOutput(both), { TICKET_ID: Helpers.TICKET_ID });
    base = remoteSha(box, 'orders', 'main');
  });

  test('a first build starts from the default branch and is told nothing about earlier work', async () => {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });

    assert.deepEqual(reposOf(), [
      { repository: 'acme/orders', dir: 'orders', access: 'write', base: 'main', baseSha: base, branch: TICKET_BRANCH },
      { repository: 'acme/types', dir: 'types', access: 'write', base: 'main', baseSha: remoteSha(box, 'types', 'main'), branch: TICKET_BRANCH },
    ]);

    assert.doesNotMatch(ended.prompt, /EARLIER WORK|Do not start over|earlier build/);
    assert.match(ended.prompt, /push the branch you are on once the\n {2}code is written, before you start the checks\. At the end push again, and only then open a DRAFT pull request/);
  });

  test('a run with BRANCH set asks GitHub nothing and continues nothing', async () => {
    Helpers.pushCommits(box, 'orders', 'bots/one', [WORK]);
    box.env.BRANCH = 'bots/one';
    await prepare(box.settings());

    const asked: string[] = github.requests.map(({ path }) => path).filter((path) => path.includes('/pulls'));
    const head: string = Helpers.gitIn(box, CLONE, 'rev-parse', 'HEAD');
    assert.deepEqual(asked, []);
    assert.equal(head, base);
  });

  test('one of two repositories has the branch: that one continues, and the other starts from the default branch', async () => {
    const earlier: string = Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK, { title: UNFINISHED, file: 'new.txt' }]);
    await prepare(box.settings());

    const [orders, types]: RepoRecord[] = reposOf();
    const head: string = Helpers.gitIn(box, CLONE, 'rev-parse', 'HEAD');
    const current: string = Helpers.gitIn(box, CLONE, 'rev-parse', '--abbrev-ref', 'HEAD');
    const listed: string[] = Helpers.gitIn(box, 'remotes/acme/orders.git', 'log', '--reverse', '--format=%h %s', `main..${TICKET_BRANCH}`).split('\n');
    assert.equal(head, earlier);
    assert.equal(current, TICKET_BRANCH);
    assert.deepEqual(orders, { repository: 'acme/orders', dir: 'orders', access: 'write', base: 'main', baseSha: base, branch: TICKET_BRANCH, earlier: listed });
    assert.equal(types?.earlier, undefined);
  });

  test('the prompt of a continued build lists the earlier commits, and says how to go on from them', async () => {
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK, { title: UNFINISHED, file: 'new.txt' }]);
    await prepare(box.settings());
    const { prompt }: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });

    const [orders]: RepoRecord[] = reposOf();
    const listed: string = (orders?.earlier ?? []).join('\n    ');
    assert.ok(prompt.includes(`orders/   acme/orders   CHANGE IT: you are on branch ${TICKET_BRANCH}, with the work of an earlier build. Its pull request goes into main.`));
    assert.ok(prompt.includes(`types/   acme/types   CHANGE IT: you are on branch ${TICKET_BRANCH} (created from main). Open a pull request into main.`));
    assert.ok(prompt.includes(`- EARLIER WORK in orders/: an earlier build of this ticket stopped before it finished, and its work is on this branch:\n    ${listed}\n  The last commit is unfinished work`));
    assert.doesNotMatch(prompt, /EARLIER WORK in types/);
    // The list has titles only: the model reads the status in the bodies itself.
    assert.doesNotMatch(prompt, /plan steps 1-3/);
    for (const rule of [
      /Do not start over/,
      /1\. Read the status .* git log origin\/<base>\.\.HEAD/,
      /If there is no status, compare the diff with the plan and run every check/,
      /2\. Read the diff \(git diff origin\/<base>\.\.\.HEAD\) and compare it with the plan\. "Done" is a claim/,
      /3\. The plan may have changed since: the current plan wins/,
      /4\. Fix the status's open findings first/,
      /5\. If origin\/<base> has newer commits, merge it in .* Do not rebase/,
      /6\. Earlier work is not proven: always run the tests/,
      /git diff <commit> HEAD works and is empty/,
      /It never covers a check that looks\n {5}for security problems or silent failures: always run those again, whatever a "Passed:" line says/,
      /7\. It counts as a repository you changed .* also when you add no commit/,
    ]) {
      assert.match(prompt, rule);
    }
  });

  test('the last commit is called unfinished work only when the engine made it', async () => {
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [{ title: UNFINISHED, file: 'new.txt' }, WORK]);
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });

    assert.match(ended.prompt, /EARLIER WORK in orders/);
    assert.doesNotMatch(ended.prompt, /The last commit is unfinished work/);
  });

  test('a branch without a commit of its own is no earlier work', async () => {
    Helpers.gitIn(box, 'remotes/acme/orders.git', 'branch', TICKET_BRANCH, 'main');
    Helpers.pushCommits(box, 'orders', 'main', [{ title: 'chore: main moved', file: 'moved.txt' }]);
    await prepare(box.settings());

    const [orders]: RepoRecord[] = reposOf();
    const head: string = Helpers.gitIn(box, CLONE, 'rev-parse', 'HEAD');
    assert.equal(orders?.earlier, undefined);
    assert.equal(head, remoteSha(box, 'orders', 'main'));
  });

  test('a branch older than the depth of the clone still has its common commit and only its own commits', async () => {
    const moved: EarlierCommit[] = Array.from({ length: 60 }, (_, i) => ({ title: `chore: main ${i}` }));
    Helpers.gitIn(box, 'seed-orders', 'checkout', '--quiet', '-b', 'work');
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    Helpers.gitIn(box, 'seed-orders', 'checkout', '--quiet', 'main');
    Helpers.pushCommits(box, 'orders', 'main', moved);
    await prepare(box.settings());

    const fork: string = Helpers.gitIn(box, CLONE, 'merge-base', 'origin/main', 'HEAD');
    const titles: string[] = earlierTitles();
    assert.equal(fork, base);
    assert.deepEqual(titles, [WORK.title]);
  });

  test('a branch that merged the default branch after an old fork point lists none of the default branch\'s commits', async () => {
    const moved: EarlierCommit[] = Array.from({ length: 60 }, (_, i) => ({ title: `chore: main ${i}` }));
    Helpers.pushCommits(box, 'orders', 'main', moved.slice(0, 5));
    Helpers.gitIn(box, 'seed-orders', 'checkout', '--quiet', '-b', 'work');
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    Helpers.gitIn(box, 'seed-orders', 'checkout', '--quiet', 'main');
    Helpers.pushCommits(box, 'orders', 'main', moved);
    Helpers.gitIn(box, 'seed-orders', 'checkout', '--quiet', 'work');
    Helpers.gitIn(box, 'seed-orders', 'merge', '--quiet', '-m', 'chore: merge main', 'main');
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, []);
    await prepare(box.settings());

    const titles: string[] = earlierTitles();
    assert.deepEqual(titles, [WORK.title, 'chore: merge main']);
  });

  test('no new commit: the earlier work without a pull request is incomplete, and with one it is a success', async () => {
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    await prepare(box.settings());

    const without: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });
    pullRequests = () => [ticketPullRequest()];
    const withOne: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });

    assert.equal(without.document.status, 'incomplete');
    assert.equal(without.document.error, 'work left unpublished: acme/orders has commits but no pull request');
    assert.equal(withOne.document.status, 'succeeded');
    assert.deepEqual(withOne.document.result, {
      branch: TICKET_BRANCH,
      pull_requests: [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }],
      unpublished: [],
    });
  });

  test('only empty commits are no changes, in a first build and in a continued one', async () => {
    await prepare(box.settings());
    const first: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-status-only' });

    box = codeSandbox(planOutput(both), { TICKET_ID: Helpers.TICKET_ID });
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [{ title: 'chore: check results, round 1' }]);
    await prepare(box.settings());
    const continued: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-status-only' });

    for (const { document, log } of [first, continued]) {
      assert.equal(document.status, 'succeeded');
      assert.match(log, /done: no changes/);
    }
  });

  test('an empty commit next to a real change is work', async () => {
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-status-only' });

    assert.equal(ended.document.status, 'incomplete');
  });

  test('a plan that dropped everything the earlier build did leaves no changes', async () => {
    Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok', FAKE_COMMAND: 'git -C orders revert --no-edit HEAD' });

    assert.equal(Helpers.gitIn(box, CLONE, 'rev-list', '--count', 'origin/main..HEAD'), '2');
    assert.equal(ended.document.status, 'succeeded');
    assert.match(ended.log, /done: no changes/);
  });

  for (const { name, deleted, change } of [
    { name: 'merged', deleted: false, change: { state: 'closed', merged_at: '2026-12-17T11:00:00Z' } },
    { name: 'closed', deleted: false, change: { state: 'closed' } },
    { name: 'merged with its branch deleted', deleted: true, change: { state: 'closed', merged_at: '2026-12-17T11:00:00Z' } },
  ]) {
    test(`a pull request that is ${name}: the build starts from the default branch on the run's branch`, async () => {
      Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
      const ended: PullRequestOnGitHub = ticketPullRequest(change);
      pullRequests = () => [ended];
      if (deleted) Helpers.gitIn(box, 'remotes/acme/orders.git', 'branch', '-D', TICKET_BRANCH);

      const log: string = await Helpers.captureLog(() => prepare(box.settings()));
      const { prompt }: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });

      const repos: RepoRecord[] = reposOf();
      assert.deepEqual(repos.map(({ dir, branch, base: from }) => ({ dir, branch, from })), [
        { dir: 'orders', branch: BRANCH, from: 'main' },
        { dir: 'types', branch: TICKET_BRANCH, from: 'main' },
      ]);

      assert.ok(!existsSync(join(box.dir, CLONE, 'status.txt')));
      assert.doesNotMatch(prompt, /EARLIER WORK/);
      assert.ok(prompt.includes(`Push only to ${BRANCH}, ${TICKET_BRANCH}.`));
      assert.ok(log.includes(`acme/orders: the pull request of ${TICKET_BRANCH} is merged or closed, so this build starts from the default branch on ${BRANCH}`));
    });
  }

  test('an open pull request next to a closed one: the build continues on the ticket\'s branch', async () => {
    const earlier: string = Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    pullRequests = () => [ticketPullRequest(), ticketPullRequest({ number: 11, state: 'closed' })];
    await prepare(box.settings());

    const [orders]: RepoRecord[] = reposOf();
    const head: string = Helpers.gitIn(box, CLONE, 'rev-parse', 'HEAD');
    assert.equal(orders?.branch, TICKET_BRANCH);
    assert.equal(head, earlier);
  });

  for (const { name, answer, message } of [
    {
      name: 'fails',
      answer: { status: 502, body: { message: 'Bad Gateway' } },
      message: `GitHub API error 502 on GET /repos/acme/orders/pulls?head=${encodeURIComponent(`acme:${TICKET_BRANCH}`)}&state=all&per_page=100: {"message":"Bad Gateway"}`,
    },
    { name: 'answers no list', answer: { body: {} }, message: `GitHub did not list the pull requests of ${TICKET_BRANCH} in acme/orders` },
  ]) {
    test(`a GitHub that ${name} when asked for the pull requests stops prepare before any clone`, async () => {
      box = codeSandbox(planOutput({ repositories: ['acme/orders'] }), { TICKET_ID: Helpers.TICKET_ID });
      pullsAnswer = answer;

      await assert.rejects(prepare(box.settings()), { message });

      const cloned: string[] = readdirSync(join(box.dir, 'workspace')).filter((folder) => !folder.startsWith('_'));
      assert.deepEqual(cloned, []);
    });
  }

  test('a pull request of another branch does not count', async () => {
    const earlier: string = Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [WORK]);
    pullsAnswer = { body: [{ ...pr12, state: 'closed', head: { ref: 'someone/else', sha: earlier } }] };
    await prepare(box.settings());

    const [orders]: RepoRecord[] = reposOf();
    const head: string = Helpers.gitIn(box, CLONE, 'rev-parse', 'HEAD');
    assert.equal(orders?.branch, TICKET_BRANCH);
    assert.equal(head, earlier);
  });
});

describe('code: a build that stops', () => {
  const UNFINISHED: string = 'chore: unfinished work of a build that stopped';
  const REMOTE: string = 'remotes/acme/orders.git';
  const TIMED_OUT: string = 'the agent timed out after 5s';
  let box: Sandbox;

  /** The titles on the ticket's branch on GitHub that main does not have, newest first. */
  function savedTitles(branch: string = TICKET_BRANCH, remote: string = REMOTE): string[] {
    const titles: string[] = Helpers.gitIn(box, remote, 'log', '--format=%s', `main..${branch}`).split('\n');

    return titles;
  }

  function branchesOf(remote: string): string[] {
    const names: string[] = Helpers.gitIn(box, remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');

    return names;
  }

  function writeHook(folder: string, name: string, script: string): void {
    const file: string = join(box.dir, folder, name);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
  }

  beforeEach(() => {
    box = codeSandbox(planOutput({ repositories: ['acme/orders', 'acme/types'] }), { TICKET_ID: Helpers.TICKET_ID });
  });

  test('a timeout: its commits and what was not committed are on the ticket\'s branch, and the next build starts there', async () => {
    box.env.AGENT_TIMEOUT = '5';
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-hang' });

    assert.equal(ended.document.status, 'failed');
    assert.equal(ended.document.error, TIMED_OUT);
    assert.deepEqual(savedTitles(), [UNFINISHED, 'Add order status']);
    // Saved before the check of the result, which would else have found changes that were not committed.
    assert.deepEqual(ended.document.result, { branch: TICKET_BRANCH, pull_requests: [], unpublished: [{ repository: 'acme/orders', problem: 'has commits but no pull request' }] });
    assert.equal(Helpers.gitIn(box, REMOTE, 'show', `${TICKET_BRANCH}:status.txt`), 'new endpoint, changed');
    assert.equal(Helpers.gitIn(box, REMOTE, 'show', `${TICKET_BRANCH}:new.txt`), 'not added yet');
    assert.match(Helpers.gitIn(box, REMOTE, 'log', '-1', '--format=%b', TICKET_BRANCH), /^Run 7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e stopped/);
    assert.ok(ended.log.includes(`saved the work of acme/orders on ${TICKET_BRANCH}`));
    // Nothing was done in the other repository, so no branch appears there.
    assert.deepEqual(branchesOf('remotes/acme/types.git'), ['main']);

    // The next build is a new pod: a new workspace, and a token of its own.
    for (const volume of ['workspace', 'token']) rmSync(join(box.dir, volume), { recursive: true });
    await prepare(box.settings());
    const next: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });
    assert.match(next.prompt, /EARLIER WORK in orders\/.*\n {4}\w+ Add order status\n {4}\w+ chore: unfinished work of a build that stopped\n {2}The last commit is unfinished work/);
  });

  test('every repository with work is saved', async () => {
    box.env.AGENT_TIMEOUT = '5';
    await prepare(box.settings());
    await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-hang', FAKE_COMMAND: 'echo new > types/status.ts' });

    assert.deepEqual(savedTitles(), [UNFINISHED, 'Add order status']);
    assert.deepEqual(savedTitles(TICKET_BRANCH, 'remotes/acme/types.git'), [UNFINISHED]);
  });

  test('a model error after a commit: the commit is saved, and the error is the model\'s', async () => {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: 'cd orders && echo x > a.txt && git add -A && git commit -qm "feat: a"' });

    assert.equal(ended.document.error, 'opencode exited with code 1: model overloaded');
    assert.deepEqual(savedTitles(), ['feat: a']);
  });

  test('commits without a pull request: the branch is saved, and the run is incomplete as before', async () => {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-unpushed' });

    assert.equal(ended.document.status, 'incomplete');
    assert.equal(ended.document.error, 'work left unpublished: acme/orders has commits but no pull request');
    assert.deepEqual(savedTitles(), ['Add order status']);
  });

  test('a check that fails: the branch is saved, and the error is the check\'s', async () => {
    await prepare(box.settings());
    pullsAnswer = { status: 502, body: { message: 'Bad Gateway' } };
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-unpushed' });

    assert.equal(ended.document.status, 'failed');
    assert.equal(ended.document.error, `GitHub API error 502 on GET /repos/acme/orders/pulls?head=${encodeURIComponent(`acme:${TICKET_BRANCH}`)}&state=all&per_page=1: {"message":"Bad Gateway"}`);
    assert.deepEqual(savedTitles(), ['Add order status']);
  });

  test('a success is not saved by the engine', async () => {
    await prepare(box.settings());
    pullRequests = () => [{ ...pr12, head: { ref: TICKET_BRANCH, sha: remoteSha(box, 'orders', TICKET_BRANCH) } }];
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code', FAKE_BRANCH: TICKET_BRANCH });

    assert.equal(ended.document.status, 'succeeded');
    assert.doesNotMatch(ended.log, /saved the work of/);
  });

  test('a failed run that changed nothing makes no branch on GitHub', async () => {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error' });

    assert.equal(ended.document.status, 'failed');
    assert.deepEqual(branchesOf(REMOTE), ['main']);
  });

  test('hooks of the repository that fail do not stop the save', async () => {
    await prepare(box.settings());
    // The model's own commits run the hooks, so they appear only after its commit.
    const hooks: string = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-push'].map((name) => `printf '#!/bin/sh\\nexit 1\\n' > .git/hooks/${name}; chmod +x .git/hooks/${name}`).join('; ');
    const command: string = `cd orders && echo x > a.txt && git add -A && git commit -qm "feat: a" && mkdir -p .git/hooks && ${hooks}; echo y > b.txt`;
    await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: command });

    assert.deepEqual(savedTitles(), [UNFINISHED, 'feat: a']);
  });

  test('a status in an empty commit the model did not push is saved with its whole body', async () => {
    box.env.AGENT_TIMEOUT = '5';
    await prepare(box.settings());
    const body: string = 'Done: plan steps 1-3\nLeft: step 4\nChecked: orders 1a2b3c4\nOpen:\n- standards, orders/a.ts:1: no type. Fix: add it.';
    const status: string = join(box.dir, 'status.md');
    writeFileSync(status, `chore: check results, round 1\n\n${body}\n`);
    await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'hang', FAKE_COMMAND: `cd orders && echo x > a.txt && git add -A && git commit -qm "feat: a" && git commit -q --allow-empty -F ${status}` });

    assert.deepEqual(savedTitles(), ['chore: check results, round 1', 'feat: a']);
    assert.equal(Helpers.gitIn(box, REMOTE, 'log', '-1', '--format=%b', TICKET_BRANCH), body);
  });

  test('a push GitHub refuses is in the log with its reason, and the run keeps its own error', async () => {
    box.env.AGENT_TIMEOUT = '5';
    await prepare(box.settings());
    writeHook(join(REMOTE, 'hooks'), 'pre-receive', 'echo "refusing to allow a GitHub App to create or update workflow" >&2; exit 1');
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-hang' });

    assert.equal(ended.document.error, TIMED_OUT);
    assert.match(ended.log, /WARNING: could not push the unfinished work of acme\/orders: git push failed \(exit 1\): remote: refusing to allow a GitHub App to create or update workflow/);
    assert.deepEqual(branchesOf(REMOTE), ['main']);
  });

  test('commits another build pushed meanwhile stay: the push is refused, never forced', async () => {
    box.env.AGENT_TIMEOUT = '5';
    await prepare(box.settings());
    const other: string = Helpers.pushCommits(box, 'orders', TICKET_BRANCH, [{ title: 'feat: another build', file: 'other.txt' }]);
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-hang' });

    assert.equal(ended.document.error, TIMED_OUT);
    assert.match(ended.log, /WARNING: could not push the unfinished work of acme\/orders: .*rejected/s);
    assert.equal(remoteSha(box, 'orders', TICKET_BRANCH), other);
  });

  test('a clone on another branch: its uncommitted changes are named as not saved, and the run\'s branch is still pushed', async () => {
    await prepare(box.settings());
    const command: string = 'cd orders && echo x > a.txt && git add -A && git commit -qm "feat: a" && git checkout -q --detach && echo y > b.txt';
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: command });

    assert.ok(ended.log.includes(`WARNING: the clone of acme/orders is not on ${TICKET_BRANCH}, so its uncommitted changes`));
    assert.deepEqual(savedTitles(), ['feat: a']);
  });

  test('a commit that fails is in the log, and what was committed is still pushed', async () => {
    await prepare(box.settings());
    const command: string = 'cd orders && echo x > a.txt && git add -A && git commit -qm "feat: a" && echo y > b.txt && git config filter.broken.clean false && git config filter.broken.required true && echo "b.txt filter=broken" > .git/info/attributes';
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: `mkdir -p orders/.git/info; ${command}` });

    assert.match(ended.log, /WARNING: could not commit the unfinished work of acme\/orders: git add failed/);
    assert.deepEqual(savedTitles(), ['feat: a']);
  });

  test('a merge with conflicts is aborted: the commits before it and new files are saved, the conflict markers are not', async () => {
    await prepare(box.settings());
    const command: string = 'cd orders && git checkout -qb other && echo theirs > README.md && git commit -qam "feat: theirs" && git checkout -q - && echo ours > README.md && git commit -qam "feat: ours"; git merge -q other; echo new > new.txt';
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: command });

    const saved: string = Helpers.gitIn(box, REMOTE, 'show', `${TICKET_BRANCH}:README.md`);
    const parents: string[] = Helpers.gitIn(box, REMOTE, 'log', '-1', '--format=%p', TICKET_BRANCH).split(' ');
    assert.equal(ended.document.error, 'opencode exited with code 1: model overloaded');
    assert.deepEqual(savedTitles(), [UNFINISHED, 'feat: ours']);
    assert.equal(saved, 'ours');
    assert.equal(parents.length, 1);
    assert.match(ended.log, /WARNING: a merge in acme\/orders still had conflicts, so it was aborted\. The merge, and what was staged during it, is not saved: the next build has to merge again/);
  });

  test('conflicts that are not of a merge are not committed, and the commits are still pushed', async () => {
    await prepare(box.settings());
    const command: string = 'cd orders && echo stashed > README.md && git stash -q && echo ours > README.md && git commit -qam "feat: ours"; git stash pop';
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: command });

    const saved: string = Helpers.gitIn(box, REMOTE, 'show', `${TICKET_BRANCH}:README.md`);
    assert.deepEqual(savedTitles(), ['feat: ours']);
    assert.equal(saved, 'ours');
    assert.match(ended.log, /WARNING: could not commit the unfinished work of acme\/orders: git merge failed/);
  });

  test('a file that holds a secret the engine knows is left out and named, and the rest is saved', async () => {
    await prepare(box.settings());
    const token: string = readFileSync(join(box.dir, 'token', 'token'), 'utf8').trim();
    const command: string = `cd orders && printf 'KEY=sk-virtual' > 'my key.env' && printf '\\000\\377${token}' > '*.env' && echo fine > ab.env && echo sk-virtual >> README.md && echo fine > d.txt && ln -s . loop`;
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: command });

    const files: string[] = Helpers.gitIn(box, REMOTE, 'ls-tree', '--name-only', TICKET_BRANCH).split('\n');
    const readme: string = Helpers.gitIn(box, REMOTE, 'show', `${TICKET_BRANCH}:README.md`);
    assert.deepEqual(savedTitles(), [UNFINISHED]);
    assert.deepEqual(files, ['README.md', 'ab.env', 'd.txt', 'loop']);
    assert.equal(readme, '# orders');
    assert.ok(ended.log.includes('WARNING: not saved from acme/orders, as they hold a secret of this run: *.env, README.md, my key.env\n'));
    assert.ok(!ended.log.includes(token));
  });

  test('a merge that is resolved but not committed is not saved without its files that hold a secret', async () => {
    await prepare(box.settings());
    const command: string = 'cd orders && git checkout -qb other && echo theirs > README.md && git commit -qam "feat: theirs" && git checkout -q - && echo ours > a.txt && git add -A && git commit -qm "feat: ours" && git merge -q --no-ff --no-commit other && echo sk-virtual >> README.md';
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: command });

    assert.deepEqual(savedTitles(), ['feat: ours']);
    assert.match(ended.log, /WARNING: could not commit the unfinished work of acme\/orders: a merge is not committed yet, and these files hold a secret of this run: README\.md/);
  });

  for (const { name, command, files } of [
    { name: 'a deleted file', command: 'rm README.md && echo x > a.txt', files: ['a.txt'] },
    { name: 'a nested repository', command: 'git init -q sub && git -C sub commit -q --allow-empty -m "feat: sub" && echo x > a.txt', files: ['README.md', 'a.txt', 'sub'] },
  ]) {
    test(`${name} does not stop the save`, async () => {
      await prepare(box.settings());
      const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: `cd orders && ${command}` });

      const saved: string[] = Helpers.gitIn(box, REMOTE, 'ls-tree', '--name-only', TICKET_BRANCH).split('\n');
      assert.deepEqual(savedTitles(), [UNFINISHED]);
      assert.deepEqual(saved, files);
      assert.doesNotMatch(ended.log, /could not commit/);
    });
  }

  test('when every file left holds a secret, there is no commit and no branch', async () => {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: 'echo sk-virtual > orders/key.txt' });

    assert.deepEqual(branchesOf(REMOTE), ['main']);
    assert.match(ended.log, /WARNING: not saved from acme\/orders, as they hold a secret of this run: key\.txt/);
    assert.doesNotMatch(ended.log, /could not commit/);
  });

  test('a file that holds a token of an MCP server of forge is not saved', async () => {
    box = codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID, MCP_CODE: 'fedcba9876543210'.repeat(4) });
    instructions = Helpers.forgeInstructions(TASK, { repositories: ['acme/orders'] });
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'error', FAKE_COMMAND: `echo ${MCP_SERVER.token} > orders/key.txt` });

    assert.deepEqual(branchesOf(REMOTE), ['main']);
    assert.match(ended.log, /WARNING: not saved from acme\/orders, as they hold a secret of this run: key\.txt/);
  });

  test('a save that takes too long is given up, and the run keeps its own error', async () => {
    box.env.AGENT_TIMEOUT = '5';
    await prepare(box.settings());
    box.env.SAVE_TIMEOUT = '0.001';
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-hang' });

    assert.equal(ended.document.error, TIMED_OUT);
    assert.match(ended.log, /WARNING: could not push the unfinished work of acme\/orders: the time to save it \(SAVE_TIMEOUT\) ran out/);
    assert.deepEqual(branchesOf(REMOTE), ['main']);
  });

  test('a clone git cannot read counts as changed, with git\'s reason in the log', async () => {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok', FAKE_COMMAND: 'echo broken > orders/.git/HEAD' });

    assert.equal(ended.document.status, 'incomplete');
    assert.match(ended.log, /WARNING: could not compare acme\/orders with its default branch, so it counts as changed: \S/);
    assert.match(ended.log, /WARNING: could not commit the unfinished work of acme\/orders: git symbolic-ref failed \(exit 128\): \S/);
  });

  test('a fix run that times out pushes to the pull request\'s branch', async () => {
    instructions = fixInstructions([ticketPr12]);
    pullRequest12 = openPullRequest12;
    box = codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID, AGENT_TIMEOUT: '5' });
    Helpers.pushCommits(box, 'orders', FIX_BRANCH, [{ title: 'feat: earlier run', file: 'earlier.txt' }]);
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code-hang', FAKE_COMMAND: 'echo x > types/x.txt' });

    // The ticket's other repository is only read in a fix run, so what is in it stays there.
    assert.deepEqual(branchesOf('remotes/acme/types.git'), ['main']);
    assert.doesNotMatch(ended.log, /acme\/types is not on|saved the work of acme\/types/);
    assert.equal(ended.document.error, TIMED_OUT);
    assert.deepEqual(savedTitles(FIX_BRANCH), [UNFINISHED, 'Add order status', 'feat: earlier run']);
    assert.deepEqual(branchesOf(REMOTE).toSorted(), [FIX_BRANCH, 'main'].toSorted());
  });

  for (const { name, titles, told } of [
    { name: 'ends with unfinished work: the fix run is told to finish or remove it', titles: ['feat: earlier run', UNFINISHED], told: true },
    { name: 'has a later commit on top of unfinished work: the fix run is told nothing', titles: [UNFINISHED, 'feat: finished'], told: false },
  ]) {
    test(`a pull request's branch that ${name}`, async () => {
      const commits: EarlierCommit[] = titles.map((title, index) => ({ title, file: `${index}.txt` }));
      instructions = fixInstructions([ticketPr12]);
      pullRequest12 = openPullRequest12;
      box = codeSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID });
      Helpers.pushCommits(box, 'orders', FIX_BRANCH, commits);
      await prepare(box.settings());
      const { prompt }: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'ok' });

      const text: RegExp = /- UNFINISHED WORK in orders\/: an earlier run stopped, .*\n.*finish or remove that work, also when no review asks for it\./;
      assert.match(prompt, /FIX MODE/);
      assert.equal(text.test(prompt), told);
    });
  }
});

test('code: the agent\'s own prompt says when to push, when to open pull requests and how to keep the status', () => {
  const file: string = join(import.meta.dirname, '../agents/code/system-prompt.md');
  const prompt: string = readFileSync(file, 'utf8');

  assert.match(prompt, /Push twice, and open the pull requests only at the end:\n- Once the code is written and committed, before you start the build and the tests: push your branch\./);
  assert.match(prompt, /Don't push after every commit/);
  assert.match(prompt, /- Commit after each finished part of the plan\. .*\n {4}Done: .*\n {4}Left: /);
  // Only forge's prompt has checks, so only that one says how to save their results.
  assert.doesNotMatch(prompt, /--allow-empty|Passed:/);
});
