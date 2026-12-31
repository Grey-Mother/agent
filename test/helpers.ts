// Test helpers: a sandbox folder that stands in for the pod's volumes, and small HTTP servers
// that stand in for GitHub, the LLM gateway and forge.
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { ChildProcessByStdio } from 'child_process';
import { createServer } from 'node:http';
import type { Dirent } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { text } from 'stream/consumers';
import { run } from '../src/engine/run.ts';
import type { Readable } from 'stream';
import { loadSettings } from '../src/engine/settings.ts';
import type { Settings } from '../src/engine/settings.ts';
import type { OutputDocument, RunEvent, RunEventType } from '../src/engine/types.ts';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: any;
}

export interface MockServer {
  url: string;
  requests: Recorded[];
  // NOTE: the batches of events a run sent, apart from `requests`: when they come depends on time, and most tests compare the exact calls
  events: Recorded[];
  // NOTE: what the server answers to such a batch; NO_ANSWER leaves the request open
  eventsStatus: number;
  close(): Promise<void>;
}

export interface Answer {
  status?: number;
  body?: unknown;
  // NOTE: the answer is sent only once this is done
  after?: Promise<unknown>;
}

// NOTE: what a person sees of an event
export type Shown = [RunEventType, string];

export function shownIn(events: RunEvent[]): Shown[] {
  const shown: Shown[] = events.map(({ type, text }) => [type, text]);

  return shown;
}

// NOTE: as an answer's status: the request stays open
export const NO_ANSWER: number = 0;
// NOTE: as an answer's status: the connection is closed without one
export const DROPPED: number = -1;
// NOTE: how forge answers a batch it saved
const EVENTS_SAVED: number = 204;
const EVENTS_PATH: RegExp = /^\/v1\/tickets\/[^/]+\/runs\/[^/]+\/events$/;

export type Route = (request: Recorded) => Answer | undefined;

/** An HTTP server that records every request and answers with the first route that returns something. */
export async function mockServer(...routes: Route[]): Promise<MockServer> {
  const requests: Recorded[] = [];
  const events: Recorded[] = [];
  let isLeftOpen: boolean = false;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      const recorded: Recorded = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      if (recorded.method === 'POST' && EVENTS_PATH.test(recorded.path)) {
        events.push(recorded);
        if (mock.eventsStatus !== NO_ANSWER) res.writeHead(mock.eventsStatus).end();

        return;
      }
      requests.push(recorded);
      let answer: ReturnType<Route>;
      for (const route of routes) {
        answer = route(recorded);
        if (answer) break;
      }
      if (answer?.after) await answer.after;
      if (answer?.status === NO_ANSWER) {
        isLeftOpen = true;

        return;
      }

      if (answer?.status === DROPPED) {
        req.socket.destroy();

        return;
      }

      res.writeHead(answer?.status ?? (answer ? 200 : 404), { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer?.body ?? (answer ? {} : { message: 'Not Found' })));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const mock: MockServer = {
    url: `http://127.0.0.1:${port}`,
    requests,
    events,
    eventsStatus: EVENTS_SAVED,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        // NOTE: a request left open on purpose would keep the server, and the test, waiting
        if (isLeftOpen || mock.eventsStatus === NO_ANSWER) server.closeAllConnections();
      }),
  };

  return mock;
}

/** What a model answers in one step: text, or calls of a tool. */
export interface ModelAnswer {
  text?: string;
  calls?: { name: string; input: object }[];
}

type Chunk = Record<string, unknown>;

/** The gateway for the real OpenCode, which keeps the requests a model answered. */
export type StreamingGateway = Pick<MockServer, 'url' | 'requests' | 'close'>;

const MESSAGES_PATH: string = '/v1/messages';
const COMPLETIONS_PATH: string = '/v1/chat/completions';

export function isMessages({ path }: Recorded): boolean {
  const messages: boolean = path === MESSAGES_PATH;

  return messages;
}

function isCompletions({ path }: Recorded): boolean {
  const completions: boolean = path === COMPLETIONS_PATH;

  return completions;
}

function isModelList({ path }: Recorded): boolean {
  const list: boolean = path === '/v1/models';

  return list;
}

/** The report of a run's state to forge. */
export function isReport({ method }: Recorded): boolean {
  const report: boolean = method === 'PATCH';

  return report;
}

/** The gateway's list of the models it offers. */
export function offers(models: string[]): (request: Recorded) => Answer | undefined {
  const data: object[] = models.map((id) => ({ id }));
  const route = (request: Recorded): Answer | undefined => (isModelList(request) ? { body: { data } } : undefined);

  return route;
}

