import { describe, expect, it } from 'vitest';
import { SidecarClient } from '../client';
import { getErrors, getTrace, listRecentTraces, searchLogs } from '../tools';
import type { SidecarEvent } from '../types';
import { makeFetch, TRACE_ERR, TRACE_OK } from './fixtures';

function client() {
  return new SidecarClient({ fetchImpl: makeFetch().fetchImpl });
}

describe('list_recent_traces', () => {
  it('returns one summary per trace, newest first', async () => {
    const { traces } = await listRecentTraces(client());
    expect(traces.map((t) => t.traceId)).toEqual([TRACE_ERR, TRACE_OK]);
  });

  it('flags the checkout trace as an error with route + 500', async () => {
    const { traces } = await listRecentTraces(client());
    const err = traces.find((t) => t.traceId === TRACE_ERR);
    if (!err) throw new Error(`expected a trace with id ${TRACE_ERR}`);
    expect(err.isError).toBe(true);
    expect(err.route).toBe('/api/checkout');
    expect(err.statusCode).toBe(500);
    expect(err.spanCount).toBe(2);
  });

  it('filters by route substring', async () => {
    const { traces } = await listRecentTraces(client(), { route: 'checkout' });
    expect(traces).toHaveLength(1);
    expect(traces[0].traceId).toBe(TRACE_ERR);
  });

  it('filters by errorsOnly', async () => {
    const { traces } = await listRecentTraces(client(), { errorsOnly: true });
    expect(traces.map((t) => t.traceId)).toEqual([TRACE_ERR]);
  });

  it('filters by status code string', async () => {
    const { traces } = await listRecentTraces(client(), { status: '500' });
    expect(traces.map((t) => t.traceId)).toEqual([TRACE_ERR]);
  });
});

describe('list_recent_traces ordering (#101)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /**
   * A root span that STARTED at `startMs` but was INGESTED by the sidecar at
   * `ingestMs`. Two requests that flush in the same export batch share an ingest
   * timestamp even though they happened seconds apart.
   */
  function rootSpan(traceId: string, startMs: number, ingestMs: number): SidecarEvent {
    return {
      type: 'span',
      timestamp: ingestMs,
      data: {
        traceId,
        spanId: `${traceId}-root`,
        name: 'GET /api/scenarios/profile',
        kind: 'SERVER',
        startTimeUnixNano: nano(startMs),
        endTimeUnixNano: nano(startMs + 10),
        serviceName: 'web',
        status: { code: 'OK' },
        statusCode: 200,
        attributes: { 'http.route': '/api/scenarios/profile', 'http.method': 'GET' },
      },
    };
  }

  function clientWith(events: SidecarEvent[]) {
    return new SidecarClient({ fetchImpl: makeFetch(events).fetchImpl });
  }

  const BATCH = 50_000;

  it('orders by span start, not sidecar ingest time, when traces tie on ingest', async () => {
    // Both flushed in the same batch (identical ingest timestamp), so a sort on
    // ingest time is a no-op and V8's stable sort leaves the OLDER request first.
    const older = rootSpan('trace-older', 10_000, BATCH);
    const newer = rootSpan('trace-newer', 15_000, BATCH);

    const { traces } = await listRecentTraces(clientWith([older, newer]));
    expect(traces.map((t) => t.traceId)).toEqual(['trace-newer', 'trace-older']);
  });

  it('reports startTime as the span start, not the ingest timestamp', async () => {
    const { traces } = await listRecentTraces(clientWith([rootSpan('trace-a', 15_000, BATCH)]));
    expect(traces[0].startTime).toBe(15_000);
  });

  it('still orders correctly when ingest order contradicts span order', async () => {
    // The older request was ingested LAST (e.g. a slow flush), so ingest order is
    // the exact reverse of the truth.
    const newer = rootSpan('trace-newer', 15_000, BATCH);
    const older = rootSpan('trace-older', 10_000, BATCH + 5_000);

    const { traces } = await listRecentTraces(clientWith([newer, older]));
    expect(traces.map((t) => t.traceId)).toEqual(['trace-newer', 'trace-older']);
  });

  it('breaks genuine span-start ties deterministically by traceId', async () => {
    const a = rootSpan('trace-aaa', 12_000, BATCH);
    const b = rootSpan('trace-bbb', 12_000, BATCH);

    const forward = await listRecentTraces(clientWith([a, b]));
    const reversed = await listRecentTraces(clientWith([b, a]));
    expect(forward.traces.map((t) => t.traceId)).toEqual(['trace-aaa', 'trace-bbb']);
    expect(reversed.traces.map((t) => t.traceId)).toEqual(forward.traces.map((t) => t.traceId));
  });

  it('falls back to the ingest timestamp when a span has no startTimeUnixNano', async () => {
    const withNano = rootSpan('trace-nano', 10_000, BATCH);
    const noNano = rootSpan('trace-no-nano', 0, BATCH + 5_000);
    noNano.data.startTimeUnixNano = undefined;

    const { traces } = await listRecentTraces(clientWith([withNano, noNano]));
    expect(traces.map((t) => t.traceId)).toEqual(['trace-no-nano', 'trace-nano']);
    expect(traces[0].startTime).toBe(BATCH + 5_000);
  });

  it('picks the earliest-started span as root when no span is parentless', async () => {
    // Both spans have a parent outside the captured set, so summarizeTrace falls
    // back to "the earliest" — which must mean earliest START, not earliest ingest.
    const late = rootSpan('trace-orphan', 15_000, BATCH);
    late.data.spanId = 'late';
    late.data.parentSpanId = 'upstream-not-captured';
    late.data.name = 'late-span';
    const early = rootSpan('trace-orphan', 10_000, BATCH);
    early.data.spanId = 'early';
    early.data.parentSpanId = 'upstream-not-captured';
    early.data.name = 'early-span';

    const { traces } = await listRecentTraces(clientWith([late, early]));
    expect(traces).toHaveLength(1);
    expect(traces[0].rootName).toBe('early-span');
    expect(traces[0].startTime).toBe(10_000);
  });
});

