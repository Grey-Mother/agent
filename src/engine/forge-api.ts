// Client of forge: the service a run gets its input from and reports to.
// The contract is api/forge-api.openapi.yaml. A run is a resource of its ticket there:
//   GET   /v1/tickets/{ticketId}/runs/{runId}/input   what the run starts from
//   GET   /v1/tickets/{ticketId}                      the ticket, for the artifacts attached to it
//   PATCH /v1/tickets/{ticketId}/runs/{runId}         {"status": "running"}, then the output document,
//                                                     whose result.artifacts forge attaches to the ticket
// All calls are made by the engine, outside OpenCode, so they never depend on the model
// remembering to make them.
import { fail, log } from './log.ts';
import { ARTIFACT_URL } from './output.ts';
import type { Settings } from './settings.ts';
import type { OutputDocument } from './types.ts';

/**
 * What a run starts from: the output document of the run it continues from, or, for a run that
 * starts from a task, a document that carries only that task.
 */
export type RunInput = Partial<OutputDocument>;

/**
 * A resource attached to the ticket, by a person or by an earlier run: a plan, a design, a data
 * set or another link. Forge keeps its address, not its content.
 */
export interface TicketArtifact {
  id: string;
  type: string;
  name: string;
  url: string;
}

const ATTEMPTS = 3;
/** What forge asks an agent to send as the user who makes a request. */
const AGENT_USER = '*';

export function forgeEnabled(settings: Settings): boolean {
  return settings.forgeApiUrl !== '';
}

/** Fails early when forge is configured but the run has no ticket to report on. */
export function checkForge(settings: Settings): void {
  if (forgeEnabled(settings) && !settings.ticketId) fail('FORGE_API_URL is set but TICKET_ID is empty: a run needs a ticket to report on');
}

/**
 * One call to forge. Every call carries the run's ID as X-Request-Id, which forge requires, so
 * all the calls of a run can be followed in forge's logs.
 */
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

/**
 * What this run starts from. Null when forge has none (404): it does not know the run, the
 * run has already ended, or there is nothing to continue from.
 */
