// Client of forge: the service a run gets its instructions from and reports to.
// The contract is api/forge-api.openapi.yaml. A run is a resource of its ticket there:
//   GET   /v1/tickets/{ticketId}/runs/{runId}/instructions  who the agent is and what to do in this run
//   GET   /v1/artifacts/{artifactId}                        the content of an artifact of the ticket
//   POST  /v1/artifacts                                     save something the run made, with its content
//   GET   /v1/tickets/{ticketId}/runs/{runId}/ai-credentials/claude  the token of the AI plan, for a run with a run code
//   GET   /v1/tickets/{ticketId}/runs/{runId}/mcp-servers            the run's MCP servers and tokens, for a run with an MCP code
//   POST  /v1/tickets/{ticketId}/runs/{runId}/events        what the agent did, every few seconds while it works
//   PATCH /v1/tickets/{ticketId}/runs/{runId}               {"status": "running"}, then the output document,
//                                                           whose result.artifacts forge attaches to the ticket
// All calls are made by the engine, outside OpenCode, so they never depend on the model
// remembering to make them.
import type { Effort, ForgeMcp, ForgeMcpServer, OutputDocument, RunArtifact, RunEvent, RunStatus, SubagentSetting, TicketPullRequest } from './types.ts';
import { checkSubagentNames, isOptionalEffort, isOptionalModel, isSubagentSetting } from './run-models.ts';
import { isListOf, isRecord, isSucceeded, isText, joinReasons, parseJson } from './output.ts';
import type { Settings } from './settings.ts';
import { Fatal, fail, log } from './log.ts';
import { formsOf, hideSecrets } from './ai-plan.ts';

// NOTE: forge's answer with a run's MCP servers, before its entries are checked
interface McpAnswer {
  servers: unknown[];
  unavailable: unknown[];
}

// NOTE: an artifact of the ticket as the instructions list it, without its content
export interface ArtifactReference {
  id: string;
  type: string;
  name: string;
}

// NOTE: the ticket in the instructions' context, with the fields the engine reads
export interface InstructionsTicket {
  // NOTE: the GitHub organization the ticket belongs to; a forge that works with one organization may send none, and a run of a chart with several then stops
  organization?: string;
  repositories: string[];
  pull_requests?: TicketPullRequest[];
  artifacts?: ArtifactReference[];
}

/** Forge's answer for a run: who the agent is, what to do, and the ticket it is done for. */
export interface RunInstructions {
  // NOTE: left out when the ticket's pipeline sets none: the run keeps the model of its deployment
  model?: string;
  // NOTE: left out when the pipeline sets none, or when the model does not support the one it sets
  effort?: Effort;
  // NOTE: the station's checks and advisors; an older forge sends no list
  subagents?: SubagentSetting[];
  context: { ticket: InstructionsTicket };
  task: string;
  // NOTE: forge always sends it; without one the run keeps the agent type's own system prompt
  system_prompt?: string;
}

// NOTE: an artifact a report names: forge attaches it to the ticket by its id
export interface SavedArtifact {
  id: string;
}

// NOTE: what a run's artifacts became in forge: the ones it saved, and why it stopped when one was not
export interface SavedArtifacts {
  saved: SavedArtifact[];
  error: string;
}

// NOTE: the run as forge has it after a report
export interface ForgeRun {
  status: string;
  error?: string;
}

