import { describe, expect, it } from 'vitest';
import { SidecarClient } from '../client';
import { buildSpanTree, getErrors, getTrace, listRecentTraces, searchLogs } from '../tools';
import type { SidecarEvent, SpanEvent } from '../types';
import { makeFetch, TRACE_ERR, TRACE_OK, withPinnedClock } from './fixtures';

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

describe('list_recent_traces withinMinutes axis (#104)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /** A root span for `traceId` that STARTED at `startMs` and was INGESTED at `ingestMs`. */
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
        endTimeUnixNano: nano(ingestMs),
        serviceName: 'web',
        status: { code: 'OK' },
        statusCode: 200,
        attributes: { 'http.route': '/api/scenarios/profile', 'http.method': 'GET' },
      },
    };
  }

  it('excludes a trace that STARTED before the window but was ingested inside it', async () => {
    // The exact false positive the ingest-axis filter lets through: a slow request
    // that began 9 minutes ago and only ended (and therefore flushed) 1 minute ago.
    // `withinMinutes: 5` promises "traces started within the last 5 minutes", so
    // this one must NOT appear — its start is outside the window.
    const now = Date.now();
    const slowOldRequest = rootSpan('trace-slow-old', now - 9 * 60_000, now - 60_000);
    const freshRequest = rootSpan('trace-fresh', now - 60_000, now - 30_000);

    const { fetchImpl } = makeFetch([slowOldRequest, freshRequest]);
    const { traces } = await listRecentTraces(new SidecarClient({ fetchImpl }), {
      withinMinutes: 5,
    });
    expect(traces.map((t) => t.traceId)).toEqual(['trace-fresh']);
  });

  /** A CHILD span of `traceId`'s root, started at `startMs` and ingested at `ingestMs`. */
  function childSpan(traceId: string, startMs: number, ingestMs: number): SidecarEvent {
    const s = rootSpan(traceId, startMs, ingestMs) as SpanEvent;
    s.data.spanId = `${traceId}-child`;
    s.data.parentSpanId = `${traceId}-root`;
    s.data.name = 'db.query';
    s.data.kind = 'CLIENT';
    return s;
  }

  it('drops the WHOLE trace when the root started outside the window, children included', async () => {
    // Guards the granularity of the window: it applies per TRACE (on the root span's
    // start), not per span. A 9-minute request with a DB call 4 minutes ago is one
    // out-of-window trace, so `withinMinutes: 5` must return nothing.
    //
    // This is what stops anyone "simplifying" the filter into the per-event
    // withinWindow() the other tools use. That would keep the in-window child, whose
    // parent is now absent, so it would be promoted to a root of its own — reporting
    // a phantom trace that looks 4 minutes old with spanCount 1 and rootName
    // 'db.query'. Exactly the over-inclusion #104 exists to remove.
    const now = Date.now();
    const root = rootSpan('trace-slow', now - 9 * 60_000, now - 60_000);
    const child = childSpan('trace-slow', now - 4 * 60_000, now - 60_000);

    const { fetchImpl } = makeFetch([root, child]);
    const { traces } = await listRecentTraces(new SidecarClient({ fetchImpl }), {
      withinMinutes: 5,
    });
    expect(traces).toEqual([]);
  });

  it('keeps a trace whose root is in the window together with all of its spans', async () => {
    // The mirror of the above: windowing per trace must not shrink an in-window
    // trace's span list either, so spanCount stays truthful.
    const now = Date.now();
    const root = rootSpan('trace-fast', now - 2 * 60_000, now - 60_000);
    const child = childSpan('trace-fast', now - 90_000, now - 60_000);

    const { fetchImpl } = makeFetch([root, child]);
    const { traces } = await listRecentTraces(new SidecarClient({ fetchImpl }), {
      withinMinutes: 5,
    });
    expect(traces.map((t) => t.traceId)).toEqual(['trace-fast']);
    expect(traces[0].spanCount).toBe(2);
    expect(traces[0].rootName).toBe('GET /api/scenarios/profile');
  });

  it('keeps a trace whose span start is inside the window', async () => {
    const now = Date.now();
    const inWindow = rootSpan('trace-in', now - 2 * 60_000, now - 60_000);

    const { fetchImpl } = makeFetch([inWindow]);
    const { traces } = await listRecentTraces(new SidecarClient({ fetchImpl }), {
      withinMinutes: 5,
    });
    expect(traces.map((t) => t.traceId)).toEqual(['trace-in']);
  });

  it('does NOT widen the sidecar query — ingest >= span start, so no margin is needed', async () => {
    // The #104 decision, pinned as a test. A span is always ingested at or after it
    // started, so an ingest-axis `since` already returns a SUPERSET of the traces a
    // span-start window wants: filtering the superset client-side is exact and costs
    // zero extra bytes. If someone later adds an over-fetch margin "to be safe", this
    // fails and they have to justify the bandwidth.
    await withPinnedClock(async (now) => {
      const { fetchImpl, calls } = makeFetch([rootSpan('t', now - 60_000, now - 30_000)]);
      await listRecentTraces(new SidecarClient({ fetchImpl }), { withinMinutes: 5 });

      const sent = calls.map((u) => new URL(u)).find((u) => u.pathname === '/api/events');
      if (!sent) throw new Error('expected an /api/events call');
      const since = Number(sent.searchParams.get('since'));
      // EXACTLY the requested window, not the window plus a flush-interval margin.
      // The clock is pinned, so this is an equality, not a tolerance: a margin of
      // even 1ms moves `since` earlier and fails here. See `withPinnedClock`.
      expect(now - since).toBe(5 * 60_000);
    });
  });

  it('falls back to the ingest timestamp when a span has no startTimeUnixNano', async () => {
    // Preserves the #102 fallback: with no nano start there is nothing better than
    // ingest time, so the window degrades to the old behavior rather than dropping
    // the trace. (Passes before the fix too — that is the point.)
    const now = Date.now();
    const noNano = rootSpan('trace-no-nano', 0, now - 60_000);
    noNano.data.startTimeUnixNano = undefined;

    const { fetchImpl } = makeFetch([noNano]);
    const { traces } = await listRecentTraces(new SidecarClient({ fetchImpl }), {
      withinMinutes: 5,
    });
    expect(traces.map((t) => t.traceId)).toEqual(['trace-no-nano']);
  });

  it('leaves results untouched when withinMinutes is omitted', async () => {
    const ancient = rootSpan('trace-ancient', 10_000, 20_000);
    const { fetchImpl } = makeFetch([ancient]);
    const { traces } = await listRecentTraces(new SidecarClient({ fetchImpl }));
    expect(traces.map((t) => t.traceId)).toEqual(['trace-ancient']);
  });
});