function isArtifacts({ path }: Recorded): boolean {
  const artifacts: boolean = path === '/v1/artifacts';

  return artifacts;
}

function isImageArtifact({ type }: Record<string, unknown>): boolean {
  const image: boolean = type === 'image';

  return image;
}

// NOTE: why forge answers 400 to an artifact, or '' when it takes it: an image says what it shows, and nothing else does
function artifactProblem(body: Record<string, unknown>): string {
  if (!isImageArtifact(body)) {
    const unexpected: string = body.image === undefined ? '' : 'image is only for an artifact of type image';

    return unexpected;
  }

  if (!closed(body.image, IMAGE)) return 'image is not in the shape forge checks';
  const problem: string = PNG_URL(body.content) ? '' : 'content is not a data URL of a PNG within the limit';

  return problem;
}

/** Forge's answer to a saved artifact. */
export function artifactRoutes(request: Recorded): Answer | undefined {
  if (!isArtifacts(request)) return undefined;
  const id: string = randomUUID();
  const problem: string = artifactProblem(request.body);
  const answer: Answer = problem ? { status: 400, body: { description: problem } } : { status: 201, body: { id } };

  return answer;
}

/** The start of a PNG of this width: all the engine reads of one. `text` makes its bytes differ from another's. */
export function testPng(width: number, text: string, size: number = 0): Buffer {
  const header: Buffer = Buffer.alloc(24);
  header.write('89504e470d0a1a0a0000000d49484452', 'hex');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(900, 20);
  const start: Buffer = Buffer.concat([header, Buffer.from(text)]);
  const rest: Buffer = Buffer.alloc(Math.max(0, size - start.length));
  const png: Buffer = Buffer.concat([start, rest]);

  return png;
}

// NOTE: the events of the Anthropic Messages API, one content block for the text or for each call
function messagesEvents(model: string, { text: said = '', calls = [] }: ModelAnswer): Chunk[] {
  const texts: Chunk[][] = said ? [[{ content_block: { type: 'text', text: '' } }, { delta: { type: 'text_delta', text: said } }]] : [];
  const tools: Chunk[][] = calls.map(({ name, input }) => [{ content_block: { type: 'tool_use', id: `toolu_${randomUUID()}`, name, input: {} } }, { delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }]);
  const blocks: Chunk[] = [...texts, ...tools].flatMap(([start, delta], index) => [{ type: 'content_block_start', index, ...start }, { type: 'content_block_delta', index, ...delta }, { type: 'content_block_stop', index }]);
  const message: Chunk = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
  const events: Chunk[] = [{ type: 'message_start', message }, ...blocks, { type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' }];

  return events;
}

// NOTE: the chunks of the OpenAI-compatible API, the last one with the usage
function completionChunks(model: string, { text: said = '', calls = [] }: ModelAnswer): Chunk[] {
  const base: Chunk = { id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', created: 1, model };
  const tools: Chunk[] = calls.map(({ name, input }, index) => ({ index, id: `call_${randomUUID()}`, type: 'function', function: { name, arguments: JSON.stringify(input) } }));
  const delta: Chunk = { role: 'assistant', ...(said && { content: said }), ...(tools.length && { tool_calls: tools }) };
  const chunks: Chunk[] = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: tools.length ? 'tool_calls' : 'stop' }] },
    { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ];

  return chunks;
}

function sendStream(res: ServerResponse, lines: string[]): void {
  const stream: string = lines.map((line) => `${line}\n\n`).join('');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(stream);
}