const ATTEMPTS = 3;
// NOTE: the report that ends a run carries an hour of work, so it is tried for about half a minute before the run gives up
const REPORT_ATTEMPTS: number = 8;
// NOTE: short, as the end of a run may wait for the last two of these
const EVENTS_TIMEOUT_MS: number = 5_000;
const REQUEST_TIMEOUT_MS: number = 30_000;
// NOTE: part of the time a stopped run has until its forced exit (shutdown.ts)
const TERMINATED_TIMEOUT_MS: number = 5_000;
const ARTIFACTS_PATH: string = '/v1/artifacts';
// NOTE: forge's limits: a ticket holds 50 artifacts, and an artifact's content is at most 1 MB
const MAX_TICKET_ARTIFACTS: number = 50;
const MAX_ARTIFACT_CONTENT: number = 1048576;
// NOTE: an id becomes part of a path, so it is one plain word; forge's ids are UUIDs
const ARTIFACT_ID: RegExp = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// NOTE: what forge asks an agent to send as the user who makes a request; the run routes take no user
const AGENT_USER: Record<string, string> = { 'X-User-Id': '*' };
const RUN_CODE_HEADER: string = 'X-Run-Code';
const MCP_CODE_HEADER: string = 'X-Mcp-Code';
const CODE_HEADERS: readonly string[] = [RUN_CODE_HEADER, MCP_CODE_HEADER];
const MCP_NAME: RegExp = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// NOTE: OpenCode reads {env:NAME} and {file:path} anywhere in its config, so a URL or a prefix takes no brace
const MCP_URL: RegExp = /^https:\/\/[^\s\x00-\x1F\x7F#\\{}]+$/i;
const MCP_URL_MAX: number = 2048;
const MCP_HEADER: RegExp = /^[A-Za-z0-9_-]{1,100}$/;
const MCP_PREFIX: RegExp = /^[A-Za-z0-9 _-]{0,32}$/;
// NOTE: forge's rule; a shorter token could not be hidden
const MCP_TOKEN: RegExp = /^[\x21-\x7E]{8,4096}$/;
const MCP_REASON_MAX: number = 300;
// NOTE: the answers of a run report that are followed by one more report
const BAD_REQUEST: number = 400;
const NOT_FOUND: number = 404;
const CONFLICT: number = 409;
const TOO_LARGE: number = 413;

export function forgeEnabled(settings: Settings): boolean {
  return settings.forgeApiUrl !== '';
}

/** Fails early when forge is configured but the run has no ticket to report on. */
export function checkForge(settings: Settings): void {
  if (forgeEnabled(settings) && !settings.ticketId) fail('FORGE_API_URL is set but TICKET_ID is empty: a run needs a ticket to report on');
}

// NOTE: every call carries the run's ID as X-Request-Id: forge requires it, and its logs follow a run by it
// NOTE: an answer to a code of the run can hold tokens, so only its status is told
async function describeFailure(res: Response, headers: Record<string, string>): Promise<string> {
  const status: string = `HTTP ${res.status}`;
  if (CODE_HEADERS.some((name) => name in headers)) return status;

  const text: string = await res.text();
  const failure: string = `${status}: ${text.slice(0, 300)}`;

  return failure;
}

async function request(settings: Settings, method: 'GET' | 'PATCH' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}, attempts: number = ATTEMPTS, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  const url = `${settings.forgeApiUrl}${path}`;
  let lastError = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          'X-Request-Id': settings.runId,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // A 4xx will not get better by trying again.
      if (res.status < 500) return res;
      lastError = await describeFailure(res, headers);
    } catch (err) {
      lastError = (err as Error).message;
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
  return fail(`forge ${method} ${path} failed after ${attempts} attempts: ${lastError}`);
}

function runPath(settings: Settings): string {
  return `/v1/tickets/${encodeURIComponent(settings.ticketId)}/runs/${encodeURIComponent(settings.runId)}`;
}

function artifactPath(id: string): string {
  const path: string = `${ARTIFACTS_PATH}/${encodeURIComponent(id)}`;

  return path;
}

// NOTE: forge's answer cut short, for a log line or an error
function shortAnswer(res: Response, text: string): string {
  const answer: string = `${res.status}: ${text.slice(0, 300)}`;

  return answer;
}

async function refusal(res: Response): Promise<string> {
  const text: string = await res.text();
  const why: string = shortAnswer(res, text);

  return why;
}