describe('buildSpanTree sibling ordering (#103)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /**
   * A span that STARTED at `startMs` but was INGESTED at `ingestMs`. Every span of
   * one trace normally flushes in a single export batch, so they all share one
   * ingest timestamp — which is why sibling order currently tie-breaks on nothing.
   */
  function span(
    spanId: string,
    parentSpanId: string | undefined,
    startMs: number,
    ingestMs: number,
  ): SpanEvent {
    return {
      type: 'span',
      timestamp: ingestMs,
      data: {
        traceId: 'trace-1',
        spanId,
        parentSpanId,
        name: spanId,
        kind: parentSpanId ? 'CLIENT' : 'SERVER',
        startTimeUnixNano: nano(startMs),
        endTimeUnixNano: nano(startMs + 5),
        serviceName: 'web',
        attributes: {},
      },
    };
  }

  const BATCH = 90_000;
  const names = (nodes: { name?: string }[]) => nodes.map((n) => n.name);

  it('orders same-batch siblings by span start, not by array order', async () => {
    // All three flushed together, so every span carries the SAME ingest timestamp.
    // Sorting on ingest is a no-op and stable sort leaves the input order — which
    // here is the exact reverse of the truth.
    const root = span('root', undefined, 10_000, BATCH);
    const third = span('third', 'root', 10_300, BATCH);
    const first = span('first', 'root', 10_100, BATCH);
    const second = span('second', 'root', 10_200, BATCH);

    const tree = buildSpanTree([root, third, first, second]);
    expect(names(tree[0].children)).toEqual(['first', 'second', 'third']);
  });

  it('reports a node startTime as the span start, not the ingest timestamp', async () => {
    const root = span('root', undefined, 10_000, BATCH);
    const child = span('child', 'root', 10_100, BATCH);

    const tree = buildSpanTree([root, child]);
    expect(tree[0].startTime).toBe(10_000);
    expect(tree[0].children[0].startTime).toBe(10_100);
  });

  it('keeps genuinely simultaneous siblings STABLE across repeated calls', async () => {
    // Two siblings that really did start at the same instant (concurrent fan-out).
    // Sibling order is how a reader infers sequential-vs-concurrent execution, so it
    // must not shuffle between calls just because the sidecar returned the events in
    // a different order.
    const root = span('root', undefined, 10_000, BATCH);
    const a = span('alpha', 'root', 10_100, BATCH);
    const b = span('beta', 'root', 10_100, BATCH);

    const forward = buildSpanTree([root, a, b]);
    const reversed = buildSpanTree([root, b, a]);
    expect(names(forward[0].children)).toEqual(['alpha', 'beta']);
    expect(names(reversed[0].children)).toEqual(names(forward[0].children));

    // And repeated calls on the same input never drift.
    const again = buildSpanTree([root, a, b]);
    expect(names(again[0].children)).toEqual(names(forward[0].children));
  });

  it('orders ROOTS by span start too, with the same deterministic tiebreak', async () => {
    // Spans whose parent was not captured are all treated as roots.
    const later = span('later', 'upstream-not-captured', 10_400, BATCH);
    const earlier = span('earlier', 'upstream-not-captured', 10_200, BATCH);
    const tied = span('aaa-tied', 'upstream-not-captured', 10_200, BATCH);

    const tree = buildSpanTree([later, earlier, tied]);
    expect(names(tree)).toEqual(['aaa-tied', 'earlier', 'later']);
  });

  it('orders nested grandchildren too, not just the top level', async () => {
    const root = span('root', undefined, 10_000, BATCH);
    const mid = span('mid', 'root', 10_100, BATCH);
    const lateGrandchild = span('grand-late', 'mid', 10_300, BATCH);
    const earlyGrandchild = span('grand-early', 'mid', 10_150, BATCH);

    const tree = buildSpanTree([root, mid, lateGrandchild, earlyGrandchild]);
    expect(names(tree[0].children[0].children)).toEqual(['grand-early', 'grand-late']);
  });

  it('falls back to the ingest timestamp for a span with no startTimeUnixNano', async () => {
    // Same #102 fallback contract: no nano start → degrade to ingest time rather
    // than collapsing to 0 and jumping to the front. (Passes before the fix too.)
    const root = span('root', undefined, 10_000, BATCH);
    const withNano = span('has-nano', 'root', 10_100, BATCH);
    const noNano = span('no-nano', 'root', 0, BATCH + 5_000);
    noNano.data.startTimeUnixNano = undefined;

    const tree = buildSpanTree([root, noNano, withNano]);
    expect(names(tree[0].children)).toEqual(['has-nano', 'no-nano']);
    expect(tree[0].children[1].startTime).toBe(BATCH + 5_000);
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

describe('search_logs includeSpans time axis (#110)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /** A span that STARTED at `startMs` but was INGESTED at `ingestMs` (batch flush). */
  function batchedSpan(name: string, startMs: number, ingestMs: number): SidecarEvent {
    return {
      type: 'span',
      timestamp: ingestMs,
      data: {
        traceId: 'trace-mixed',
        spanId: `span-${name}`,
        name,
        kind: 'SERVER',
        startTimeUnixNano: nano(startMs),
        endTimeUnixNano: nano(ingestMs),
        serviceName: 'web',
        status: { code: 'OK' },
        attributes: {},
      },
    };
  }

  function emittedLog(message: string, atMs: number): SidecarEvent {
    return {
      type: 'log',
      timestamp: atMs,
      data: { level: 'info', message, serviceName: 'web', attributes: {} },
    };
  }

  it('orders a mixed log+span set by when things HAPPENED, not by ingest', async () => {
    // The two axes are made to disagree, which is the only way to tell them apart:
    // the request STARTED first (10s) but flushed last (90s), while the log was
    // emitted in between (50s) and carries its own emit time.
    //
    // Read as a timeline, "newest first" must be log-then-span. Sorting the mixed
    // set on raw `timestamp` puts the span first — it compares the span's INGEST
    // stamp against the log's EMIT stamp, which are different clocks.
    const span = batchedSpan('GET /api/slow', 10_000, 90_000);
    const log = emittedLog('handled request', 50_000);

    const { fetchImpl } = makeFetch([span, log]);
    const { results } = await searchLogs(new SidecarClient({ fetchImpl }), {
      includeSpans: true,
    });

    expect(results.map((r) => r.data.message ?? r.data.name)).toEqual([
      'handled request',
      'GET /api/slow',
    ]);
  });

  it('breaks same-instant ties deterministically rather than echoing sidecar order', async () => {
    // A whole export batch normally shares one instant, so without an intrinsic
    // tiebreak the comparator returns 0 for every pair and the result is just
    // whatever order the sidecar happened to return — two reads of the same data
    // could disagree. Same events, two arrival orders, one answer.
    const a = batchedSpan('alpha', 10_000, 90_000);
    const b = batchedSpan('bravo', 10_000, 90_000);

    const forward = await searchLogs(
      new SidecarClient({ fetchImpl: makeFetch([a, b]).fetchImpl }),
      {
        includeSpans: true,
      },
    );
    const reversed = await searchLogs(
      new SidecarClient({ fetchImpl: makeFetch([b, a]).fetchImpl }),
      { includeSpans: true },
    );

    expect(forward.results.map((r) => r.data.name)).toEqual(
      reversed.results.map((r) => r.data.name),
    );
  });

  it('still orders a logs-only search by emit time (the path that was already correct)', async () => {
    // #110's scope correction: only the includeSpans path was wrong. Logs carry
    // their own emit time, so the default path must be unchanged by the fix.
    const older = emittedLog('older', 10_000);
    const newer = emittedLog('newer', 50_000);

    const { fetchImpl } = makeFetch([older, newer]);
    const { results } = await searchLogs(new SidecarClient({ fetchImpl }), {});
    expect(results.map((r) => r.data.message)).toEqual(['newer', 'older']);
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
    await withPinnedClock(async (now) => {
      const { fetchImpl, calls } = makeFetch([errSpan('e', now - 60_000, now - 30_000)]);
      await getErrors(new SidecarClient({ fetchImpl }), { withinMinutes: 5 });

      const sent = calls.map((u) => new URL(u)).find((u) => u.pathname === '/api/events');
      if (!sent) throw new Error('expected an /api/events call');
      const since = Number(sent.searchParams.get('since'));
      // Exact, not tolerant — the clock is pinned. See `withPinnedClock`.
      expect(now - since).toBe(5 * 60_000);
    });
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
