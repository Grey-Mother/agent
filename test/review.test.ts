import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { PULL_REQUEST_READ_PERMISSIONS, REVIEW_PERMISSIONS } from '../src/engine/github-app.ts';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import { APP_LOGIN, createPullRequestRef, createRemote, forgeInstructions, forgeReportAnswer, githubAppRoutes, llmRoutes, mockServer, sandbox } from './helpers.ts';
import type { MockServer, Sandbox } from './helpers.ts';

let github: MockServer;
let llm: MockServer;
let forge: MockServer;
let reviews: unknown[] = [];
let headSha = '';
/** What GitHub says about pull request 12 of acme/orders. */
let state = 'open';
/** What forge answers when asked for the instructions of a review run. */
let instructions: unknown = null;
const RUN_PATH = '/v1/tickets/35c396a1-bff2-46c2-9354-3b5216996597/runs/9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d';

const codeOutput = (pullRequests: unknown[]): unknown => ({
  version: 1,
  run_id: 'code-1',
  agent_type: 'code',
  status: 'succeeded',
  task: 'Add an order status endpoint.',
  result: { branch: 'agent/code-1', pull_requests: pullRequests, unpublished: [] },
});
// A pull request as a code run reports it, and as forge lists it on the ticket: the three fields of forge's contract.
const pr12 = { repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' };

before(async () => {
  github = await mockServer(githubAppRoutes, (request) => {
    if (request.path === '/repos/acme/orders/pulls/12') return { body: { state, merged: false, base: { ref: 'main' }, head: { sha: headSha } } };
    if (request.path === '/repos/acme/web/pulls/3') return { body: { state: 'closed', merged: true, base: { ref: 'main' }, head: { sha: 'x' } } };
    if (request.path.startsWith('/repos/acme/orders/pulls/12/reviews')) return { body: reviews };
    return undefined;
  });
  llm = await mockServer(llmRoutes);
  forge = await mockServer((request) => {
    if (request.method === 'PATCH' && request.path === RUN_PATH) return forgeReportAnswer(request);
    if (request.method === 'GET' && request.path === `${RUN_PATH}/instructions`) return instructions ? { body: instructions } : undefined;
    return undefined;
  });
});
after(async () => {
  await Promise.all([github.close(), llm.close(), forge.close()]);
});
// NOTE: every test starts with pull request 12 open on GitHub and no instructions in forge
beforeEach(() => {
  state = 'open';
  instructions = null;
});

function reviewSandbox(input: unknown, extra: Record<string, string> = {}): Sandbox {
  const box = sandbox('review', { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1`, ...extra });
  createRemote(box, 'orders');
  headSha = createPullRequestRef(box, 'orders', 12);
  if (input) writeFileSync(join(box.dir, 'input', 'input.json'), JSON.stringify(input));
  github.requests.length = 0;
  return box;
}

test('review: prepare mints a token that can comment but not push, and checks out the pull request', async () => {
  // acme/web's pull request is merged on GitHub. The input does not say: a pull request there has no state.
  const box = reviewSandbox(codeOutput([pr12, { repository: 'acme/web', number: 3, url: 'https://github.com/acme/web/pull/3' }]));
  await prepare(box.settings());

  // A token that can only read pull requests asks GitHub which are open. The agent's token covers only those.
  const minted = github.requests.filter((r) => r.method === 'POST').map((r) => r.body);
  assert.deepEqual(minted, [
    { repositories: ['orders', 'web'], permissions: PULL_REQUEST_READ_PERMISSIONS },
    { repositories: ['orders'], permissions: REVIEW_PERMISSIONS },
  ]);
  assert.deepEqual(PULL_REQUEST_READ_PERMISSIONS, { pull_requests: 'read', metadata: 'read' });
  // The asking token is revoked once it has asked: it is the one sent with the DELETE.
  const revoked = github.requests.filter((r) => r.method === 'DELETE');
  assert.deepEqual(revoked.map((r) => r.path), ['/installation/token']);
  assert.match(revoked[0]?.headers.authorization ?? '', /^Bearer ghs_test_.*_orders_web$/);
  assert.equal(REVIEW_PERMISSIONS.contents, 'read');
  assert.deepEqual(readdirSync(join(box.dir, 'token')), ['token']);
  assert.match(readFileSync(join(box.dir, 'token', 'token'), 'utf8'), /_orders$/);

  const clone = join(box.dir, 'workspace', 'orders');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone }).toString().trim(), headSha);
  assert.equal(readFileSync(join(clone, 'feature.txt'), 'utf8'), 'proposed change\n');
  const targets = JSON.parse(readFileSync(join(box.dir, 'meta', 'pull-requests.json'), 'utf8'));
  assert.deepEqual(targets, [{ repository: 'acme/orders', number: 12, url: pr12.url, dir: 'orders', base: 'main', head_sha: headSha }]);
  // Who the reviews will be posted as: the check at the end looks for this author.
  assert.equal(readFileSync(join(box.dir, 'meta', 'app-login'), 'utf8'), APP_LOGIN);
});

test('review: pull requests outside the organization, or with a URL that does not match the repository, get no token', async () => {
  for (const [pullRequests, message] of [
    [[{ ...pr12, repository: 'other-org/orders', url: 'https://github.com/other-org/orders/pull/12' }], /other-org\/orders is not in the acme organization/],
    [[{ ...pr12, url: 'https://github.com/acme/secrets/pull/12' }], /the pull request URL must look like https:\/\/github\.com\/acme\/orders\/pull\/<its number>/],
    [[{ ...pr12, url: 'https://evil.example/acme/orders/pull/12' }], /the pull request URL must look like/],
    [[{ ...pr12, number: 13 }], /the pull request URL must look like/],
    [[{ repo: 'acme/orders', url: pr12.url }], /each of result\.pull_requests needs a repository, a number and a url/],
    [[], /the ticket has no pull request that is not merged/],
    [[{ ...pr12, merged: '2026-12-17T11:00:00.000Z' }], /the ticket has no pull request that is not merged/],
  ] as const) {
    const box = reviewSandbox(codeOutput([...pullRequests]));
    await assert.rejects(prepare(box.settings()), message);
    assert.equal(github.requests.length, 0);
  }
});

test('review: a pull request GitHub has as closed is not reviewed, and the agent gets no token', async () => {
  const box = reviewSandbox(codeOutput([pr12]));
  state = 'closed';
  await assert.rejects(prepare(box.settings()), { message: 'nothing to review: no pull request of the ticket is open' });
  assert.deepEqual(github.requests.filter((r) => r.method === 'POST').map((r) => r.body.permissions), [PULL_REQUEST_READ_PERMISSIONS]);
  assert.ok(!existsSync(join(box.dir, 'token', 'token')));
});

test('review: a review posted during the run plus a verdict is a success', async () => {
  const box = reviewSandbox(codeOutput([pr12]));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'review';
  process.env.FAKE_OPENCODE_RECORD = join(box.dir, 'opencode-call.json');
  const now = new Date(Date.now() + 1000).toISOString();
  reviews = [
    { submitted_at: '2020-01-01T00:00:00Z', user: { login: APP_LOGIN, type: 'Bot' }, html_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-1' },
    { submitted_at: now, user: { login: 'someone', type: 'User' }, html_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-2' },
    { submitted_at: now, user: { login: 'Acme-Agents[bot]', type: 'Bot' }, html_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-3' },
    { submitted_at: now, user: { login: 'another-app[bot]', type: 'Bot' }, html_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-4' },
  ];

  const document = await run(box.settings());

  assert.equal(document.status, 'succeeded');
  assert.deepEqual(document.result, {
    // Exactly the fields forge's contract has for a review. The rest is in details.
    reviews: [{ repository: 'acme/orders', number: 12, verdict: 'request_changes' }],
    details: [{ repository: 'acme/orders', number: 12, url: pr12.url, summary: 'Missing a test.', review_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-3' }],
    missing: [],
  });
  const { prompt } = JSON.parse(readFileSync(join(box.dir, 'opencode-call.json'), 'utf8'));
  assert.match(prompt, /^Add an order status endpoint\./);
  assert.match(prompt, /orders\/ {3}https:\/\/github\.com\/acme\/orders\/pull\/12 {3}\(into main\)/);
  assert.match(prompt, new RegExp(`threads as\\s+${APP_LOGIN.replace(/[[\]]/g, '\\$&')};`));
  const config = JSON.parse(readFileSync(join(box.dir, 'etc-opencode', 'opencode.json'), 'utf8'));
  // Later rules win: what a shell command ends up as.
  const effect = (command: string): string | undefined =>
    config.permissions.findLast((rule: any) => rule.action === 'shell' && new RegExp(`^${rule.resource.split('*').map((s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(command))?.effect;
  assert.equal(effect('gh api graphql -f thread=T -f query=\'mutation { resolveReviewThread }\''), 'allow');
  assert.equal(effect('gh api repos/acme/orders/pulls/12/reviews --input /tmp/review.json'), 'allow');
  assert.equal(effect('gh api repos/acme/orders/pulls/12/merge -X PUT'), 'deny');
  assert.equal(effect('gh api graphql -f query=\'mutation { mergePullRequest }\''), 'deny');
  assert.equal(effect('gh api graphql -f query=\'mutation { closePullRequest }\''), 'deny');
  assert.equal(effect('gh pr review https://github.com/acme/orders/pull/12 --approve'), 'deny');
  assert.equal(effect('git push origin HEAD'), 'deny');
  assert.ok(existsSync(join(box.dir, 'home', '.config', 'opencode', 'skills', 'review-threads', 'SKILL.md')));
});

test('review: a verdict without a review on GitHub makes the run incomplete', async () => {
  const box = reviewSandbox(codeOutput([pr12]));
  await prepare(box.settings());
  process.env.FAKE_OPENCODE_SCENARIO = 'review';
  // An old review by the App, and one posted during the run by another bot: neither is this run's.
  reviews = [
    { submitted_at: '2020-01-01T00:00:00Z', user: { login: APP_LOGIN, type: 'Bot' }, html_url: 'old' },
    { submitted_at: new Date(Date.now() + 1000).toISOString(), user: { login: 'another-app[bot]', type: 'Bot' }, html_url: 'not ours' },
  ];

  await assert.rejects(run(box.settings()), /incomplete: review missing: https:\/\/github\.com\/acme\/orders\/pull\/12 has no review on GitHub from this run/);
  const document = JSON.parse(readFileSync(join(box.dir, 'out', 'output.json'), 'utf8'));
  assert.equal(document.status, 'incomplete');
  assert.equal(document.result.reviews.length, 0);
});

test('review: with forge, the report that ends the run fits forge\'s contract', async () => {
  // Forge lists the ticket's merged pull requests too. They are not reviewed again, and a repository can have one next to an open one.
  const merged = '2026-12-17T11:00:00.000Z';
  instructions = forgeInstructions('Review the pull requests of ticket GM-12 against it.\n\n# Order status', {
    repositories: ['acme/orders', 'acme/web'],
    pull_requests: [{ repository: 'acme/orders', number: 7, url: 'https://github.com/acme/orders/pull/7', merged }, pr12, { repository: 'acme/web', number: 3, url: 'https://github.com/acme/web/pull/3', merged }],
  });
  const box = reviewSandbox(null, { FORGE_API_URL: forge.url, TICKET_ID: '35c396a1-bff2-46c2-9354-3b5216996597' });
  await prepare(box.settings());
  assert.equal(readFileSync(join(box.dir, 'meta', 'task'), 'utf8'), 'Review the pull requests of ticket GM-12 against it.\n\n# Order status');
  // GitHub is asked about the one pull request forge has not seen merged, and no token covers acme/web.
  assert.deepEqual(github.requests.filter((r) => r.method === 'POST').map((r) => r.body.repositories), [['orders'], ['orders']]);
  // This review names the repository as the image's own prompt does; forge's prompt says `repo`, which the other tests use.
  process.env.FAKE_REVIEW_FIELD = 'repository';
  process.env.FAKE_OPENCODE_SCENARIO = 'review';
  reviews = [{ submitted_at: new Date(Date.now() + 1000).toISOString(), user: { login: APP_LOGIN, type: 'Bot' }, html_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-3' }];
  forge.requests.length = 0;

  // The test's forge refuses a report with 400 as forge does, and the run would then fail.
  const document = await run(box.settings());

  const ended = forge.requests.at(-1)?.body;
  assert.deepEqual(forge.requests.map((r) => `${r.method} ${r.body.status}`), ['PATCH running', 'PATCH succeeded']);
  assert.deepEqual(ended, JSON.parse(JSON.stringify(document)));
  assert.deepEqual(ended.result.reviews, [{ repository: 'acme/orders', number: 12, verdict: 'request_changes' }]);
  // A new review link every round would fill the ticket's 20 artifacts, so a review reports none.
  assert.ok(!('artifacts' in ended.result));
  assert.equal(ended.result.details[0].review_url, 'https://github.com/acme/orders/pull/12#pullrequestreview-3');
  delete process.env.FAKE_REVIEW_FIELD;
});