function isOptionalText(value: unknown): value is string | undefined {
  const optional: boolean = value === undefined || isText(value);

  return optional;
}

function isOptionalListOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] | undefined {
  const optional: boolean = value === undefined || isListOf(value, isItem);

  return optional;
}

export function isTicketPullRequest(value: unknown): value is TicketPullRequest {
  const pullRequest: boolean = isRecord(value) && isText(value.repository) && Number.isInteger(value.number) && isText(value.url) && isOptionalText(value.merged);

  return pullRequest;
}

function isArtifactReference(value: unknown): value is ArtifactReference {
  const reference: boolean = isRecord(value) && isText(value.id) && ARTIFACT_ID.test(value.id) && isText(value.type) && isText(value.name);

  return reference;
}

// NOTE: the shape only; which repositories get a token is each agent type's check
function isInstructionsTicket(value: unknown): value is InstructionsTicket {
  const ticket: boolean =
    isRecord(value) &&
    isOptionalText(value.organization) &&
    isListOf(value.repositories, isText) &&
    isOptionalListOf(value.pull_requests, isTicketPullRequest) &&
    isOptionalListOf(value.artifacts, isArtifactReference);

  return ticket;
}

function isRunInstructions(value: unknown): value is RunInstructions {
  const instructions: boolean =
    isRecord(value) &&
    isText(value.task) &&
    isOptionalModel(value.model) &&
    isOptionalEffort(value.effort) &&
    isOptionalListOf(value.subagents, isSubagentSetting) &&
    isOptionalText(value.system_prompt) &&
    isRecord(value.context) &&
    isInstructionsTicket(value.context.ticket);

  return instructions;
}

function isNotFound(res: Response): boolean {
  const notFound: boolean = res.status === NOT_FOUND;

  return notFound;
}

/**
 * Who the agent is and what to do in this run. Forge has none (404) for a run it does not
 * know, a run that has ended and a run of a done or cancelled ticket: the run then stops here.
 */
export async function fetchInstructions(settings: Settings): Promise<RunInstructions> {
  const path: string = `${runPath(settings)}/instructions`;

  log(`forge: GET ${path}`);

  const res: Response = await request(settings, 'GET', path);
  const text: string = await res.text();
  const why: string = shortAnswer(res, text);
  const body: unknown = parseJson(text);

  // NOTE: also what stops a pod that starts late, before any token is minted
  if (isNotFound(res)) fail(`forge has no instructions for run ${settings.runId} of ticket ${settings.ticketId} (${why}): it does not know the run, the run has ended, or its ticket is done or cancelled`);
  if (!res.ok) fail(`forge GET ${path} returned ${why}`);
  if (!isRunInstructions(body)) fail(`forge GET ${path} did not return instructions the engine can read: it needs a task and a context with the ticket's repositories`);

  const instructions: RunInstructions = body;
  const { subagents = [] }: RunInstructions = instructions;
  const listed: number = instructions.context.ticket.artifacts?.length ?? 0;

  if (listed > MAX_TICKET_ARTIFACTS) fail(`forge GET ${path} lists ${listed} artifacts for the ticket; a ticket holds at most ${MAX_TICKET_ARTIFACTS}`);
  checkSubagentNames(subagents);

  return instructions;
}

// NOTE: forge has no token to give, so the plan cannot pay for this run
export class NoPlanToken extends Fatal {}

export async function fetchPlanToken(settings: Settings): Promise<string> {
  const path: string = `${runPath(settings)}/ai-credentials/claude`;

  log(`forge: GET ${path}`);

  const res: Response = await request(settings, 'GET', path, undefined, { [RUN_CODE_HEADER]: settings.runCode });
  const text: string = await res.text();
  const body: unknown = parseJson(text);
  const token: unknown = isRecord(body) ? body.token : undefined;
  const refusal: string = `forge gave no token of the AI plan (HTTP ${res.status})`;

  if (res.status === NOT_FOUND) throw new NoPlanToken(refusal);
  if (!res.ok || !isText(token)) return fail(refusal);

  return token;
}

