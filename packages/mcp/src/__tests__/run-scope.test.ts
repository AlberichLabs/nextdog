import { describe, expect, it } from 'vitest';
import { SidecarClient } from '../client';
import { beginRun, getRun, RUN_ATTR, RUN_HEADER } from '../tools';
import type { SidecarEvent } from '../types';
import { makeFetch } from './fixtures';

/** A span stamped with a run label via the captured `x-nextdog-run` request header. */
function stamped(
  spanId: string,
  timestamp: number,
  label: string,
  extra: Record<string, unknown> = {},
): SidecarEvent {
  return {
    type: 'span',
    timestamp,
    data: {
      traceId: spanId,
      spanId,
      name: 'POST /api/checkout',
      kind: 'SERVER',
      serviceName: 'web',
      status: { code: 'OK' },
      statusCode: 200,
      attributes: { 'http.route': '/api/checkout', [RUN_ATTR]: label, ...extra },
    },
  };
}

function unstamped(spanId: string, timestamp: number): SidecarEvent {
  return {
    type: 'span',
    timestamp,
    data: {
      traceId: spanId,
      spanId,
      name: 'GET /api/other',
      kind: 'SERVER',
      serviceName: 'web',
      status: { code: 'OK' },
      statusCode: 200,
      attributes: { 'http.route': '/api/other' },
    },
  };
}

function client(events: SidecarEvent[]) {
  return new SidecarClient({ fetchImpl: makeFetch(events).fetchImpl });
}

describe('begin_run (#91)', () => {
  it('returns a handle with the label and the header to stamp replays with', async () => {
    const run = await beginRun({ label: 'my-repro' });
    expect(run.label).toBe('my-repro');
    expect(run.header).toEqual({ [RUN_HEADER]: 'my-repro' });
    expect(typeof run.startedAt).toBe('number');
  });

  it('generates a collision-resistant label when none is supplied', async () => {
    const a = await beginRun();
    const b = await beginRun();
    expect(a.label).not.toBe(b.label);
    expect(a.header[RUN_HEADER]).toBe(a.label);
  });
});

describe('get_run (#91)', () => {
  // Two overlapping runs, interleaved in time, plus unrelated unstamped traffic.
  const events = [
    stamped('a1', 1000, 'run-a'),
    stamped('b1', 1010, 'run-b'),
    unstamped('x1', 1020),
    stamped('a2', 1030, 'run-a'),
    stamped('b2', 1040, 'run-b'),
  ];

  it('scopes events to a single labeled run', async () => {
    const res = await getRun(client(events), { label: 'run-a' });
    expect(res.events.map((e) => e.data.spanId).sort()).toEqual(['a1', 'a2']);
    expect(res.count).toBe(2);
  });

  it('two overlapping runs do not bleed into each other', async () => {
    const a = await getRun(client(events), { label: 'run-a' });
    const b = await getRun(client(events), { label: 'run-b' });
    expect(a.events.every((e) => e.data.attributes[RUN_ATTR] === 'run-a')).toBe(true);
    expect(b.events.every((e) => e.data.attributes[RUN_ATTR] === 'run-b')).toBe(true);
    expect(a.events.map((e) => e.data.spanId)).not.toContain('b1');
  });

  it('matches the label exactly — a prefix does not bleed (run-1 vs run-12)', async () => {
    const res = await getRun(
      client([stamped('p1', 1, 'run-1'), stamped('p2', 2, 'run-12')]),
      { label: 'run-1' },
    );
    expect(res.events.map((e) => e.data.spanId)).toEqual(['p1']);
  });

  it('falls back gracefully to an empty run when nothing was stamped (no crash)', async () => {
    const res = await getRun(client([unstamped('x1', 1)]), { label: 'never-stamped' });
    expect(res.events).toEqual([]);
    expect(res.count).toBe(0);
  });

  it('inherits #60 redaction — a credential on a run event never egresses', async () => {
    const res = await getRun(
      client([stamped('a1', 1, 'run-a', { 'http.request.header.authorization': 'Bearer leak-me' })]),
      { label: 'run-a' },
    );
    expect(res.count).toBe(1);
    expect(JSON.stringify(res)).not.toContain('leak-me');
  });
});

