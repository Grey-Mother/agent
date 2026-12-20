// Client of forge: the service a run gets its instructions from and reports to.
// The contract is api/forge-api.openapi.yaml. A run is a resource of its ticket there:
//   GET   /v1/tickets/{ticketId}/runs/{runId}/instructions  who the agent is and what to do in this run
//   GET   /v1/artifacts/{artifactId}                        the content of an artifact of the ticket
//   POST  /v1/artifacts                                     save something the run made, with its content
//   PATCH /v1/tickets/{ticketId}/runs/{runId}               {"status": "running"}, then the output document,
//                                                           whose result.artifacts forge attaches to the ticket
// All calls are made by the engine, outside OpenCode, so they never depend on the model
// remembering to make them.
import { fail, log } from './log.ts';
import { isRecord, isSucceeded } from './output.ts';
import type { OutputDocument, RunArtifact, RunStatus, TicketPullRequest } from './types.ts';
import type { Settings } from './settings.ts';

// NOTE: an artifact of the ticket as the instructions list it, without its content
export interface ArtifactReference {
  id: string;
  type: string;
  name: string;
}

// NOTE: the ticket in the instructions' context, with the fields the engine reads
export interface InstructionsTicket {
  repositories: string[];
  pull_requests?: TicketPullRequest[];
  artifacts?: ArtifactReference[];
}

/** Forge's answer for a run: who the agent is, what to do, and the ticket it is done for. */
export interface RunInstructions {
  // NOTE: left out when the ticket's pipeline sets none: the run keeps the model of its deployment
  model?: string;
  context: { ticket: InstructionsTicket };
  task: string;
  // NOTE: forge always sends it; without one the run keeps the agent type's own system prompt
  system_prompt?: string;
}

// NOTE: an artifact a report names: forge attaches it to the ticket by its id
export interface SavedArtifact {
  id: string;
}

// NOTE: the run as forge has it after a report
export interface ForgeRun {
  status: string;
  error?: string;
}

const ATTEMPTS = 3;
// NOTE: what forge asks an agent to send as the user who makes a request; the run routes take no user
const AGENT_USER: Record<string, string> = { 'X-User-Id': '*' };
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
async function request(settings: Settings, method: 'GET' | 'PATCH' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const url = `${settings.forgeApiUrl}${path}`;
  let lastError = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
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
        signal: AbortSignal.timeout(30_000),
      });
      // A 4xx will not get better by trying again.
      if (res.status < 500) return res;
      lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
    } catch (err) {
      lastError = (err as Error).message;
    }
    if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
  return fail(`forge ${method} ${path} failed after ${ATTEMPTS} attempts: ${lastError}`);
}

function runPath(settings: Settings): string {
  return `/v1/tickets/${encodeURIComponent(settings.ticketId)}/runs/${encodeURIComponent(settings.runId)}`;
}

function artifactPath(id: string): string {
  const path: string = `/v1/artifacts/${encodeURIComponent(id)}`;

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

// NOTE: undefined for a body that is not JSON, so each caller decides what that means
function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);

    return value;
  } catch {
    return undefined;
  }
}

function isText(value: unknown): value is string {
  const text: boolean = typeof value === 'string';

  return text;
}

function isOptionalText(value: unknown): value is string | undefined {
  const optional: boolean = value === undefined || isText(value);

  return optional;
}

function isListOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  const list: boolean = Array.isArray(value) && value.every(isItem);

  return list;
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
  const reference: boolean = isRecord(value) && isText(value.id) && isText(value.type) && isText(value.name);

  return reference;
}

// NOTE: the shape only; which repositories get a token is each agent type's check
function isInstructionsTicket(value: unknown): value is InstructionsTicket {
  const ticket: boolean =
    isRecord(value) &&
    isListOf(value.repositories, isText) &&
    isOptionalListOf(value.pull_requests, isTicketPullRequest) &&
    isOptionalListOf(value.artifacts, isArtifactReference);

  return ticket;
}

function isRunInstructions(value: unknown): value is RunInstructions {
  const instructions: boolean =
    isRecord(value) &&
    isText(value.task) &&
    isOptionalText(value.model) &&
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

  return instructions;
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

  return content;
}