function sendAnswer(res: ServerResponse, request: Recorded, answer: ModelAnswer): void {
  const { body }: Recorded = request;
  if (isMessages(request)) {
    const lines: string[] = messagesEvents(body.model, answer).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}`);
    sendStream(res, lines);

    return;
  }

  const chunks: string[] = completionChunks(body.model, answer).map((chunk) => `data: ${JSON.stringify(chunk)}`);
  const lines: string[] = [...chunks, 'data: [DONE]'];
  sendStream(res, lines);
}

async function readRequest(req: IncomingMessage): Promise<Recorded> {
  const { method = '', url: path = '', headers }: IncomingMessage = req;
  const raw: string = await text(req);
  const body: Recorded['body'] = raw ? JSON.parse(raw) : undefined;
  const request: Recorded = { method, path, headers, body };

  return request;
}

// NOTE: only a request without a model is the engine's check of the route
function isForModel(request: Recorded): boolean {
  const known: boolean = isMessages(request) || isCompletions(request);
  const asks: boolean = known && Boolean(request.body?.model);

  return asks;
}

function sendPlain(res: ServerResponse, { status = 200, body = {} }: Answer): void {
  const sent: string = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(sent);
}

/** The LLM gateway for the real OpenCode: offers `models`, serves both APIs as streams, and records what a model was asked. */
export async function streamingGateway(models: string[], answerOf: (request: Recorded) => ModelAnswer): Promise<StreamingGateway> {
  const requests: Recorded[] = [];
  const list: (request: Recorded) => Answer | undefined = offers(models);
  const server: Server = createServer(async (req, res) => {
    const request: Recorded = await readRequest(req);
    if (!isForModel(request)) {
      const plain: Answer = list(request) ?? messagesRoutes(request) ?? { status: 404 };
      sendPlain(res, plain);

      return;
    }

    requests.push(request);
    const answer: ModelAnswer = answerOf(request);
    sendAnswer(res, request, answer);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });

  return { url: `http://127.0.0.1:${port}`, requests, close };
}

/** The login GitHub shows for what the test App posts. */
export const APP_LOGIN = 'acme-agents[bot]';

/** GitHub App endpoints: the App "acme-agents" is installed on the organization "acme". Every minted token is recorded. */
export const githubAppRoutes: Route = (request) => {
  if (request.method === 'GET' && request.path === '/app') return { body: { slug: 'acme-agents', owner: { login: 'acme' } } };
  if (request.method === 'GET' && request.path === '/orgs/acme/installation') return { body: { id: 7 } };
  // NOTE: a token that was used and removed is revoked
  if (request.method === 'DELETE' && request.path === '/installation/token') return { status: 204 };
  if (request.method === 'POST' && request.path === '/app/installations/7/access_tokens') {
    return {
      status: 201,
      body: {
        token: `ghs_test_${JSON.stringify(request.body.permissions).length}_${(request.body.repositories ?? ['all']).join('_')}`,
        expires_at: '2030-01-01T00:00:00Z',
        permissions: request.body.permissions,
        repositories: (request.body.repositories ?? []).map((name: string) => ({ full_name: `acme/${name}` })),
      },
    };
  }
  return undefined;
};

// NOTE: claude-forge-model is the one forge's instructions name in the tests; test-model is the deployment's
export const llmRoutes: Route = (request) =>
  request.method === 'GET' && request.path === '/v1/models' ? { body: { data: [{ id: 'test-model' }, { id: 'claude-forge-model' }] } } : undefined;

// NOTE: forge's ids are UUIDs: the ticket of every test, and the run of each built-in agent type
// NOTE: how a gateway that serves the Anthropic Messages API answers the engine's check of the route, a request without a body (LiteLLM's answer)
export const messagesRoutes: Route = (request) =>
  request.method === 'POST' && request.path === '/v1/messages'
    ? { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: "anthropic_messages: Missing required parameter: 'messages'." } } }
    : undefined;

export const TICKET_ID: string = '35c396a1-bff2-46c2-9354-3b5216996597';
export const RUN_IDS: Record<string, string> = {
  plan: '5d0f7a3c-91b2-4e6a-b8c4-2f1e9a7d6c30',
  code: '7b1e2c4d-3a5f-4b6c-8d7e-9f0a1b2c3d4e',
  review: '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d',
};

export interface Sandbox {
  dir: string;
  env: Record<string, string>;
  settings(): Settings;
}

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/** The folders of one run, in a temp folder. `extra` adds or overrides environment variables. */
export function sandbox(agentType: string, extra: Record<string, string> = {}): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'agent-test-'));
  for (const sub of ['workspace', 'meta', 'out', 'config', 'context', 'input', 'github-app', 'token', 'home', 'etc-opencode', 'remotes']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  writeFileSync(join(dir, 'github-app', 'app-id'), '12345\n');
  writeFileSync(join(dir, 'github-app', 'org'), 'acme\n');
  writeFileSync(join(dir, 'github-app', 'private-key.pem'), APP_PRIVATE_KEY);
  const env: Record<string, string> = {
    AGENT_TYPE: agentType,
    RUN_ID: RUN_IDS[agentType] ?? `${agentType}-20261208-101500-a3f2`,
    WORKSPACE: join(dir, 'workspace'),
    META_DIR: join(dir, 'meta'),
    OUT_DIR: join(dir, 'out'),
    CONFIG_DIR: join(dir, 'config'),
    CONTEXT_SRC_DIR: join(dir, 'context'),
    INPUT_DIR: join(dir, 'input'),
    GITHUB_APP_DIR: join(dir, 'github-app'),
    GITHUB_TOKEN_FILE: join(dir, 'token', 'token'),
    GIT_BASE_URL: `file://${join(dir, 'remotes')}`,
    TERMINATION_LOG: join(dir, 'termination-log'),
    HOME: join(dir, 'home'),
    OC_SYSTEM_DIR: join(dir, 'etc-opencode'),
    OPENCODE_BIN: join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-opencode.mjs'),
    LLM_API_KEY: 'sk-virtual',
    LLM_MODEL: 'test-model',
    ...extra,
  };
  return { dir, env, settings: () => loadSettings(env) };
}