describe('get_run ordering (#107)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /** A run-stamped span that STARTED at `startMs` and was INGESTED at `ingestMs`. */
  function runSpan(spanId: string, startMs: number, ingestMs: number, label = 'run-a'): SidecarEvent {
    return {
      type: 'span',
      timestamp: ingestMs,
      data: {
        traceId: 'trace-run',
        spanId,
        name: 'POST /api/checkout',
        kind: 'SERVER',
        startTimeUnixNano: nano(startMs),
        endTimeUnixNano: nano(startMs + 10),
        serviceName: 'web',
        status: { code: 'OK' },
        statusCode: 200,
        attributes: { 'http.route': '/api/checkout', [RUN_ATTR]: label },
      },
    };
  }

  /** A run-stamped LOG. Logs carry their own emit timestamp and are already correct. */
  function runLog(message: string, emitMs: number, label = 'run-a'): SidecarEvent {
    return {
      type: 'log',
      timestamp: emitMs,
      data: {
        traceId: 'trace-run',
        spanId: 'log-span',
        level: 'info',
        message,
        serviceName: 'web',
        attributes: { [RUN_ATTR]: label },
      },
    };
  }

  const labels = (events: SidecarEvent[]) =>
    events.map((e) => (e.type === 'log' ? e.data.message : e.data.spanId));

  // A run's events almost always flush in ONE export batch, so every span shares a
  // single ingest timestamp — the sort tie-breaks on nothing and falls back to
  // whatever order the sidecar returned.
  const BATCH = 90_000;

  it('orders same-batch run events by span start, not by array order', async () => {
    const events = [
      runSpan('third', 10_300, BATCH),
      runSpan('first', 10_100, BATCH),
      runSpan('second', 10_200, BATCH),
    ];
    const res = await getRun(client(events), { label: 'run-a' });
    // Newest first, by when the request actually started.
    expect(labels(res.events)).toEqual(['third', 'second', 'first']);
  });

  it('interleaves logs and spans on the SAME "when it happened" axis', async () => {
    // Mixed run: logs carry their own emit timestamp (already correct, not part of
    // this defect family); spans must be placed by their start, not by the batch
    // flush. Reading them on one axis is the whole point of a run view.
    const events = [
      runSpan('span-late', 10_400, BATCH),
      runLog('log-early', 10_050),
      runSpan('span-early', 10_100, BATCH),
      runLog('log-late', 10_300),
    ];
    const res = await getRun(client(events), { label: 'run-a' });
    expect(labels(res.events)).toEqual(['span-late', 'log-late', 'span-early', 'log-early']);
  });

  it('does not assume every run event has startTimeUnixNano', async () => {
    // A log has no span start at all, and a span may have no usable nano start.
    // Neither may collapse to 0 and jump to the end of a newest-first list.
    const noNano = runSpan('no-nano', 0, 10_250);
    noNano.data.startTimeUnixNano = undefined;
    const events = [runSpan('has-nano', 10_100, BATCH), noNano, runLog('a-log', 10_400)];

    const res = await getRun(client(events), { label: 'run-a' });
    expect(labels(res.events)).toEqual(['a-log', 'no-nano', 'has-nano']);
  });

  it('keeps genuinely simultaneous events STABLE across repeated calls', async () => {
    // Two spans that really did start in the same millisecond (concurrent fan-out).
    // Run scoping exists precisely to be reliable when recency ordering is not, so
    // its order must not shuffle between two reads of the same run.
    const a = runSpan('alpha', 10_100, BATCH);
    const b = runSpan('beta', 10_100, BATCH);

    const forward = await getRun(client([a, b]), { label: 'run-a' });
    const reversed = await getRun(client([b, a]), { label: 'run-a' });
    const again = await getRun(client([a, b]), { label: 'run-a' });

    expect(labels(forward.events)).toEqual(['alpha', 'beta']);
    expect(labels(reversed.events)).toEqual(labels(forward.events));
    expect(labels(again.events)).toEqual(labels(forward.events));
  });
});
