// Client of forge: the service a run gets its input from and reports to.
// The contract is api/forge-api.openapi.yaml. A run is a resource there:
//   GET   /v1/tickets/{ticketId}/runs/{runId}/input   what the run starts from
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

const ATTEMPTS = 3;

export function forgeEnabled(settings: Settings): boolean {
  return settings.forgeApiUrl !== '';
}

/** Fails early when forge is configured but the run has no ticket to report on. */
export function checkForge(settings: Settings): void {
  if (forgeEnabled(settings) && !settings.ticketId) fail('FORGE_API_URL is set but TICKET_ID is empty: a run needs a ticket to report on');
}

async function request(settings: Settings, method: 'GET' | 'PATCH', path: string, body?: unknown): Promise<Response> {
  const url = `${settings.forgeApiUrl}${path}`;
  let lastError = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(settings.forgeApiToken ? { Authorization: `Bearer ${settings.forgeApiToken}` } : {}),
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
