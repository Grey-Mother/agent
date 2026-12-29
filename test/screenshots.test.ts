// The screenshots of a UI change, from the files the model leaves in _output/ to the pull request and forge.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
// NOTE: node:test exists only under that name, so it keeps its prefix
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Answer, Ended, MockServer, Recorded, Sandbox } from './helpers.ts';
import { prepare } from '../src/engine/prepare.ts';
import { dirname, join } from 'path';
import * as Helpers from './helpers.ts';
import { fileURLToPath } from 'url';
import assert from 'assert/strict';

interface Entry {
  repository: string;
  screen: string;
  state: string;
  size: string;
  before: string | null;
  after: string | null;
}

interface Summary {
  taken: number;
  saved: number;
  reason: string;
}

const START: string = '<!-- forge:screenshots:start -->';
const END: string = '<!-- forge:screenshots:end -->';
const BRANCH: string = `agent/${Helpers.TICKET_ID}`;
const FOLDER: string = `.forge-screenshots/${Helpers.RUN_IDS.code}`;
const RUN_PATH: string = `/v1/tickets/${Helpers.TICKET_ID}/runs/${Helpers.RUN_IDS.code}`;
const REMOTE: string = 'remotes/acme/orders.git';
const ADD: string = 'chore: add screenshots for the pull request';
const REMOVE: string = 'chore: remove the screenshots again';
const UI_PLAN: string = '## Goal\nDo it.\n\n## UI changes\n| Repository | Screen | State | How to reach it | Sizes |\n|---|---|---|---|---|\n| acme/orders | Orders | one order | /orders | desktop, phone |\n\n## Risks\nNone\n';
const PLAIN_PLAN: string = '## Goal\nDo it.\n\n## UI changes\nNone\n\n## Risks\nMany\n';
const PULL: RegExp = /^\/repos\/acme\/(orders|types)\/pulls\/12$/;
const PULLS: RegExp = /^\/repos\/acme\/(orders|types)\/pulls\?/;