function isMatch(value: unknown, pattern: RegExp): value is string {
  const match: boolean = isText(value) && pattern.test(value);

  return match;
}

function isShortUrl(url: string): boolean {
  const short: boolean = url.length <= MCP_URL_MAX;

  return short;
}

// NOTE: OpenCode could read the file a {file:path} in the pasted token names
function isPlainText(token: string): boolean {
  const plain: boolean = !token.includes('{file:');

  return plain;
}

function isMcpServer(value: unknown): value is ForgeMcpServer {
  if (!isRecord(value)) return false;
  const { name, url, header, prefix, token }: Record<string, unknown> = value;
  const named: boolean = isMatch(name, MCP_NAME) && isMatch(header, MCP_HEADER) && isMatch(prefix, MCP_PREFIX);
  const usable: boolean = named && isMatch(url, MCP_URL) && isShortUrl(url) && isMatch(token, MCP_TOKEN) && isPlainText(token);

  return usable;
}

function isMcpAnswer(value: unknown): value is McpAnswer {
  const answer: boolean = isRecord(value) && Array.isArray(value.servers) && Array.isArray(value.unavailable);

  return answer;
}

// NOTE: a name that does not fit the rule is not printed, as it can be anything, a token too
function mcpNameOf(value: unknown): string {
  const name: unknown = isRecord(value) ? value.name : undefined;
  const shown: string = isMatch(name, MCP_NAME) ? name : '(no usable name)';

  return shown;
}

function mcpTokenOf(value: unknown): string {
  const token: unknown = isRecord(value) ? value.token : undefined;
  const text: string = isText(token) ? token : '';

  return text;
}

function warnUnavailable(entry: unknown, tokens: readonly string[]): void {
  const reason: unknown = isRecord(entry) ? entry.reason : undefined;
  const said: string = isText(reason) ? reason : 'forge gave no reason';
  const line: string = hideSecrets(tokens, said).replace(/\s+/g, ' ').slice(0, MCP_REASON_MAX);
  const name: string = mcpNameOf(entry);

  log(`warning: the MCP server ${name} is left out: ${line}`);
}

function readMcpAnswer({ servers, unavailable }: McpAnswer): ForgeMcp {
  // NOTE: with the JSON form, as OpenCode's environment holds it: a line that repeats that one escapes it again
  const tokens: string[] = servers.map(mcpTokenOf).filter(Boolean).flatMap(formsOf);
  const usable: ForgeMcpServer[] = servers.filter(isMcpServer);
  const skipped: unknown[] = servers.filter((server) => !isMcpServer(server));
  for (const server of skipped) {
    const name: string = mcpNameOf(server);
    log(`warning: forge's entry for the MCP server ${name} is not usable: it is left out`);
  }

  for (const entry of unavailable) warnUnavailable(entry, tokens);
  const answer: ForgeMcp = { servers: usable, tokens };

  return answer;
}

function noMcpServers(why: string): ForgeMcp {
  log(`warning: forge gave no MCP servers (${why}): the run goes on without them`);
  const none: ForgeMcp = { servers: [], tokens: [] };

  return none;
}

// NOTE: asked before the run reports running, as the MCP code stops working then. It never fails the run
export async function fetchMcpServers(settings: Settings): Promise<ForgeMcp> {
  const path: string = `${runPath(settings)}/mcp-servers`;

  log(`forge: GET ${path}`);

  try {
    const res: Response = await request(settings, 'GET', path, undefined, { [MCP_CODE_HEADER]: settings.mcpCode });
    const text: string = await res.text();
    const body: unknown = parseJson(text);
    const why: string = res.ok ? `HTTP ${res.status} without the two lists` : `HTTP ${res.status}`;
    const answer: ForgeMcp = res.ok && isMcpAnswer(body) ? readMcpAnswer(body) : noMcpServers(why);

    return answer;
  } catch (err) {
    const reason: string = err instanceof Error ? err.message : String(err);
    const none: ForgeMcp = noMcpServers(reason);

    return none;
  }
}