// NOTE: the same content twice is two artifacts in forge, so a POST repeated after a lost answer leaves one that no ticket has
async function createArtifact(settings: Settings, artifact: RunArtifact): Promise<SavedArtifact> {
  const path: string = '/v1/artifacts';
  const { type, name, content }: RunArtifact = artifact;

  log(`forge: POST ${path} (${type}: ${JSON.stringify(name)}, ${content.length} characters)`);

  const res: Response = await request(settings, 'POST', path, { type, name, content }, AGENT_USER);
  const text: string = await res.text();
  const body: unknown = parseJson(text);
  const id: unknown = isRecord(body) ? body.id : undefined;

  if (!res.ok) fail(`forge did not save the artifact ${JSON.stringify(name)}: POST ${path} returned ${shortAnswer(res, text)}`);
  if (!isText(id)) return fail(`forge POST ${path} did not return the artifact's id`);

  const saved: SavedArtifact = { id };

  return saved;
}

/**
 * Saves what the run made in forge, with its content. A report never creates an artifact: it
 * names each by the id returned here, and forge then attaches it to the ticket.
 */
export async function saveArtifacts(settings: Settings, artifacts: readonly RunArtifact[]): Promise<SavedArtifact[]> {
  const saved: SavedArtifact[] = [];

  // NOTE: one at a time, so the ids come back in the order the agent type listed them
  for (const artifact of artifacts) {
    const one: SavedArtifact = await createArtifact(settings, artifact);

    saved.push(one);
  }

  return saved;
}

async function patchRun(settings: Settings, body: { status: 'running' } | OutputDocument): Promise<Response> {
  const path: string = runPath(settings);

  log(`forge: PATCH ${path} (status: ${body.status}, X-Request-Id: ${settings.runId})`);

  const res: Response = await request(settings, 'PATCH', path, body);

  return res;
}

// NOTE: a report forge did not take fails the call, with forge's answer in the message
async function failUnlessTaken(settings: Settings, res: Response, status: string): Promise<void> {
  if (res.ok) return;

  const why: string = await refusal(res);

  fail(`forge PATCH ${runPath(settings)} (status: ${status}) returned ${why}`);
}

export async function reportRunning(settings: Settings): Promise<void> {
  const res: Response = await patchRun(settings, { status: 'running' });

  await failUnlessTaken(settings, res, 'running');
}

function resultOf(document: OutputDocument): Record<string, unknown> {
  const result: Record<string, unknown> = isRecord(document.result) ? document.result : {};

  return result;
}

function artifactsIn(result: unknown): unknown[] {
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

// NOTE: a ticket holds 20 artifacts and forge refuses the whole report past that. The artifacts are saved in forge but not on the ticket, where the next run looks for them, so a succeeded run becomes incomplete; a 409 about the ticket's state is refused again and fails the call
async function resendWithoutArtifacts(settings: Settings, document: OutputDocument, refused: Response): Promise<Response> {
  const { artifacts: unsaved, ...rest }: Record<string, unknown> = resultOf(document);
  const count: number = artifactsIn(document.result).length;
  const mayLackRoom: boolean = isConflict(refused) && Boolean(count);

  if (!mayLackRoom) return refused;

  const why: string = await refusal(refused);
  const error: string = `forge did not attach the run's ${count} artifact(s) to the ticket (${why})`;
  const status: RunStatus = isSucceeded(document.status) ? 'incomplete' : document.status;
  const reason: string = document.error ? `${document.error}; ${error}` : error;
  const without: OutputDocument = { ...document, status, error: reason, result: { ...rest, unsaved_artifacts: unsaved } };

  log(`WARNING: ${error}; sending the report again without them, as ${status}`);

  const res: Response = await patchRun(settings, without);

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

  const res: Response = await patchRun(settings, ended);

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

// NOTE: the run is over; the answer says how forge recorded it, or null when it does not say
export async function reportEnded(settings: Settings, document: OutputDocument): Promise<ForgeRun | null> {
  const first: Response = await patchRun(settings, document);
  const res: Response = await resendWithoutArtifacts(settings, document, first);

  if (isDocumentRefused(res)) await reportRefused(settings, document, res);

  await failUnlessTaken(settings, res, document.status);

  const recorded: ForgeRun | null = await recordedRun(res, document);

  return recorded;
}