/**
 * A bare repository at <sandbox>/remotes/acme/<name>.git with one commit on main.
 * Returns the commit's sha.
 */
export function createRemote(box: Sandbox, name: string): string {
  const seed = join(box.dir, `seed-${name}`);
  const env = { ...process.env, HOME: join(box.dir, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  mkdirSync(seed, { recursive: true });
  git(seed, 'init', '--quiet', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), `# ${name}\n`);
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'Initial commit');
  mkdirSync(join(box.dir, 'remotes', 'acme'), { recursive: true });
  git(box.dir, 'clone', '--quiet', '--bare', seed, join(box.dir, 'remotes', 'acme', `${name}.git`));
  return git(seed, 'rev-parse', 'HEAD');
}

/** Runs git in a folder of the sandbox and returns its trimmed output. */
export function gitIn(box: Sandbox, folder: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(box.dir, 'home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };

  const cwd: string = join(box.dir, folder);
  const output: string = execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

  return output;
}

// NOTE: what the tests' GitHub knows of a pull request
export interface PullRequestOnGitHub {
  number: number;
  html_url: string;
  state: string;
  draft: boolean;
  merged_at: string | null;
  head: { ref: string; sha: string };
}

// NOTE: a commit of an earlier build: one without a file is empty, as the one that saves check results
export interface EarlierCommit {
  title: string;
  body?: string;
  file?: string;
}

/** Commits on top of what seed-<name> has checked out, and pushes that to a branch of the bare repository. Returns the last commit's sha. */
export function pushCommits(box: Sandbox, name: string, branch: string, commits: EarlierCommit[]): string {
  const seed: string = `seed-${name}`;
  const remote: string = join(box.dir, 'remotes', 'acme', `${name}.git`);
  for (const { title, body = '', file } of commits) {
    if (file) writeFileSync(join(box.dir, seed, file), `${title}\n`);
    gitIn(box, seed, 'add', '-A');
    gitIn(box, seed, 'commit', '--quiet', '--allow-empty', '-m', title, '-m', body);
  }

  gitIn(box, seed, 'push', '--quiet', remote, `HEAD:refs/heads/${branch}`);
  const sha: string = gitIn(box, seed, 'rev-parse', 'HEAD');

  return sha;
}

/** What a run ended with: its output document, its log, and the prompt the model got. */
export interface Ended {
  document: OutputDocument;
  log: string;
  prompt: string;
}

/** Runs the agent container on the fake OpenCode, with `fake` as its FAKE_ variables, which are gone afterwards. */
export async function runFake(box: Sandbox, fake: Record<string, string>): Promise<Ended> {
  const record: string = join(box.dir, 'opencode-call.json');
  const before: NodeJS.ProcessEnv = { ...process.env };
  const variables: Record<string, string> = { OPENCODE_CONFIG: join(box.dir, 'etc-opencode', 'opencode.json'), FAKE_OPENCODE_RECORD: record, ...fake };
  Object.assign(process.env, variables);

  const log: string = await captureLog(async () => {
    try {
      const settings: Settings = box.settings();
      await run(settings);
    } catch {
      // NOTE: a run that did not succeed is rejected; its document says why
    }
  });

  for (const name of Object.keys(variables)) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }

  const document: OutputDocument = JSON.parse(readFileSync(join(box.dir, 'out', 'output.json'), 'utf8'));
  const { prompt }: { prompt: string } = JSON.parse(readFileSync(record, 'utf8'));
  const ended: Ended = { document, log, prompt };

  return ended;
}

// NOTE: the agent container as a process of its own, as only that can get a real SIGTERM
export interface StartedRun {
  log(): string;
  stop(): void;
  // NOTE: the exit code, or null when a signal ended the process
  ended: Promise<number | null>;
}