export async function fetchInput(settings: Settings): Promise<RunInput | null> {
  const path = `${runPath(settings)}/input`;
  log(`forge: GET ${path}`);
  const res = await request(settings, 'GET', path);
  if (res.status === 404) return null;
  if (!res.ok) fail(`forge GET ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) fail(`forge GET ${path} did not return a JSON object`);
  return body as RunInput;
}

/**
 * The artifacts of the run's ticket, the oldest attach first: what people attached, and what
 * earlier runs reported. They are not part of a run's input: forge returns them with the ticket.
 * An entry without a usable name or address is left out.
 */
export async function fetchTicketArtifacts(settings: Settings): Promise<TicketArtifact[]> {
  const path = `/v1/tickets/${encodeURIComponent(settings.ticketId)}`;
  log(`forge: GET ${path}`);
  const res = await request(settings, 'GET', path, undefined, { 'X-User-Id': AGENT_USER });
  if (!res.ok) fail(`forge GET ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body: any = await res.json();
  // A forge from before tickets had artifacts returns none.
  if (body?.artifacts === undefined) return [];
  if (!Array.isArray(body.artifacts)) fail(`forge GET ${path} did not return a list of artifacts`);
  const artifacts: TicketArtifact[] = [];
  for (const entry of body.artifacts) {
    const name = typeof entry?.name === 'string' ? entry.name.replace(/\s+/g, ' ').trim() : '';
    if (!name || typeof entry.url !== 'string' || !ARTIFACT_URL.test(entry.url)) {
      log(`forge: left out an artifact of the ticket without a usable name or address (id: ${String(entry?.id ?? '?')})`);
      continue;
    }
    artifacts.push({ id: String(entry.id ?? ''), type: typeof entry.type === 'string' ? entry.type : 'link', name, url: entry.url });
  }
  return artifacts;
}

/** The run as forge has it after a report. */
export interface ForgeRun {
  /** requested, running, succeeded, incomplete or failed. */
  status: string;
  /** Why the run did not succeed, as forge stored it. */
  error: string | null;
}

async function patchRun(settings: Settings, body: { status: 'running' } | OutputDocument): Promise<Response> {
  const path = runPath(settings);
  log(`forge: PATCH ${path} (status: ${body.status})`);
  return request(settings, 'PATCH', path, body);
}

/** Why forge refused a report: its status code and the start of its answer. */
async function refusal(res: Response): Promise<string> {
  return `${res.status}: ${(await res.text()).slice(0, 300)}`;
}

/** The work begins. */
export async function reportRunning(settings: Settings): Promise<void> {
  const res = await patchRun(settings, { status: 'running' });
  if (!res.ok) fail(`forge PATCH ${runPath(settings)} (status: running) returned ${await refusal(res)}`);
}

function artifactsOf(document: OutputDocument): unknown[] {
  const list = (document.result as { artifacts?: unknown } | null)?.artifacts;
  return Array.isArray(list) ? list : [];
}

/**
 * The run is over: its output document, whose status is succeeded, incomplete or failed.
 * Returns the run as forge recorded it, which can differ from what was sent: forge records a
 * succeeded run as failed when it cannot use its result, and changes nothing on a run it has
 * already ended.
 *
 * A report forge refuses would leave the run open until forge times it out, so two refusals are
 * handled here:
 * - 409 on a report with artifacts: a ticket holds at most 20, and forge refuses the whole report
 *   when these would not fit. The report is sent once more with the list under
 *   result.unsaved_artifacts, where forge stores it and saves nothing.
 * - 400 or 413: forge cannot take the document (a field of the result is not in the shape forge
 *   checks, or the document is over 10 MB). The run is reported as failed, with forge's answer as
 *   the reason and without the result, and this call fails. The document is still in the pod log.
 */
export async function reportEnded(settings: Settings, document: OutputDocument): Promise<ForgeRun | null> {
  const path = runPath(settings);
  let res = await patchRun(settings, document);

  const artifacts = artifactsOf(document);
  if (res.status === 409 && artifacts.length) {
    log(`WARNING: forge refused the report (${await refusal(res)}); sending it again without its ${artifacts.length} artifact(s)`);
    const { artifacts: unsaved, ...rest } = document.result as Record<string, unknown>;
    res = await patchRun(settings, { ...document, result: { ...rest, unsaved_artifacts: unsaved } });
  }

  if (res.status === 400 || res.status === 413) {
    const why = await refusal(res);
    const error = `forge refused the run's output document (${why})`;
    log(`WARNING: ${error}; reporting the run as failed`);
    const failed = await patchRun(settings, { ...document, status: 'failed', error, summary: '', result: null });
    if (!failed.ok) fail(`forge PATCH ${path} (status: ${document.status}) returned ${why}, and reporting the run as failed returned ${await refusal(failed)}`);
    return fail(`${error}. The run is reported as failed; the document is in the pod log`);
  }
  if (!res.ok) fail(`forge PATCH ${path} (status: ${document.status}) returned ${await refusal(res)}`);

  // The answer is the run. A stand-in for forge may answer with less; then there is nothing to compare.
  const body: any = await res.json().catch(() => null);
  if (typeof body?.status !== 'string') return null;
  const recorded: ForgeRun = { status: body.status, error: typeof body.error === 'string' ? body.error : null };
  if (recorded.status !== document.status) {
    log(`WARNING: forge has the run as ${recorded.status}${recorded.error ? ` (${recorded.error})` : ''}, not as ${document.status}`);
  }
  const saved: unknown = body.result?.artifacts;
  if (Array.isArray(saved) && saved.length) log(`forge: ${saved.length} artifact(s) of the run are on the ticket`);
  return recorded;
}