describe('screenshots', () => {
  let github: MockServer;
  let forge: MockServer;
  let llm: MockServer;
  let box: Sandbox;
  /** The text of each repository's pull request, as GitHub has it. */
  let bodies: Record<string, string>;
  /** The ticket's artifacts, with their content. */
  let ticket: { id: string; type: string; name: string; content: string }[];
  let ticketPulls: object[];
  let repositories: string[];
  /** What GitHub answers to the next PATCH calls instead of taking them. */
  let patchAnswers: Answer[];
  /** What GitHub shows as the head of a pull request, before what it really is. */
  let oldHeads: string[];
  let saveAnswer: (request: Recorded) => Answer | undefined;
  let reportAnswer: (request: Recorded) => Answer;

  const headOf = (name: string): string => Helpers.gitIn(box, `remotes/acme/${name}.git`, 'rev-parse', `refs/heads/${BRANCH}`);

  function pullsOf(name: string): object[] {
    const branches: string = Helpers.gitIn(box, `remotes/acme/${name}.git`, 'branch', '--list', BRANCH);
    if (!branches || !(name in bodies)) return [];
    const sha: string = oldHeads.shift() ?? headOf(name);
    const pulls: object[] = [{ number: 12, html_url: `https://github.com/acme/${name}/pull/12`, state: 'open', draft: true, merged_at: null, head: { ref: BRANCH, sha } }];

    return pulls;
  }

  function pullRoute({ method, path, body }: Recorded): Answer | undefined {
    const [, listed]: (string | undefined)[] = PULLS.exec(path) ?? [];
    if (listed) return { body: pullsOf(listed) };
    const [, name]: (string | undefined)[] = PULL.exec(path) ?? [];
    if (!name) return undefined;

    if (method === 'PATCH') {
      const refused: Answer | undefined = patchAnswers.shift();
      if (refused) return refused;
      bodies[name] = body.body;
    }

    const repo: object = { full_name: `acme/${name}` };
    const answer: Answer = { body: { number: 12, state: 'open', body: bodies[name], head: { ref: BRANCH, repo }, base: { ref: 'main' } } };

    return answer;
  }

  function forgeRoute(request: Recorded): Answer | undefined {
    const { method, path }: Recorded = request;
    const artifact: { id: string } | undefined = ticket.find(({ id }) => path === `/v1/artifacts/${id}`);
    if (method === 'PATCH') return reportAnswer(request);
    if (artifact) return { body: artifact };
    if (path !== `${RUN_PATH}/instructions`) return saveAnswer(request) ?? Helpers.artifactRoutes(request);

    const artifacts: object[] = ticket.map(({ id, type, name }) => ({ id, type, name }));
    const answer: Answer = { body: Helpers.forgeInstructions('Do it.', { repositories, artifacts, pull_requests: ticketPulls }) };

    return answer;
  }

  before(async () => {
    github = await Helpers.mockServer(Helpers.githubAppRoutes, pullRoute);
    llm = await Helpers.mockServer(Helpers.llmRoutes);
    forge = await Helpers.mockServer(forgeRoute);
  });

  after(async () => {
    await Promise.all([github.close(), llm.close(), forge.close()]);
  });

  beforeEach(() => {
    box = Helpers.sandbox('code', { GITHUB_API_URL: github.url, LLM_BASE_URL: `${llm.url}/v1`, FORGE_API_URL: forge.url, TICKET_ID: Helpers.TICKET_ID });
    Helpers.createRemote(box, 'orders');
    Helpers.createRemote(box, 'types');
    github.requests.length = 0;
    forge.requests.length = 0;
    bodies = { orders: 'What it does.', types: 'The types.' };
    ticket = [{ id: 'plan-1', type: 'plan', name: 'Plan', content: UI_PLAN }];
    ticketPulls = [];
    repositories = ['acme/orders'];
    patchAnswers = [];
    oldHeads = [];
    saveAnswer = () => undefined;
    reportAnswer = (request) => Helpers.forgeReportAnswer(request);
  });

  const image = (file: string): Buffer => {
    const width: number = file.includes('mobile') ? 390 : 1440;
    const png: Buffer = Helpers.testPng(width, file);

    return png;
  };

  function entry(size: string, changes: Partial<Entry> = {}): Entry {
    const made: Entry = { repository: 'acme/orders', screen: 'Orders', state: 'one order', size, before: `${size}-before.png`, after: `${size}-after.png`, ...changes };

    return made;
  }

  const bothSizes = (): Entry[] => [entry('desktop'), entry('mobile')];

  // NOTE: what the model leaves in _output/; its command copies it there while it runs
  function handOver(content: unknown, files: Record<string, Buffer> = {}): string {
    const folder: string = join(box.dir, 'handover');
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(join(folder, 'screenshots'), { recursive: true });
    const text: string = typeof content === 'string' ? content : JSON.stringify(content);
    writeFileSync(join(folder, 'screenshots.json'), text);
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(folder, 'screenshots', name), bytes);
    const command: string = `mkdir -p _output && cp -RP ${folder}/. _output/`;

    return command;
  }

  function handOverShots(entries: Entry[], files: Record<string, Buffer> = {}, reason: string = ''): string {
    const names: string[] = entries.flatMap((shot) => [shot.before, shot.after]).filter((name) => name !== null);
    const images: Record<string, Buffer> = Object.fromEntries(names.map((name) => [name, image(name)]));
    const command: string = handOver({ reason, screenshots: entries }, { ...images, ...files });

    return command;
  }

  async function build(command: string, extra: Record<string, string> = {}): Promise<Ended> {
    await prepare(box.settings());
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code', FAKE_BRANCH: BRANCH, FAKE_COMMAND: command, ...extra });

    return ended;
  }

  const resultOf = ({ document }: Ended): Record<string, any> => document.result as Record<string, any>;
  const summaryOf = (ended: Ended): Summary => resultOf(ended).screenshots;
  const imagesSent = (): Record<string, any>[] => forge.requests.filter(({ method }) => method === 'POST').map(({ body }) => body);
  const patches = (): Recorded[] => github.requests.filter(({ method }) => method === 'PATCH');
  const titles = (name: string = 'orders'): string[] => Helpers.gitIn(box, `remotes/acme/${name}.git`, 'log', '--format=%s', `main..${BRANCH}`).split('\n');
  const addCommit = (name: string = 'orders'): string => Helpers.gitIn(box, `remotes/acme/${name}.git`, 'rev-parse', `${BRANCH}~1`);
  const filesAt = (ref: string, name: string = 'orders'): string[] => Helpers.gitIn(box, `remotes/acme/${name}.git`, 'ls-tree', '-r', '--name-only', ref).split('\n');

  function assertNothingPublished(): void {
    assert.deepEqual(titles(), ['Add order status']);
    assert.equal(patches().length, 0);
    assert.deepEqual(imagesSent(), []);
  }

  test('both sizes are pushed as two commits, shown in the pull request and saved in forge', async () => {
    const ended: Ended = await build(handOverShots(bothSizes()));

    const sha: string = addCommit();
    const url = (file: string): string => `https://github.com/acme/orders/raw/${sha}/${FOLDER}/${file}`;
    const section: string = [
      START,
      '## Screenshots',
      'Taken with made-up data.',
      '',
      '### Orders: one order',
      '| Size | Before | After |',
      '|---|---|---|',
      `| Desktop (1440x900) | ![Orders, desktop, before](${url('1-before.png')}) | ![Orders, desktop, after](${url('1-after.png')}) |`,
      `| Phone (390x844) | ![Orders, phone, before](${url('2-before.png')}) | ![Orders, phone, after](${url('2-after.png')}) |`,
      END,
    ].join('\n');
    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(titles(), [REMOVE, ADD, 'Add order status']);
    assert.deepEqual(filesAt(sha), [`${FOLDER}/1-after.png`, `${FOLDER}/1-before.png`, `${FOLDER}/2-after.png`, `${FOLDER}/2-before.png`, 'README.md', 'status.txt']);
    assert.deepEqual(filesAt(BRANCH), ['README.md', 'status.txt']);
    assert.equal(bodies.orders, `What it does.\n\n${section}\n`);

    const sent: object[] = imagesSent().map(({ content, ...rest }) => ({ ...rest, bytes: Buffer.from(content.replace('data:image/png;base64,', ''), 'base64') }));
    const screen: string = 'Orders, one order';
    assert.deepEqual(sent, [
      { type: 'image', name: 'Screenshot before: Orders, one order (desktop)', image: { stage: 'before', screen, size: 'desktop' }, bytes: image('desktop-before.png') },
      { type: 'image', name: 'Screenshot after: Orders, one order (desktop)', image: { stage: 'after', screen, size: 'desktop' }, bytes: image('desktop-after.png') },
      { type: 'image', name: 'Screenshot before: Orders, one order (phone)', image: { stage: 'before', screen, size: 'mobile' }, bytes: image('mobile-before.png') },
      { type: 'image', name: 'Screenshot after: Orders, one order (phone)', image: { stage: 'after', screen, size: 'mobile' }, bytes: image('mobile-after.png') },
    ]);
    assert.deepEqual(summaryOf(ended), { taken: 4, saved: 4, reason: '' });
    assert.equal(resultOf(ended).artifacts.length, 4);
  });

  test('a hook of the repository that fails does not stop the commits', async () => {
    // NOTE: each lets the model's own commit and push through, and stops the ones the engine makes
    const hooks: Record<string, string> = {
      'pre-commit': '#!/bin/sh\n! git log -1 --format=%s | grep -q "Add order status"\n',
      'pre-push': '#!/bin/sh\n! git log -1 --format=%s | grep -q screenshots\n',
    };
    const folder: string = join(box.dir, 'hooks');
    mkdirSync(folder);
    for (const [name, script] of Object.entries(hooks)) writeFileSync(join(folder, name), script, { mode: 0o755 });
    const ended: Ended = await build(`${handOverShots(bothSizes())} && cp ${folder}/* orders/.git/hooks/`);

    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(titles(), [REMOVE, ADD, 'Add order status']);
  });

  test('a push that is refused leaves the clone as it was, forces nothing and is said in the pull request', async () => {
    const refuse: string = `printf '#!/bin/sh\\nread old new ref; git log -1 --format=%%s $new | grep -q screenshots && exit 1; exit 0\\n' > ${box.dir}/${REMOTE}/hooks/pre-receive && chmod +x ${box.dir}/${REMOTE}/hooks/pre-receive`;
    const ended: Ended = await build(`${handOverShots(bothSizes())} && ${refuse}`);

    const { taken, saved, reason }: Summary = summaryOf(ended);
    const status: string = Helpers.gitIn(box, 'workspace/orders', 'status', '--porcelain');
    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(titles(), ['Add order status']);
    assert.equal(Helpers.gitIn(box, 'workspace/orders', 'rev-parse', 'HEAD'), headOf('orders'));
    assert.equal(status, '');
    assert.equal(existsSync(join(box.dir, 'workspace', 'orders', '.forge-screenshots')), false);
    assert.deepEqual({ taken, saved }, { taken: 4, saved: 4 });
    assert.match(reason, /^the images could not be added to the branch of acme\/orders: git push failed/);
    assert.equal(bodies.orders, `What it does.\n\n${START}\n## Screenshots\n\nThe images could not be added to the branch, so they are not shown here. The run's report says why.\n${END}\n`);
  });

  test('a GitHub that shows the old head for a moment does not make the run incomplete', async () => {
    const stale: string = 'b'.repeat(40);
    const command: string = handOverShots(bothSizes());
    await prepare(box.settings());
    oldHeads = [stale, stale];
    const ended: Ended = await Helpers.runFake(box, { FAKE_OPENCODE_SCENARIO: 'code', FAKE_BRANCH: BRANCH, FAKE_COMMAND: command });

    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(resultOf(ended).unpublished, []);
  });

  test('two repositories each get only their own images', async () => {
    repositories = ['acme/orders', 'acme/types'];
    const push: string = `echo x > types/x.txt && git -C types add -A && git -C types commit -qm "feat: types" && git -C types push -q origin ${BRANCH}`;
    const shots: Entry[] = [entry('desktop'), entry('mobile', { repository: 'acme/types', screen: 'Types' })];
    const ended: Ended = await build(`${handOverShots(shots)} && ${push}`);

    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(filesAt(addCommit()), [`${FOLDER}/1-after.png`, `${FOLDER}/1-before.png`, 'README.md', 'status.txt']);
    assert.deepEqual(filesAt(addCommit('types'), 'types'), [`${FOLDER}/1-after.png`, `${FOLDER}/1-before.png`, 'README.md', 'x.txt']);
    assert.match(bodies.orders ?? '', /### Orders: one order\n/);
    assert.doesNotMatch(bodies.orders ?? '', /Types/);
    assert.match(bodies.types ?? '', /### Types: one order\n[^]*\| Phone/);
    assert.doesNotMatch(bodies.types ?? '', /Desktop/);
  });

  test('a repository without a pull request gets no commits, and its images are still saved', async () => {
    delete bodies.orders;
    const ended: Ended = await build(handOverShots([entry('desktop')]));

    assert.deepEqual(titles(), ['Add order status']);
    assert.deepEqual(summaryOf(ended), { taken: 2, saved: 2, reason: 'acme/orders has no open pull request to show the screenshots in' });
  });

  test('a fix round replaces the section, keeps the rest of the text and saves both images again', async () => {
    Helpers.pushCommits(box, 'orders', BRANCH, [{ title: 'feat: earlier run', file: 'earlier.txt' }]);
    ticketPulls = [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }];
    ticket.push({ id: 'before-1', type: 'image', name: 'Screenshot before: Orders, one order (desktop)', content: `data:image/png;base64,${image('desktop-before.png').toString('base64')}` });
    bodies.orders = `Top.\n\n${START}\nold $& pictures\n${END}\n\n## Related pull requests\nNone.`;
    const ended: Ended = await build(handOverShots([entry('desktop')]));

    assert.equal(ended.document.status, 'succeeded');
    assert.match(ended.prompt, /take all the screens the plan's "UI changes" section lists again/);
    assert.ok(bodies.orders?.startsWith(`Top.\n\n${START}\n## Screenshots\n`));
    assert.ok(bodies.orders?.endsWith(`${END}\n\n## Related pull requests\nNone.`));
    assert.ok(bodies.orders?.includes(`/raw/${addCommit()}/`));
    assert.ok(!bodies.orders?.includes('old $& pictures'));
    assert.deepEqual(imagesSent().map((sent) => sent.image.stage), ['before', 'after']);
  });

  test('a fix round without screenshots leaves the section alone, and the report says so', async () => {
    Helpers.pushCommits(box, 'orders', BRANCH, [{ title: 'feat: earlier run', file: 'earlier.txt' }]);
    ticketPulls = [{ repository: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' }];
    const ended: Ended = await build('true');

    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(summaryOf(ended), { taken: 0, saved: 0, reason: 'no new screenshots in this fix round' });
    assert.equal(patches().length, 0);
  });

  test('free text is escaped, so it cannot add a cell, HTML or a marker', async () => {
    const screen: string = `A | <b>x</b> ${END}`;
    await build(handOverShots([entry('desktop', { screen, state: '' })], {}, 'see [this](https://example.com)\n## Heading'));

    const escaped: string = 'A \\| \\<b\\>x\\</b\\> \\<\\!-- forge:screenshots:end --\\>';
    assert.ok(bodies.orders?.includes(`\n### ${escaped}\n`));
    assert.ok(bodies.orders?.includes(`![${escaped}, desktop, before](`));
    assert.ok(bodies.orders?.includes('\nNot taken: see \\[this\\](https://example.com) \\#\\# Heading\n'));
    assert.equal(bodies.orders?.split(END).length, 2);
  });

  test('a new screen has no before, and shows it as None', async () => {
    const ended: Ended = await build(handOverShots([entry('desktop', { before: null })]));

    assert.match(bodies.orders ?? '', /\| Desktop \(1440x900\) \| None \| !\[Orders, desktop, after\]/);
    assert.deepEqual(summaryOf(ended), { taken: 1, saved: 1, reason: '' });
  });

  test('a GitHub that fails once gets the section on the next try', async () => {
    patchAnswers = [{ status: 502 }];
    const ended: Ended = await build(handOverShots(bothSizes()));

    assert.equal(patches().length, 2);
    assert.match(bodies.orders ?? '', /## Screenshots/);
    assert.deepEqual(summaryOf(ended), { taken: 4, saved: 4, reason: '' });
  });

  for (const { name, answers, tries, why } of [
    { name: 'keeps failing', answers: [502, 502, 502], tries: 3, why: /could not be updated: PATCH \/repos\/acme\/orders\/pulls\/12 failed after 3 attempts: GitHub API error 502/ },
    { name: 'refuses the change', answers: [403], tries: 1, why: /could not be updated: GitHub API error 403/ },
  ]) {
    test(`a GitHub that ${name} is a warning and a reason, not a failed run`, async () => {
      patchAnswers = answers.map((status) => ({ status }));
      const ended: Ended = await build(handOverShots(bothSizes()));

      assert.equal(ended.document.status, 'succeeded');
      assert.equal(patches().length, tries);
      assert.match(summaryOf(ended).reason, why);
      assert.match(ended.log, /WARNING: screenshots: /);
    });
  }

  test('a publish that takes too long is given up, and the run succeeds', async () => {
    const command: string = handOverShots(bothSizes());
    box.env.SCREENSHOTS_TIMEOUT = '0.001';
    const ended: Ended = await build(command);

    assert.equal(ended.document.status, 'succeeded');
    assert.match(summaryOf(ended).reason, /the time for the screenshots \(SCREENSHOTS_TIMEOUT\) ran out/);
    assert.deepEqual(titles(), ['Add order status']);
  });

  for (const { name, content, files, why } of [
    { name: 'an empty list with a reason', content: { reason: 'the dev server did not start', screenshots: [] }, files: {}, why: 'the dev server did not start' },
    { name: 'invalid JSON', content: '{ "screenshots": [', files: {}, why: '_output/screenshots.json is not a JSON object with a list "screenshots"' },
    { name: 'a file that is missing', content: { screenshots: [entry('desktop', { before: null })] }, files: {}, why: 'Orders, one order (desktop), after: the file does not exist' },
    { name: 'a wrong width', content: { screenshots: [entry('desktop', { before: null })] }, files: { 'desktop-after.png': Helpers.testPng(2880, 'x') }, why: 'Orders, one order (desktop), after: the file is 2880 pixels wide, not 1440' },
    { name: 'a file that is no PNG', content: { screenshots: [entry('desktop', { before: null })] }, files: { 'desktop-after.png': Buffer.from('GIF89a, and enough bytes for a header') }, why: 'Orders, one order (desktop), after: the file is not a PNG' },
    { name: 'a file that is too large', content: { screenshots: [entry('desktop', { before: null })] }, files: { 'desktop-after.png': Helpers.testPng(1440, 'x', 786415) }, why: 'Orders, one order (desktop), after: the file has 786415 bytes, more than the 786414 forge can take' },
    { name: 'a file with a secret', content: { screenshots: [entry('desktop', { before: null })] }, files: { 'desktop-after.png': Helpers.testPng(1440, 'KEY=sk-virtual') }, why: 'Orders, one order (desktop), after: the file holds a secret of this run' },
    { name: 'a path out of the folder', content: { screenshots: [entry('desktop', { before: null, after: '../../secret.png' })] }, files: {}, why: 'Orders, one order (desktop), after: the file is not a plain file name' },
    { name: 'a repository the run does not change', content: { screenshots: [entry('desktop', { repository: 'acme/other' })] }, files: {}, why: 'Orders, one order: its repository is not one this run changes' },
    { name: 'a size it does not know', content: { screenshots: [entry('phone')] }, files: {}, why: 'entry 1 of _output/screenshots.json needs repository, screen, state, size (desktop or mobile), before and after' },
  ]) {
    test(`${name}: the run succeeds, and the report and the pull request say why`, async () => {
      const ended: Ended = await build(handOver(content, files));

      const shown: string = (bodies.orders ?? '').replaceAll('\\', '');
      assert.equal(ended.document.status, 'succeeded');
      assert.deepEqual(summaryOf(ended), { taken: 0, saved: 0, reason: why });
      assert.equal(shown, `What it does.\n\n${START}\n## Screenshots\n\nNone were taken: ${why}\n${END}\n`);
      assert.deepEqual(titles(), ['Add order status']);
      assert.deepEqual(imagesSent(), []);
    });
  }

  test('a link to another file is not followed', async () => {
    const command: string = handOver({ screenshots: [entry('desktop', { before: null })] });
    const target: string = join(box.dir, 'outside.png');
    writeFileSync(target, image('desktop-after.png'));
    symlinkSync(target, join(box.dir, 'handover', 'screenshots', 'desktop-after.png'));
    const ended: Ended = await build(command);

    assert.deepEqual(summaryOf(ended), { taken: 0, saved: 0, reason: 'Orders, one order (desktop), after: the file is not a regular file' });
  });

  test('an image of exactly the largest size is sent', async () => {
    const ended: Ended = await build(handOverShots([entry('desktop', { before: null })], { 'desktop-after.png': Helpers.testPng(1440, 'x', 786414) }));

    assert.deepEqual(imagesSent().map(({ content }) => content.length), [1048574]);
    assert.deepEqual(summaryOf(ended), { taken: 1, saved: 1, reason: '' });
  });

  test('a screen that is listed twice is used once', async () => {
    const ended: Ended = await build(handOverShots([entry('desktop'), entry('desktop')]));

    assert.deepEqual(summaryOf(ended), { taken: 2, saved: 2, reason: 'Orders, one order (desktop) is listed more than once' });
  });

  test('the text of a screen tells two states apart, keeps 100 characters and is the same for a pair', async () => {
    const exact: string = 'x'.repeat(100);
    const long: string = 'y'.repeat(100);
    const shots: Entry[] = [
      entry('desktop', { state: 'empty' }),
      entry('desktop', { state: 'full' }),
      entry('desktop', { screen: exact, state: '' }),
      entry('desktop', { screen: `${long}1`, state: '' }),
      entry('desktop', { screen: `${long}2`, state: '' }),
      entry('mobile', { screen: `${long}2`, state: '' }),
    ];
    await build(handOverShots(shots));

    const second: string = `${'y'.repeat(96)} (2)`;
    const screens: string[] = imagesSent().map((sent) => sent.image.screen);
    assert.deepEqual(screens, ['Orders, empty', 'Orders, full', exact, long, second, second].flatMap((text) => [text, text]));
  });

  for (const { held, saved, skipped } of [
    { held: 36, saved: 12, skipped: '' },
    { held: 37, saved: 10, skipped: 'S6, one order (desktop)' },
    { held: 47, saved: 0, skipped: 'S1, one order (desktop), S2, one order (desktop), S3, one order (desktop), S4, one order (desktop), S5, one order (desktop), S6, one order (desktop)' },
  ]) {
    test(`a ticket with ${held} artifacts gets ${saved} of 12 images, never half a pair`, async () => {
      ticket = Array.from({ length: held }, (_, i) => ({ id: `plan-${i}`, type: 'plan', name: 'Plan', content: UI_PLAN }));
      const shots: Entry[] = Array.from({ length: 6 }, (_, i) => entry('desktop', { screen: `S${i + 1}` }));
      const ended: Ended = await build(handOverShots(shots));

      const reason: string = skipped && `not saved in forge, as screenshots leave a ticket at most 48 artifacts: ${skipped}`;
      assert.equal(ended.document.status, 'succeeded');
      assert.deepEqual(summaryOf(ended), { taken: 12, saved, reason });
      assert.equal(imagesSent().length, saved);
    });
  }

  for (const { status, why } of [
    { status: 400, why: /^forge did not save the artifact "Screenshot after: Orders, one order \(desktop\)"/ },
    { status: 500, why: /^forge POST \/v1\/artifacts failed after 3 attempts: HTTP 500/ },
  ]) {
    test(`an image forge answers ${status} to is a reason, not a failed run, and the ones before it stay`, async () => {
      let count: number = 0;
      saveAnswer = ({ method }) => {
        if (method === 'POST') count += 1;
        const refused: Answer | undefined = count > 1 ? { status, body: { description: 'no' } } : undefined;

        return refused;
      };
      const ended: Ended = await build(handOverShots([entry('desktop')]));

      const { taken, saved, reason }: Summary = summaryOf(ended);
      assert.equal(ended.document.status, 'succeeded');
      assert.deepEqual({ taken, saved }, { taken: 2, saved: 1 });
      assert.match(reason, why);
      assert.equal(resultOf(ended).artifacts.length, 1);
    });
  }

  test('a ticket people filled meanwhile takes the report without the images, still as a success', async () => {
    reportAnswer = (request) => (request.body.result?.artifacts ? { status: 409, body: { description: 'full' } } : Helpers.forgeReportAnswer(request));
    await build(handOverShots([entry('desktop')]));

    const { status, result, error }: Record<string, any> = forge.requests.at(-1)?.body;
    assert.equal(status, 'succeeded');
    assert.equal(error, undefined);
    assert.equal(result.unsaved_artifacts.length, 2);
    assert.deepEqual(result.screenshots, { taken: 2, saved: 0, reason: 'forge did not attach the run\'s 2 artifact(s) to the ticket (409: {"description":"full"})' });
  });

  test('without forge the images are in the pull request and not in the output document', async () => {
    const command: string = handOverShots([entry('desktop')]);
    delete box.env.FORGE_API_URL;
    box.env.BRANCH = BRANCH;
    const input: object = { version: 1, run_id: 'plan-1', agent_type: 'plan', status: 'succeeded', task: 'Do it.', result: { repositories, artifacts: [{ type: 'plan', name: 'Plan', content: UI_PLAN }] } };
    writeFileSync(join(box.dir, 'input', 'input.json'), JSON.stringify(input));
    const ended: Ended = await build(command);

    assert.equal(ended.document.status, 'succeeded');
    assert.match(bodies.orders ?? '', /## Screenshots/);
    assert.deepEqual(summaryOf(ended), { taken: 2, saved: 0, reason: '' });
    assert.ok(!ended.log.includes('data:image/png'));
    assert.match(ended.log, /2 screenshot\(s\) are only in the pull request: there is no forge to save them in/);
  });

  test('a plan that lists screens and an agent that says nothing: the pull request says none were taken', async () => {
    const ended: Ended = await build('true');

    assert.equal(ended.document.status, 'succeeded');
    assert.equal(bodies.orders, `What it does.\n\n${START}\n## Screenshots\n\nNone were taken: the build agent gave no reason\n${END}\n`);
    assert.deepEqual(summaryOf(ended), { taken: 0, saved: 0, reason: 'the build agent gave no reason' });
  });

  for (const { name, plan } of [
    { name: 'a plan that says None', plan: PLAIN_PLAN },
    { name: 'a plan without the section', plan: '## Goal\nDo it.\n' },
    { name: 'a plan that only quotes the section', plan: '## Design\n```markdown\n## UI changes\n| a |\n```\n' },
    { name: 'a ticket without a plan', plan: '' },
  ]) {
    test(`${name}: no commits, no section and no word in the report`, async () => {
      ticket = plan ? [{ id: 'plan-1', type: 'plan', name: 'Plan', content: plan }] : [];
      const ended: Ended = await build('true');

      assert.equal(ended.document.status, 'succeeded');
      assert.equal('screenshots' in resultOf(ended), false);
      assertNothingPublished();
    });
  }

  test('the latest plan decides', async () => {
    ticket.push({ id: 'plan-2', type: 'plan', name: 'Plan 2', content: PLAIN_PLAN });
    const ended: Ended = await build('true');

    assert.equal('screenshots' in resultOf(ended), false);
  });

  for (const { name, where } of [
    { name: 'under .forge-screenshots', where: '.forge-screenshots/x/old.png' },
    { name: 'committed elsewhere', where: 'docs/picture.png' },
  ]) {
    test(`an image ${name} makes the run incomplete, and is named`, async () => {
      const commit: string = `mkdir -p $(dirname orders/${where}) && cp _output/screenshots/desktop-after.png orders/${where}`;
      const ended: Ended = await build(`${handOverShots([entry('desktop')])} && ${commit}`);

      const problem: string = `still has screenshot files in its branch: ${where}`;
      assert.equal(ended.document.status, 'incomplete');
      assert.deepEqual(resultOf(ended).unpublished, [{ repository: 'acme/orders', problem }]);
      assert.equal(resultOf(ended).pull_requests.length, 1);
    });
  }

  test('an image of an earlier run that was committed is found too', async () => {
    const earlier: Buffer = image('desktop-before.png');
    ticket.push({ id: 'image-1', type: 'image', name: 'Screenshot', content: `data:image/png;base64,${earlier.toString('base64')}` });
    const ended: Ended = await build('cp _input/artifacts/2-image.png orders/logo.png');

    assert.equal(ended.document.error, 'work left unpublished: acme/orders still has screenshot files in its branch: logo.png');
  });

  test('a PNG that belongs to the change passes', async () => {
    const logo: string = join(box.dir, 'logo.png');
    writeFileSync(logo, Helpers.testPng(64, 'logo'));
    const ended: Ended = await build(`${handOverShots([entry('desktop')])} && cp ${logo} orders/logo.png`);

    assert.equal(ended.document.status, 'succeeded');
    assert.deepEqual(filesAt(BRANCH), ['README.md', 'logo.png', 'status.txt']);
  });

  test('a run that failed publishes nothing', async () => {
    const command: string = `${handOverShots(bothSizes())} && echo x > orders/a.txt && git -C orders add -A && git -C orders commit -qm "Add order status" && git -C orders push -q origin ${BRANCH}`;
    const ended: Ended = await build(command, { FAKE_OPENCODE_SCENARIO: 'error' });

    assert.equal(ended.document.status, 'failed');
    assertNothingPublished();
  });
});

describe('the prompts of the image', () => {
  const root: string = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents');
  const readPrompt = (file: string): string => readFileSync(join(root, file), 'utf8').replace(/\s+/g, ' ');

  test('the plan agent names the screens, states and sizes, or None', () => {
    const prompt: string = readPrompt('plan/system-prompt.md');
    assert.match(prompt, /`## UI changes`: "None" when the work changes nothing people see/);
    assert.match(prompt, /columns Repository, Screen, State, How to reach it, Sizes/);
    assert.match(prompt, /desktop \(1440x900\) and phone \(390x844\)/);
  });

  test('the build agent gets the skill, the rule on data and what to do without a screenshot', () => {
    const prompt: string = readPrompt('code/system-prompt.md');
    assert.match(prompt, /Otherwise take none and do not write `_output\/screenshots\.json`/);
    assert.match(prompt, /Open the skill ui-screenshots and follow it/);
    assert.match(prompt, /Use made-up data only/);
    assert.match(prompt, /do not fail: put the reason in `_output\/screenshots\.json`/);
  });

  test('the skill the prompt names is there', () => {
    const skill: string = readPrompt('code/skills/ui-screenshots/SKILL.md');
    assert.match(skill, /^--- name: ui-screenshots description: /);
  });
});
