// The report that ends a run, against a forge that answers the way the real one does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportEnded } from '../src/engine/forge-api.ts';
import { cleanArtifacts, withArtifacts } from '../src/engine/output.ts';
import type { OutputDocument, RunArtifact } from '../src/engine/types.ts';
import { forgeReportAnswer, forgeReportProblem, mockServer, sandbox } from './helpers.ts';
import type { Recorded, Route } from './helpers.ts';

const RUN_PATH = '/v1/tickets/FAC-12/runs/review-20261208-101500-a3f2';
const link = (n: number): RunArtifact => ({ type: 'link', name: `Review ${n}`, url: `https://github.com/acme/orders/pull/12#pullrequestreview-${n}` });

function document(result: unknown, status: OutputDocument['status'] = 'succeeded'): OutputDocument {
  return {
    version: 1,
    run_id: 'review-20261208-101500-a3f2',
    ticket_id: 'FAC-12',
    agent_type: 'review',
    status,
    error: status === 'succeeded' ? null : 'it did not work',
    task: 'Add an order status endpoint.',
    summary: 'Reviewed.',
    result,
    usage: null,
    started_at: '2026-12-08T10:15:00.000Z',
    finished_at: '2026-12-08T10:25:00.000Z',
  };
}

/** Sends `sent` as the report that ends the run to a forge that answers with `route`. */
async function report(sent: OutputDocument, route: Route): Promise<{ requests: Recorded[]; outcome: unknown }> {
  const forge = await mockServer(route);
  const settings = sandbox('review', { FORGE_API_URL: forge.url, TICKET_ID: 'FAC-12' }).settings();
  try {
    const outcome = await reportEnded(settings, sent).catch((err: Error) => err);
    return { requests: forge.requests, outcome };
  } finally {
    await forge.close();
  }
}

test('forge: a report forge takes returns the run as forge recorded it', async () => {
  const sent = document({ reviews: [{ repo: 'acme/orders', number: 12, verdict: 'approve' }], artifacts: [link(1)] });
  const { requests, outcome } = await report(sent, (request) => forgeReportAnswer(request));
  assert.deepEqual(outcome, { status: 'succeeded', error: null });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [`PATCH ${RUN_PATH}`]);
  assert.equal(requests[0]?.headers['x-request-id'], 'review-20261208-101500-a3f2');

  // Forge changes nothing on a run it has already ended, and answers the run as it has it.
  const late = await report(sent, (request) => forgeReportAnswer(request, { status: 'failed', error: 'timeout' }));
  assert.deepEqual(late.outcome, { status: 'failed', error: 'timeout' });

  // A stand-in that answers with less than the run gives nothing to compare.
  const bare = await report(sent, () => ({ body: {} }));
  assert.equal(bare.outcome, null);
});

test('forge: when the ticket has no room for the run\'s artifacts, the report is sent again without them', async () => {
  const sent = document({ reviews: [{ repo: 'acme/orders', number: 12, verdict: 'approve' }], missing: [], artifacts: [link(1), link(2)] });
  // A ticket holds at most 20 artifacts. Forge refuses the whole report and leaves the run open.
  const { requests, outcome } = await report(sent, (request) =>
    request.body.result.artifacts ? { status: 409, body: { description: 'A ticket can have at most 20 artifacts' } } : forgeReportAnswer(request),
  );
  assert.deepEqual(outcome, { status: 'succeeded', error: null });
  assert.equal(requests.length, 2);
  // The run's result is recorded. The links stay in the stored document, where forge saves nothing.
  assert.deepEqual(requests[1]?.body, { ...sent, result: { reviews: [{ repo: 'acme/orders', number: 12, verdict: 'approve' }], missing: [], unsaved_artifacts: [link(1), link(2)] } });
});

test('forge: a 409 on a report without artifacts is final', async () => {
  const { requests, outcome } = await report(document({ plan_md: '## Goal' }), () => ({ status: 409, body: { description: 'The ticket cannot take this report' } }));
  assert.match((outcome as Error).message, /forge PATCH .* \(status: succeeded\) returned 409: .*cannot take this report/);
  assert.equal(requests.length, 1);
});

test('forge: a document forge refuses ends the run as failed, so the run does not stay open', async () => {
  // A field forge checks, in a shape it does not take: what an agent type of your own might send.
  const sent = document({ pull_requests: [{ repo: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12', title: 'not a field of the contract' }] });
  const { requests, outcome } = await report(sent, (request) => forgeReportAnswer(request));
  assert.match((outcome as Error).message, /forge refused the run's output document \(400: .*result\.pull_requests is not in the shape forge checks.*\)\. The run is reported as failed/);
  assert.deepEqual(requests.map((r) => r.body.status), ['succeeded', 'failed']);
  assert.match(requests[1]?.body.error, /^forge refused the run's output document \(400: /);
  assert.equal(requests[1]?.body.result, null);
  assert.equal(forgeReportProblem(requests[1]?.body), '');

  // A document over forge's 10 MB limit is handled the same way.
  const big = await report(document({ plan_md: 'x' }), (request) => (request.body.result ? { status: 413, body: { description: 'request entity too large' } } : forgeReportAnswer(request)));
  assert.match((big.outcome as Error).message, /forge refused the run's output document \(413: /);
  assert.deepEqual(big.requests.map((r) => r.body.status), ['succeeded', 'failed']);
});

test('artifacts: what forge would refuse is left out of the report', () => {
  const kept = cleanArtifacts([
    { type: 'plan', name: '  The plan,\nsecond line  ', url: 'https://docs.example.com/plan' },
    { type: 'data', name: 'Status codes', url: 's3://acme-data/status-codes.csv' },
    { type: 'link', name: 'The plan again', url: 'https://docs.example.com/plan' },
    { type: 'link', name: 'Not an address', url: 'javascript:alert(1)' },
    { type: 'link', name: 'Two lines', url: 'https://example.com/a\nb' },
    { type: 'link', name: 'Too long', url: `https://example.com/${'a'.repeat(512)}` },
    { type: 'link', name: '   ', url: 'https://example.com/unnamed' },
    { type: 'file' as any, name: 'A type forge does not have', url: 'https://example.com/file' },
    { type: 'link', name: 'n'.repeat(400), url: 'https://example.com/long-name' },
  ]);
  assert.deepEqual(kept, [
    { type: 'plan', name: 'The plan, second line', url: 'https://docs.example.com/plan' },
    { type: 'data', name: 'Status codes', url: 's3://acme-data/status-codes.csv' },
    { type: 'link', name: 'n'.repeat(300), url: 'https://example.com/long-name' },
  ]);
  // At most 20 in one report.
  const many = cleanArtifacts(Array.from({ length: 25 }, (_, i) => link(i)));
  assert.equal(many.length, 20);
  assert.equal(forgeReportProblem({ status: 'succeeded', result: { artifacts: [...kept, ...many].slice(0, 20) } }), '');

  // They go into the result. A result that is not an object carries none, and no list means no field.
  assert.deepEqual(withArtifacts({ plan_md: 'x' }, kept.slice(0, 1)), { plan_md: 'x', artifacts: kept.slice(0, 1) });
  assert.deepEqual(withArtifacts({ plan_md: 'x' }, []), { plan_md: 'x' });
  assert.equal(withArtifacts(null, kept), null);
});