/** The content of an artifact of the ticket: a plan's Markdown, a design, a data set, or a link. */
export async function fetchArtifactContent(settings: Settings, id: string): Promise<string> {
  const path: string = artifactPath(id);

  log(`forge: GET ${path}`);

  const res: Response = await request(settings, 'GET', path, undefined, AGENT_USER);
  const text: string = await res.text();
  const body: unknown = parseJson(text);
  const content: unknown = isRecord(body) ? body.content : undefined;

  if (!res.ok) fail(`forge GET ${path} returned ${shortAnswer(res, text)}`);
  if (!isText(content)) return fail(`forge GET ${path} did not return an artifact with its content`);
  if (content.length > MAX_ARTIFACT_CONTENT) fail(`forge GET ${path} returned ${content.length} characters; an artifact's content is at most ${MAX_ARTIFACT_CONTENT}`);

  return content;
}

// NOTE: the same content twice is two artifacts in forge, so a POST repeated after a lost answer leaves one that no ticket has
async function createArtifact(settings: Settings, artifact: RunArtifact): Promise<SavedArtifact> {
  const { type, name, content, image }: RunArtifact = artifact;
  const sent: RunArtifact = { type, name, content, ...(image && { image }) };

  log(`forge: POST ${ARTIFACTS_PATH} (${type}: ${JSON.stringify(name)}, ${content.length} characters)`);

  const res: Response = await request(settings, 'POST', ARTIFACTS_PATH, sent, AGENT_USER);
  const text: string = await res.text();
  const body: unknown = parseJson(text);
  const id: unknown = isRecord(body) ? body.id : undefined;

  if (!res.ok) fail(`forge did not save the artifact ${JSON.stringify(name)}: POST ${ARTIFACTS_PATH} returned ${shortAnswer(res, text)}`);
  if (!isText(id)) return fail(`forge POST ${ARTIFACTS_PATH} did not return the artifact's id`);

  const saved: SavedArtifact = { id };

  return saved;
}

// NOTE: '' when forge saved the artifact, which is then added to `saved`; else why it did not
async function saveOne(settings: Settings, artifact: RunArtifact, saved: SavedArtifact[]): Promise<string> {
  try {
    const one: SavedArtifact = await createArtifact(settings, artifact);

    saved.push(one);

    return '';
  } catch (err) {
    const why: string = err instanceof Error ? err.message : String(err);

    return why;
  }
}

/**
 * Saves what the run made in forge, with its content. A report never creates an artifact: it
 * names each by the id returned here, and forge then attaches it to the ticket. It stops at the
 * first artifact forge does not save: `saved` then holds the ones before it, so the report still
 * names them, and `error` says why the run's work is not all delivered.
 */
export async function saveArtifacts(settings: Settings, artifacts: readonly RunArtifact[]): Promise<SavedArtifacts> {
  const saved: SavedArtifact[] = [];
  let error: string = '';

  // NOTE: one at a time, so the ids come back in the order the agent type listed them
  for (const artifact of artifacts) {
    if (!error) error = await saveOne(settings, artifact, saved);
  }

  const result: SavedArtifacts = { saved, error };

  return result;
}

async function patchRun(settings: Settings, body: { status: 'running' } | OutputDocument, attempts: number = ATTEMPTS, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
  const path: string = runPath(settings);

  log(`forge: PATCH ${path} (status: ${body.status}, X-Request-Id: ${settings.runId})`);

  const res: Response = await request(settings, 'PATCH', path, body, {}, attempts, timeoutMs);

  return res;
}

// NOTE: a report forge did not take fails the call, with forge's answer in the message
async function failUnlessTaken(settings: Settings, res: Response, status: string): Promise<void> {
  if (res.ok) return;

  const why: string = await refusal(res);

  fail(`forge PATCH ${runPath(settings)} (status: ${status}) returned ${why}`);
}

