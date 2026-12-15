// Client of forge: the service a run gets its prompt from and reports to.
// The contract is api/forge-api.openapi.yaml. A run is a resource of its ticket there:
//   GET   /v1/tickets/{ticketId}/runs/{runId}/prompt  what the run starts from
//   GET   /v1/tickets/{ticketId}                      the ticket, for the artifacts attached to it
//   PATCH /v1/tickets/{ticketId}/runs/{runId}         {"status": "running"}, then the output document,
//                                                     whose result.artifacts forge attaches to the ticket
// All calls are made by the engine, outside OpenCode, so they never depend on the model
// remembering to make them.
import { fail, log } from './log.ts';
import { ARTIFACT_URL, cleanArtifactName, isArtifactType, isOutputDocument, isRecord, isSucceeded } from './output.ts';
import type { OutputDocument, RunArtifact, RunStatus } from './types.ts';
import type { Settings } from './settings.ts';

// NOTE: what a run that starts from a task gets: that task alone
export interface TaskPrompt {
  task: string;
}

/** What a run starts from: the output document of the run it continues from, or a task. */
export type RunPrompt = OutputDocument | TaskPrompt;

// NOTE: a resource a person or an earlier run attached to the ticket; forge keeps its address, not its content
export interface TicketArtifact {
  id: string;
  type: RunArtifact['type'];
  name: string;
  url: string;
}

// NOTE: the run as forge has it after a report
export interface ForgeRun {
  status: string;
  error?: string;
}

const ATTEMPTS = 3;
// NOTE: what forge asks an agent to send as the user who makes a request
const AGENT_USER: string = '*';
// NOTE: the answers of a run report that are followed by one more report
const BAD_REQUEST: number = 400;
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
async function request(settings: Settings, method: 'GET' | 'PATCH', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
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

function isTaskPrompt(value: unknown): value is TaskPrompt {
  const task: boolean = isRecord(value) && !('status' in value) && typeof value.task === 'string';

  return task;
}

// NOTE: forge's /prompt answer: an output document with the fields the engine reads, or a task alone
function isRunPrompt(value: unknown): value is RunPrompt {
  const prompt: boolean = isOutputDocument(value) || isTaskPrompt(value);

  return prompt;
}

/**
 * What this run starts from. Null when forge has none (404): it does not know the run, the
 * run has already ended, or there is nothing to continue from.
 */
export async function fetchPrompt(settings: Settings): Promise<RunPrompt | null> {
  const path: string = `${runPath(settings)}/prompt`;
  log(`forge: GET ${path}`);
  const res = await request(settings, 'GET', path);
  if (res.status === 404) return null;
  if (!res.ok) fail(`forge GET ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body: unknown = await res.json();
  if (!isRunPrompt(body)) fail(`forge GET ${path} did not return a task or an output document (status, run_id, agent_type and task)`);
  const prompt: RunPrompt = body;
  return prompt;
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

// NOTE: a forge from before tickets had artifacts sends no list, which is a ticket without any
function listedArtifacts(ticket: Record<string, unknown>, path: string): unknown[] {
  const list: unknown = ticket.artifacts;

  if (list === undefined) return [];
  if (!Array.isArray(list)) return fail(`forge GET ${path} did not return a list of artifacts`);

  return list;
}

function isAddress(url: unknown): url is string {
  const address: boolean = typeof url === 'string' && ARTIFACT_URL.test(url);

  return address;
}

// NOTE: the type goes into a table the agent reads, so anything but the four types becomes a link
function ticketArtifactOf(entry: unknown): TicketArtifact | undefined {
  const { id, type, name, url }: Record<string, unknown> = isRecord(entry) ? entry : {};
  const cleanName: string = cleanArtifactName(name);

  if (!cleanName || !isAddress(url)) {
    log(`forge: left out an artifact of the ticket without a usable name or address (id: ${String(id ?? '?')})`);

    return undefined;
  }

  const artifact: TicketArtifact = { id: String(id ?? ''), type: isArtifactType(type) ? type : 'link', name: cleanName, url };

  return artifact;
}

function isArtifact(artifact: TicketArtifact | undefined): artifact is TicketArtifact {
  const kept: boolean = artifact !== undefined;

  return kept;
}

// NOTE: artifacts are not in forge's /prompt answer: it returns them with the ticket, the oldest attach first
export async function fetchTicketArtifacts(settings: Settings): Promise<TicketArtifact[]> {
  const path: string = `/v1/tickets/${encodeURIComponent(settings.ticketId)}`;

  log(`forge: GET ${path} (X-Request-Id: ${settings.runId})`);

  const res: Response = await request(settings, 'GET', path, undefined, { 'X-User-Id': AGENT_USER });
  const text: string = await res.text();
  const ticket: unknown = parseJson(text);

  if (!res.ok) fail(`forge GET ${path} returned ${shortAnswer(res, text)}`);
  if (!isRecord(ticket)) fail(`forge GET ${path} did not return a ticket: ${shortAnswer(res, text)}`);

  const artifacts: TicketArtifact[] = listedArtifacts(ticket, path).map(ticketArtifactOf).filter(isArtifact);

  return artifacts;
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

// NOTE: a ticket holds 20 artifacts and forge refuses the whole report past that; a 409 about the ticket's state is refused again and fails the call
async function resendWithoutArtifacts(settings: Settings, document: OutputDocument, refused: Response): Promise<Response> {
  const { artifacts: unsaved, ...rest }: Record<string, unknown> = resultOf(document);
  const count: number = artifactsIn(document.result).length;
  const mayLackRoom: boolean = isConflict(refused) && Boolean(count);

  if (!mayLackRoom) return refused;

  const why: string = await refusal(refused);
  const without: OutputDocument = { ...document, result: { ...rest, unsaved_artifacts: unsaved } };

  log(`WARNING: forge refused the report (${why}); sending it again without its ${count} artifact(s)`);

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
