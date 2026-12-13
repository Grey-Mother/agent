// Client of forge: the service a run gets its input from and reports to.
// The contract is api/forge-api.openapi.yaml. A run is a resource of its ticket there:
//   GET   /v1/tickets/{ticketId}/runs/{runId}/input   what the run starts from
//   GET   /v1/tickets/{ticketId}                      the ticket, for the artifacts people attached to it
//   PATCH /v1/tickets/{ticketId}/runs/{runId}         {"status": "running"}, then the output document
// All calls are made by the engine, outside OpenCode, so they never depend on the model
// remembering to make them.
import { fail, log } from './log.ts';
import type { Settings } from './settings.ts';
import type { OutputDocument } from './types.ts';

/**
 * What a run starts from: the output document of the run it continues from, or, for a run that
 * starts from a task, a document that carries only that task.
 */
export type RunInput = Partial<OutputDocument>;

/**
 * A resource a person attached to the ticket: a plan, a design, a data set or another link.
 * Forge keeps its address, not its content.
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
/** The addresses forge accepts for an artifact. One with a space or a line break is not an address. */
const ARTIFACT_URL = /^(https|http|s3):\/\/\S+$/;

export function forgeEnabled(settings: Settings): boolean {
  return settings.forgeApiUrl !== '';
}

/** Fails early when forge is configured but the run has no ticket to report on. */
export function checkForge(settings: Settings): void {
  if (forgeEnabled(settings) && !settings.ticketId) fail('FORGE_API_URL is set but TICKET_ID is empty: a run needs a ticket to report on');
}

/**
 * One call to forge. Every call carries the run's ID as X-Request-Id, so all the calls of a run
 * can be followed in forge's logs. The ticket routes need the header; the run routes take it.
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
 * The artifacts people attached to the run's ticket, the oldest attach first. They are not part
 * of a run's input: forge returns them with the ticket. An entry without a usable name or
 * address is left out.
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

async function report(settings: Settings, body: { status: string }): Promise<void> {
  const path = runPath(settings);
  log(`forge: PATCH ${path} (status: ${body.status})`);
  const res = await request(settings, 'PATCH', path, body);
  if (!res.ok) fail(`forge PATCH ${path} (status: ${body.status}) returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** The work begins. */
export function reportRunning(settings: Settings): Promise<void> {
  return report(settings, { status: 'running' });
}

/** The run is over: its output document, whose status is succeeded, incomplete or failed. */
export function reportEnded(settings: Settings, document: OutputDocument): Promise<void> {
  return report(settings, document);
}