describe('get_trace', () => {
  it('reconstructs the span tree with the child nested under the root', async () => {
    const res = await getTrace(client(), { traceId: TRACE_ERR });
    expect(res.found).toBe(true);
    expect(res.spanTree).toHaveLength(1);
    const root = res.spanTree[0];
    expect(root.spanId).toBe('web-checkout-root');
    expect(root.children).toHaveLength(1);
    expect(root.children[0].spanId).toBe('payments-charge');
    expect(root.children[0].service).toBe('payments');
  });

  it('computes durationMs from the bigint nano timestamps', async () => {
    const res = await getTrace(client(), { traceId: TRACE_ERR });
    expect(res.spanTree[0].durationMs).toBe(150);
    expect(res.spanTree[0].children[0].durationMs).toBe(120);
  });

  it('returns logs correlated by traceId, in time order', async () => {
    const res = await getTrace(client(), { traceId: TRACE_ERR });
    expect(res.logs.map((l) => l.message)).toEqual(['checkout failed: card declined']);
    expect(res.logs[0].spanId).toBe('web-checkout-root');
  });

  it('excludes untraced events the server returns under a traceId filter', async () => {
    // The sidecar's /api/events?traceId= filter lets events with NO traceId
    // through. A fake that returns an untraced log alongside the real trace
    // events must not surface that log in the trace view.
    const orphanLog = {
      type: 'log' as const,
      timestamp: 2999,
      data: { level: 'warn', message: 'orphan no-trace log', serviceName: 'web', attributes: {} },
    };
    const fetchImpl = makeFetch([
      orphanLog,
      // a real traced log + span for TRACE_ERR
      {
        type: 'span' as const,
        timestamp: 2000,
        data: {
          traceId: TRACE_ERR,
          spanId: 'root',
          name: 'POST /x',
          kind: 'SERVER',
          serviceName: 'web',
          status: { code: 'ERROR' },
          attributes: {},
        },
      },
      {
        type: 'log' as const,
        timestamp: 2010,
        data: {
          traceId: TRACE_ERR,
          spanId: 'root',
          level: 'error',
          message: 'real',
          serviceName: 'web',
          attributes: {},
        },
      },
    ]).fetchImpl;
    const res = await getTrace(new SidecarClient({ fetchImpl }), { traceId: TRACE_ERR });
    expect(res.logs.map((l) => l.message)).toEqual(['real']);
  });

  it('reports not found for an unknown trace', async () => {
    const res = await getTrace(client(), { traceId: 'nope' });
    expect(res.found).toBe(false);
    expect(res.spanTree).toHaveLength(0);
    expect(res.logs).toHaveLength(0);
  });
});