const HERE: string = fileURLToPath(import.meta.url);
const TEST_DIR: string = dirname(HERE);
const RUN_FILE: string = join(TEST_DIR, '..', 'src', 'run.ts');
const WAIT_EVERY_MS: number = 20;
const WAIT_MS: number = 20_000;

// NOTE: `fake` holds the FAKE_ variables, which tell the fake OpenCode what to do
export function startRun(box: Sandbox, fake: Record<string, string>): StartedRun {
  const env: NodeJS.ProcessEnv = { ...process.env, ...box.env, OPENCODE_CONFIG: join(box.dir, 'etc-opencode', 'opencode.json'), ...fake };
  const child: ChildProcessByStdio<null, Readable, null> = spawn(process.execPath, [RUN_FILE], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let logged: string = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (logged += chunk));
  const ended: Promise<number | null> = new Promise((resolve) => child.on('close', resolve));
  const started: StartedRun = { log: () => logged, stop: () => child.kill('SIGTERM'), ended };

  return started;
}

// NOTE: with setInterval, so it also works in a test that mocks setTimeout
export async function waitFor(what: string, isDone: () => boolean): Promise<void> {
  const until: number = performance.now() + WAIT_MS;
  const tooLate: Error = new Error(`waited ${WAIT_MS} ms for ${what}`);
  await new Promise<void>((resolve, reject) => {
    const timer: NodeJS.Timeout = setInterval(() => {
      const done: boolean = isDone();
      const late: boolean = performance.now() > until;
      if (!done && !late) return;

      clearInterval(timer);
      if (done) resolve();
      else reject(tooLate);
    }, WAIT_EVERY_MS);
  });
}

export async function waitForFile(file: string): Promise<void> {
  await waitFor(file, () => existsSync(file));
}