function isRunning(run: ForgeRun): boolean {
  const running: boolean = run.status === 'running';

  return running;
}

// NOTE: forge answers 200 for a run it already ended (a cancelled ticket, a timeout), so its answer decides whether the work starts
export async function reportRunning(settings: Settings): Promise<void> {
  const res: Response = await patchRun(settings, { status: 'running' });

  await failUnlessTaken(settings, res, 'running');

  const text: string = await res.text();
  const run: ForgeRun | null = forgeRunOf(parseJson(text));
  const reason: string = run?.error ? ` (${run.error})` : '';

  if (run && !isRunning(run)) fail(`forge has the run as ${run.status}${reason}, not as running: the work does not start`);
}

/**
 * One attempt to send a batch of events. Unlike every other call it never fails the run and logs
 * nothing: RunEvents decides what a status or a lost connection means.
 */
export async function postEvents(settings: Settings, events: RunEvent[]): Promise<number> {
  const res: Response = await fetch(`${settings.forgeApiUrl}${runPath(settings)}/events`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'X-Request-Id': settings.runId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events }),
    signal: AbortSignal.timeout(EVENTS_TIMEOUT_MS),
  });
  // NOTE: a body nobody reads would keep the connection, and with it the process, open
  await res.body?.cancel();

  return res.status;
}

function resultOf(document: OutputDocument): Record<string, unknown> {
  const result: Record<string, unknown> = isRecord(document.result) ? document.result : {};

  return result;
}

export function artifactsIn(result: unknown): unknown[] {
  const list: unknown = isRecord(result) ? result.artifacts : undefined;
  const artifacts: unknown[] = Array.isArray(list) ? list : [];

  return artifacts;
}

function isConflict(res: Response): boolean {
  const conflict: boolean = res.status === CONFLICT;

  return conflict;
}

// NOTE: 400 and 413 are about the document itself, so the same document would be refused again
function isDocumentRefused(res: Response): boolean {
  const refused: boolean = res.status === BAD_REQUEST || res.status === TOO_LARGE;

  return refused;
}

// NOTE: forge records a succeeded run as failed when it cannot use the result, and the run then exits with forge's reason
export function isMissed(run: ForgeRun | null): run is ForgeRun {
  const missed: boolean = run?.status === 'failed' || run?.status === 'incomplete';

  return missed;
}

// NOTE: without the plan it made, the next run finds none, so a succeeded run is sent as incomplete
function withoutArtifacts(document: OutputDocument, error: string): OutputDocument {
  const { artifacts: unsaved, ...rest }: Record<string, unknown> = resultOf(document);
  const status: RunStatus = isSucceeded(document.status) ? 'incomplete' : document.status;
  const reason: string = joinReasons(document.error ?? '', error);
  const without: OutputDocument = { ...document, status, error: reason, result: { ...rest, unsaved_artifacts: unsaved } };

  return without;
}

// NOTE: no later run needs the screenshots, so the run keeps its status, and only result.screenshots says what happened
function withoutScreenshots(document: OutputDocument, error: string): OutputDocument {
  const { artifacts: unsaved, screenshots, ...rest }: Record<string, unknown> = resultOf(document);
  const summary: Record<string, unknown> = isRecord(screenshots) ? screenshots : {};
  const earlier: string = isText(summary.reason) ? summary.reason : '';
  const reason: string = joinReasons(earlier, error);
  const without: OutputDocument = { ...document, result: { ...rest, unsaved_artifacts: unsaved, screenshots: { ...summary, saved: 0, reason } } };

  return without;
}