describe('search_logs', () => {
  it('level:error returns only the error log', async () => {
    const { results } = await searchLogs(client(), { filter: 'level:error' });
    expect(results.map((r) => r.data.message)).toEqual(['checkout failed: card declined']);
  });

  it('honors OR groups (level:error OR level:warn)', async () => {
    const { results } = await searchLogs(client(), { filter: 'level:error OR level:warn' });
    expect(results.map((r) => r.data.message).sort()).toEqual([
      'checkout failed: card declined',
      'retrying charge',
    ]);
  });

  it('honors negation (!level:error)', async () => {
    const { results } = await searchLogs(client(), { filter: '!level:error' });
    const messages = results.map((r) => r.data.message);
    expect(messages).not.toContain('checkout failed: card declined');
    expect(messages).toContain('retrying charge');
    expect(messages).toContain('health check ok');
  });

  it('honors service: facet', async () => {
    const { results } = await searchLogs(client(), { filter: 'service:payments' });
    expect(results.map((r) => r.data.message)).toEqual(['retrying charge']);
  });

  it('can include spans and match status:ERROR', async () => {
    const { results } = await searchLogs(client(), {
      filter: 'status:ERROR',
      includeSpans: true,
    });
    const names = results.map((r) => r.data.name ?? r.data.message);
    expect(names).toContain('POST /api/checkout');
    expect(names).toContain('charge');
  });

  it('empty filter returns logs (matches everything, logs only by default)', async () => {
    const { results } = await searchLogs(client(), {});
    expect(results.every((r) => r.type === 'log')).toBe(true);
    expect(results.length).toBe(3);
  });
});

describe('get_errors', () => {
  it('returns error spans with stack traces, newest first', async () => {
    const { errors } = await getErrors(client());
    // payments-charge (2020, ERROR) and web-checkout-root (2000, 500)
    expect(errors.map((e) => e.spanId)).toEqual(['payments-charge', 'web-checkout-root']);
    const charge = errors.find((e) => e.spanId === 'payments-charge');
    if (!charge) throw new Error('expected a payments-charge error span');
    expect(charge.stack).toContain('card declined');
    expect(charge.message).toBe('card declined');
  });

  it('treats HTTP 500 as an error even without status ERROR override', async () => {
    const { errors } = await getErrors(client());
    const root = errors.find((e) => e.spanId === 'web-checkout-root');
    if (!root) throw new Error('expected a web-checkout-root error span');
    expect(root.statusCode).toBe(500);
  });

  it('filters by service', async () => {
    const { errors } = await getErrors(client(), { service: 'payments' });
    expect(errors.map((e) => e.spanId)).toEqual(['payments-charge']);
  });
});

