// Client of the State API: the service a run reports to and gets its input from.
// The contract is api/state-api.openapi.yaml. All three calls are made by the engine, outside
// OpenCode, so they never depend on the model remembering to make them.
import { fail, log } from './log.ts';
import type { Settings } from './settings.ts';
import type { OutputDocument } from './types.ts';

export interface StartedReport {
  version: 1;
  run_id: string;
  ticket_id: string;
  agent_type: string;
  model: string;
  started_at: string;
}

const ATTEMPTS = 3;

export function stateApiEnabled(settings: Settings): boolean {
  return settings.stateApiUrl !== '';
}

/** Fails early when the State API is configured but the run has no ticket to report on. */
export function checkStateApi(settings: Settings): void {
  if (stateApiEnabled(settings) && !settings.ticketId) fail('STATE_API_URL is set but TICKET_ID is empty: a run needs a ticket to report on');
}

async function request(settings: Settings, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
  const url = `${settings.stateApiUrl}${path}`;
  let lastError = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(settings.stateApiToken ? { Authorization: `Bearer ${settings.stateApiToken}` } : {}),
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
  return fail(`State API ${method} ${path} failed after ${ATTEMPTS} attempts: ${lastError}`);
}

function runPath(settings: Settings): string {
  return `/v1/tickets/${encodeURIComponent(settings.ticketId)}/runs/${encodeURIComponent(settings.runId)}`;
}

/** The previous agent's output for this ticket. Null when the ticket has none. */
export async function fetchInput(settings: Settings): Promise<OutputDocument | null> {
  const path = `/v1/tickets/${encodeURIComponent(settings.ticketId)}/input?agent_type=${encodeURIComponent(settings.agentType)}&run_id=${encodeURIComponent(settings.runId)}`;
  log(`state api: GET ${path}`);
  const res = await request(settings, 'GET', path);
  if (res.status === 404) return null;
  if (!res.ok) fail(`State API GET ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) fail(`State API GET ${path} did not return a JSON object`);
  return body as OutputDocument;
}

export async function reportStarted(settings: Settings, startedAt: string): Promise<void> {
  const path = `${runPath(settings)}/started`;
  const report: StartedReport = {
    version: 1,
    run_id: settings.runId,
    ticket_id: settings.ticketId,
    agent_type: settings.agentType,
    model: settings.llmModel,
    started_at: startedAt,
  };
  log(`state api: POST ${path}`);
  const res = await request(settings, 'POST', path, report);
  if (!res.ok) fail(`State API POST ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

export async function reportFinished(settings: Settings, document: OutputDocument): Promise<void> {
  const path = `${runPath(settings)}/finished`;
  log(`state api: POST ${path} (status: ${document.status})`);
  const res = await request(settings, 'POST', path, document);
  if (!res.ok) fail(`State API POST ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
}