// NOTE: forge refuses a whole report whose artifacts do not fit the ticket's 50, so it is sent once more without them
async function resendWithoutArtifacts(settings: Settings, document: OutputDocument, refused: Response, onlyScreenshots: boolean): Promise<Response> {
  const count: number = artifactsIn(document.result).length;
  const mayLackRoom: boolean = isConflict(refused) && Boolean(count);

  if (!mayLackRoom) return refused;

  const why: string = await refusal(refused);
  const error: string = `forge did not attach the run's ${count} artifact(s) to the ticket (${why})`;
  const without: OutputDocument = onlyScreenshots ? withoutScreenshots(document, error) : withoutArtifacts(document, error);

  log(`WARNING: ${error}; sending the report again without them, as ${without.status}`);

  const res: Response = await patchRun(settings, without, REPORT_ATTEMPTS);

  return res;
}

// NOTE: a run forge has no end for stays open until its timeout, so it ends here without what forge may have refused; forge retries failed and incomplete differently, so only a succeeded run changes status
async function reportRefused(settings: Settings, document: OutputDocument, refused: Response): Promise<never> {
  const why: string = await refusal(refused);
  const error: string = `forge refused the run's output document (${why})`;
  const status: RunStatus = isSucceeded(document.status) ? 'failed' : document.status;
  const reason: string = document.error ? `${document.error}; ${error}` : error;
  const { result: _refused, ...rest }: OutputDocument = document;
  const ended: OutputDocument = { ...rest, status, error: reason, task: '', summary: '' };

  log(`WARNING: ${error}; reporting the run as ${status}`);

  const res: Response = await patchRun(settings, ended, REPORT_ATTEMPTS);

  await failUnlessTaken(settings, res, status);

  return fail(`${error}. The run is reported as ${status}; the document is in the pod log`);
}

function forgeRunOf(body: unknown): ForgeRun | null {
  const { status, error }: Record<string, unknown> = isRecord(body) ? body : {};

  if (typeof status !== 'string') return null;

  const run: ForgeRun = { status, ...(typeof error === 'string' && error && { error }) };

  return run;
}

function savedArtifacts(body: unknown): number {
  const { result }: Record<string, unknown> = isRecord(body) ? body : {};
  const saved: number = artifactsIn(result).length;

  return saved;
}

// NOTE: the answer is the run as forge has it, which can differ from what was sent; a stand-in for forge may answer with less
async function recordedRun(res: Response, document: OutputDocument): Promise<ForgeRun | null> {
  const text: string = await res.text();
  const body: unknown = parseJson(text);
  const run: ForgeRun | null = forgeRunOf(body);
  const saved: number = savedArtifacts(body);
  const reason: string = run?.error ? ` (${run.error})` : '';

  if (run && run.status !== document.status) log(`WARNING: forge has the run as ${run.status}${reason}, not as ${document.status}`);
  if (saved) log(`forge: ${saved} artifact(s) of the run are on the ticket`);

  return run;
}

// NOTE: the run is over; the answer says how forge recorded it, or null when it does not say. `onlyScreenshots`: every artifact of the report is one
export async function reportEnded(settings: Settings, document: OutputDocument, onlyScreenshots: boolean = false): Promise<ForgeRun | null> {
  const first: Response = await patchRun(settings, document, REPORT_ATTEMPTS);
  const res: Response = await resendWithoutArtifacts(settings, document, first, onlyScreenshots);

  if (isDocumentRefused(res)) await reportRefused(settings, document, res);

  await failUnlessTaken(settings, res, document.status);

  const recorded: ForgeRun | null = await recordedRun(res, document);

  return recorded;
}

/** The report of a run that was told to stop: one short attempt. Never throws, as the run ends either way. */
export async function reportTerminated(settings: Settings, document: OutputDocument): Promise<void> {
  try {
    const res: Response = await patchRun(settings, document, 1, TERMINATED_TIMEOUT_MS);

    await failUnlessTaken(settings, res, document.status);
  } catch (err) {
    const reason: string = err instanceof Error ? err.message : String(err);

    log(`WARNING: forge did not take the last report of this run: ${reason}`);
  }
}