describe('get_errors span-start axis (#106)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /** An ERROR span that STARTED at `startMs` and was INGESTED at `ingestMs`. */
  function errSpan(spanId: string, startMs: number, ingestMs: number): SidecarEvent {
    return {
      type: 'span',
      timestamp: ingestMs,
      data: {
        traceId: `trace-${spanId}`,
        spanId,
        name: 'POST /api/checkout',
        kind: 'SERVER',
        startTimeUnixNano: nano(startMs),
        endTimeUnixNano: nano(ingestMs),
        serviceName: 'web',
        status: { code: 'ERROR', message: 'boom' },
        statusCode: 500,
        attributes: { 'http.route': '/api/checkout', 'http.method': 'POST' },
      },
    };
  }

  const ids = (errors: { spanId?: string }[]) => errors.map((e) => e.spanId);

  it('excludes an error that STARTED before the window but was ingested inside it', async () => {
    // The false positive the ingest-axis filter lets through, and the one that bites
    // hardest here: a request that errored after running 8 minutes only flushes when
    // it ends, so an ingest-axis `withinMinutes: 5` reports an 9-minute-old failure as
    // if it just happened. Slow requests are both the likeliest to error and the most
    // distorted.
    const now = Date.now();
    const slowOld = errSpan('slow-old', now - 9 * 60_000, now - 60_000);
    const fresh = errSpan('fresh', now - 60_000, now - 30_000);

    const { fetchImpl } = makeFetch([slowOld, fresh]);
    const { errors } = await getErrors(new SidecarClient({ fetchImpl }), { withinMinutes: 5 });
    expect(ids(errors)).toEqual(['fresh']);
  });

  it('keeps an error whose span start is inside the window', async () => {
    const now = Date.now();
    const { fetchImpl } = makeFetch([errSpan('in', now - 2 * 60_000, now - 60_000)]);
    const { errors } = await getErrors(new SidecarClient({ fetchImpl }), { withinMinutes: 5 });
    expect(ids(errors)).toEqual(['in']);
  });

  it('does NOT widen the sidecar query — ingest >= span start, so no margin is needed', async () => {
    // Same decision #104/#105 pinned, re-pinned on this tool: ingest is always at or
    // after span start, so the ingest-axis `since` already returns a strict SUPERSET.
    // Filtering that superset client-side is exact and costs zero extra bytes; an
    // over-fetch margin would buy nothing. (Passes in RED by design.)
    const now = Date.now();
    const { fetchImpl, calls } = makeFetch([errSpan('e', now - 60_000, now - 30_000)]);
    await getErrors(new SidecarClient({ fetchImpl }), { withinMinutes: 5 });

    const sent = calls.map((u) => new URL(u)).find((u) => u.pathname === '/api/events');
    if (!sent) throw new Error('expected an /api/events call');
    const since = Number(sent.searchParams.get('since'));
    expect(now - since).toBeGreaterThanOrEqual(5 * 60_000);
    expect(now - since).toBeLessThan(5 * 60_000 + 1_000);
  });

  it('orders same-batch errors by span start, not by ingest/array order', async () => {
    // Both errors flushed in ONE export batch, so they carry the same ingest
    // timestamp: sorting on ingest tie-breaks on nothing and the stable sort leaves
    // input order — which here is the reverse of the truth. "Newest first" has to
    // mean the most recently STARTED request.
    const BATCH = 90_000;
    const older = errSpan('started-first', 10_000, BATCH);
    const newer = errSpan('started-second', 10_500, BATCH);

    const { fetchImpl } = makeFetch([older, newer]);
    const { errors } = await getErrors(new SidecarClient({ fetchImpl }));
    expect(ids(errors)).toEqual(['started-second', 'started-first']);
  });

  it('reports `timestamp` as when the request STARTED, not when the sidecar ingested it', async () => {
    // The output-contract half of #106. An agent reads this value and correlates it
    // against logs, traces and its own clock; the ingest stamp answers a question
    // nobody asked ("when did the exporter flush?"), so the field now carries the
    // same axis every other tool reports (TraceSummary.startTime, SpanTreeNode.startTime).
    const { fetchImpl } = makeFetch([errSpan('e1', 10_000, 90_000)]);
    const { errors } = await getErrors(new SidecarClient({ fetchImpl }));
    expect(errors[0].timestamp).toBe(10_000);
  });

  it('keeps genuinely simultaneous errors STABLE across repeated calls', async () => {
    // Two errors that really did start in the same millisecond (concurrent fan-out).
    // Order must not depend on what order the sidecar happened to return them in,
    // or two calls to get_errors send the agent to two different failures.
    const BATCH = 90_000;
    const a = errSpan('alpha', 10_100, BATCH);
    const b = errSpan('beta', 10_100, BATCH);

    const forward = await getErrors(new SidecarClient({ fetchImpl: makeFetch([a, b]).fetchImpl }));
    const reversed = await getErrors(new SidecarClient({ fetchImpl: makeFetch([b, a]).fetchImpl }));
    expect(ids(forward.errors)).toEqual(['alpha', 'beta']);
    expect(ids(reversed.errors)).toEqual(ids(forward.errors));
  });

  it('falls back to the ingest timestamp when a span has no startTimeUnixNano', async () => {
    // Preserves the #102 fallback: with no nano start there is nothing better than
    // ingest time, so both the window and the reported timestamp degrade to the old
    // behavior rather than collapsing to 0. (Passes in RED by design.)
    const now = Date.now();
    const noNano = errSpan('no-nano', 0, now - 60_000);
    noNano.data.startTimeUnixNano = undefined;

    const { fetchImpl } = makeFetch([noNano]);
    const { errors } = await getErrors(new SidecarClient({ fetchImpl }), { withinMinutes: 5 });
    expect(ids(errors)).toEqual(['no-nano']);
    expect(errors[0].timestamp).toBe(now - 60_000);
  });

  it('leaves results untouched when withinMinutes is omitted', async () => {
    const { fetchImpl } = makeFetch([errSpan('ancient', 10_000, 20_000)]);
    const { errors } = await getErrors(new SidecarClient({ fetchImpl }));
    expect(ids(errors)).toEqual(['ancient']);
  });
});
