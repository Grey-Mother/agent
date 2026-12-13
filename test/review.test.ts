import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { REVIEW_PERMISSIONS } from '../src/engine/github-app.ts';
import { prepare } from '../src/engine/prepare.ts';
import { run } from '../src/engine/run.ts';
import { APP_LOGIN, createPullRequestRef, createRemote, githubAppRoutes, llmRoutes, mockServer, sandbox } from './helpers.ts';
import type { MockServer, Sandbox } from './helpers.ts';

let github: MockServer;
let llm: MockServer;
let reviews: unknown[] = [];
let headSha = '';

const codeOutput = (pullRequests: unknown[]): unknown => ({
  version: 1,
  run_id: 'code-1',
  agent_type: 'code',
  status: 'succeeded',
  task: 'Add an order status endpoint.',
  result: { branch: 'agent/code-1', pull_requests: pullRequests, unpublished: [] },
});
const pr12 = { repo: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12', title: 't', draft: true, state: 'open' };

before(async () => {
  github = await mockServer(githubAppRoutes, (request) => {
    if (request.path === '/repos/acme/orders/pulls/12') return { body: { base: { ref: 'main' }, head: { sha: headSha } } };
    if (request.path.startsWith('/repos/acme/orders/pulls/12/reviews')) return { body: reviews };
    return undefined;
  });
  llm = await mockServer(llmRoutes);
});
after(async () => {
  await Promise.all([github.close(), llm.close()]);
});

function reviewSandbox(input: unknown): Sandbox {
  const box = sandbox('review', { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1` });
  createRemote(box, 'orders');
  headSha = createPullRequestRef(box, 'orders', 12);
  writeFileSync(join(box.dir, 'input', 'input.json'), JSON.stringify(input));
  github.requests.length = 0;
  return box;
}

test('review: prepare mints a token that can comment but not push, and checks out the pull request', async () => {
  const box = reviewSandbox(codeOutput([pr12, { ...pr12, repo: 'acme/web', url: 'https://github.com/acme/web/pull/3', state: 'merged' }]));
  await prepare(box.settings());

  const minted = github.requests.filter((r) => r.method === 'POST').map((r) => r.body);
  assert.deepEqual(minted, [{ repositories: ['orders'], permissions: REVIEW_PERMISSIONS }]);
  assert.equal(REVIEW_PERMISSIONS.contents, 'read');

  const clone = join(box.dir, 'workspace', 'orders');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: clone }).toString().trim(), headSha);
  assert.equal(readFileSync(join(clone, 'feature.txt'), 'utf8'), 'proposed change\n');
  const targets = JSON.parse(readFileSync(join(box.dir, 'meta', 'pull-requests.json'), 'utf8'));
  assert.deepEqual(targets, [{ repo: 'acme/orders', number: 12, url: pr12.url, dir: 'orders', base: 'main', head_sha: headSha }]);
  // Who the reviews will be posted as: the check at the end looks for this author.
  assert.equal(readFileSync(join(box.dir, 'meta', 'app-login'), 'utf8'), APP_LOGIN);
});

test('review: pull requests outside the organization, or with a URL that does not match the repository, get no token', async () => {
  for (const [pullRequests, message] of [
    [[{ ...pr12, repo: 'other-org/orders', url: 'https://github.com/other-org/orders/pull/12' }], /other-org\/orders is not in the acme organization/],
    [[{ ...pr12, url: 'https://github.com/acme/secrets/pull/12' }], /the pull request URL must look like https:\/\/github\.com\/acme\/orders\/pull\/<number>/],
    [[{ ...pr12, url: 'https://evil.example/acme/orders/pull/12' }], /the pull request URL must look like/],
    [[{ ...pr12, state: 'closed' }], /no pull request in the input is open/],
    [[], /lists no pull requests/],
  ] as const) {
    const box = reviewSandbox(codeOutput([...pullRequests]));
    await assert.rejects(prepare(box.settings()), message);
    assert.equal(github.requests.length, 0);
  }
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
    reviews: [{ repo: 'acme/orders', number: 12, url: pr12.url, verdict: 'request_changes', summary: 'Missing a test.', review_url: 'https://github.com/acme/orders/pull/12#pullrequestreview-3' }],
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