/** Adds a commit to the bare repository as refs/pull/<number>/head, the way GitHub exposes a pull request. */
export function createPullRequestRef(box: Sandbox, name: string, number: number): string {
  const seed = join(box.dir, `seed-${name}`);
  const env = { ...process.env, HOME: join(box.dir, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: seed, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('checkout', '--quiet', '-b', `change-${number}`);
  writeFileSync(join(seed, 'feature.txt'), 'proposed change\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'Proposed change');
  git('push', '--quiet', join(box.dir, 'remotes', 'acme', `${name}.git`), `HEAD:refs/pull/${number}/head`);
  const sha = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', 'main');
  return sha;
}

/** Runs `work` and returns the text written to stdout meanwhile, which is where the engine logs. */
export async function captureLog(work: () => Promise<unknown>): Promise<string> {
  const write: typeof process.stdout.write = process.stdout.write;
  let logged: string = '';
  // NOTE: everything still goes to stdout. The test runner reports there too, in binary chunks, which are not text of the engine
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]): boolean => {
    if (typeof chunk === 'string') logged += chunk;

    return write.call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;

  try {
    await work();
  } finally {
    process.stdout.write = write;
  }

  return logged;
}

// NOTE: the files in or below `folder` that hold `text`, so a test can say a secret is in none of them
export function filesWith(folder: string, text: string): string[] {
  const entries: Dirent[] = readdirSync(folder, { recursive: true, withFileTypes: true });
  const files: string[] = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const found: string[] = files.filter((file) => readFileSync(file, 'utf8').includes(text));

  return found;
}

type Check = (value: unknown) => boolean;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText: Check = (value) => typeof value === 'string';
const isId: Check = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1;
const oneOf = (...values: string[]): Check => (value) => typeof value === 'string' && values.includes(value);
const matches = (pattern: RegExp, max: number): Check => (value) => typeof value === 'string' && value.length <= max && pattern.test(value);
// NOTE: a closed object: every field passes its check, and there is no other field
function closed(item: unknown, fields: Record<string, Check>): boolean {
  return isObject(item) && Object.keys(item).every((key) => key in fields) && Object.entries(fields).every(([key, check]) => check(item[key]));
}
// NOTE: a report names an artifact by its id alone: the agent created it first with POST /v1/artifacts
const ARTIFACT: Record<string, Check> = { id: isText };
const REVIEW: Record<string, Check> = { repository: isText, number: isId, verdict: oneOf('approve', 'request_changes', 'comment') };
const PULL_REQUEST: Record<string, Check> = { repository: isText, number: isId, url: matches(/^https:\/\//, Infinity) };
// NOTE: what forge takes for an image: the shape of its `image` field and its content
const IMAGE: Record<string, Check> = { stage: oneOf('before', 'after'), screen: matches(/\S/, 100), size: oneOf('desktop', 'tablet', 'mobile') };
const PNG_URL: Check = matches(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/, 1048576);
const REPOSITORY: Check = matches(/^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/, Infinity);
const RISK: Record<string, Check> = { level: oneOf('R0', 'R1', 'R2', 'R3'), reason: isText };
const STATUS: Check = oneOf('running', 'succeeded', 'incomplete', 'failed');

// NOTE: forge refuses an error that is null or empty; a report without one leaves it out
function errorProblem(error: unknown): string {
  const problem: string = error === undefined || (isText(error) && error) ? '' : 'error is not a string of at least 1 character';

  return problem;
}

function isSucceeded(body: Record<string, unknown>): boolean {
  const succeeded: boolean = body.status === 'succeeded';

  return succeeded;
}

// NOTE: why forge answers 400 to a run report, or '' when it takes it: five fields of result are checked, nothing else is
export function forgeReportProblem(body: unknown): string {
  if (!isObject(body) || !STATUS(body.status)) return 'status is not one of running, succeeded, incomplete, failed';
  const error: string = errorProblem(body.error);
  if (error) return error;
  return resultProblem(body.status, body.result);
}

// NOTE: one or more owner/name, none twice
function repositoriesProblem(value: unknown): string {
  if (value === undefined) return '';
  const fits: boolean = Array.isArray(value) && value.length >= 1 && value.every(REPOSITORY) && new Set(value).size === value.length;
  return fits ? '' : 'result.repositories is not in the shape forge checks';
}

// NOTE: the five fields of a report's result whose shape forge checks
function resultProblem(status: unknown, result: unknown): string {
  if (!isObject(result)) return '';
  const list = (name: string, fields: Record<string, Check>, max = Infinity): string => {
    const value: unknown = result[name];
    if (value === undefined) return '';
    return Array.isArray(value) && value.length <= max && value.every((item) => closed(item, fields)) ? '' : `result.${name} is not in the shape forge checks`;
  };
  if (status === 'running' && result.artifacts !== undefined) return 'A running report cannot have result.artifacts';
  if (result.risk !== undefined && !closed(result.risk, RISK)) return 'result.risk is not in the shape forge checks';
  return list('artifacts', ARTIFACT, 50) || list('reviews', REVIEW) || list('pull_requests', PULL_REQUEST) || repositoriesProblem(result.repositories);
}

// NOTE: forge's answer to a run report: 400 for one it refuses, else the run; `stored` is what forge records in place of the report's status
export function forgeReportAnswer(request: Recorded, stored: { status?: string; error?: string } = {}): { status?: number; body: unknown } {
  const problem: string = forgeReportProblem(request.body);
  if (problem) return { status: 400, body: { description: problem } };
  const result: unknown = request.body.result;
  const error: string | undefined = stored.error ?? (isSucceeded(request.body) ? undefined : request.body.error);
  // NOTE: forge answers each artifact as attached: its id, type and name, never its content
  const saved: unknown = isObject(result) && Array.isArray(result.artifacts) ? { ...result, artifacts: result.artifacts.map((a: object) => ({ ...a, type: 'plan', name: 'Saved by the run' })) } : result;
  return {
    body: {
      id: request.path.split('/').at(-1),
      ticket_id: request.path.split('/')[3],
      name: 'plan',
      attempt: 1,
      status: stored.status ?? request.body.status,
      ...(error && { error }),
      ...(isObject(saved) && { result: saved }),
      created: '2026-12-08T10:15:00.000Z',
      modified: '2026-12-08T10:25:00.000Z',
    },
  };
}

// NOTE: the ticket in the context of a run's instructions, as forge cuts it down
export interface InstructionsTicket {
  organization?: string;
  repositories?: string[];
  pull_requests?: unknown[];
  artifacts?: unknown[];
}

// NOTE: forge's answer to GET .../instructions; `extra` adds or overrides its top-level fields
export function forgeInstructions(task: string, ticket: InstructionsTicket = {}, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    context: { ticket: { id: '35c396a1-bff2-46c2-9354-3b5216996597', key: 'GM-12', type: 'feature', tags: [], repositories: [], ...ticket } },
    task,
    system_prompt: '# The station\n\n<worker>\nForge says who you are.\n</worker>',
    ...extra,
  };
}
