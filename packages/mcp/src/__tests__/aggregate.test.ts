import { describe, expect, it, vi } from 'vitest';
import { SidecarClient, SidecarUnavailableError } from '../client';
import { aggregate, assertTelemetry } from '../tools';
import type { SidecarEvent } from '../types';
import { makeFetch, withPinnedClock } from './fixtures';

function span(over: Partial<SidecarEvent['data']> & { timestamp?: number } = {}): SidecarEvent {
  const { timestamp = 1000, ...data } = over;
  return {
    type: 'span',
    timestamp,
    data: { name: 'GET /', kind: 'SERVER', serviceName: 'web', attributes: {}, ...data },
  };
}

/** Two ERROR spans on /checkout, one ERROR on /login, one OK on /home. */
const FIXTURE: SidecarEvent[] = [
  span({
    timestamp: 1000,
    attributes: { 'http.route': '/checkout', 'http.status_code': 500 },
    status: { code: 'ERROR' },
  }),
  span({
    timestamp: 1100,
    attributes: { 'http.route': '/checkout', 'http.status_code': 500 },
    status: { code: 'ERROR' },
  }),
  span({
    timestamp: 1200,
    attributes: { 'http.route': '/login', 'http.status_code': 503 },
    status: { code: 'ERROR' },
  }),
  span({
    timestamp: 1300,
    attributes: { 'http.route': '/home', 'http.status_code': 200 },
    status: { code: 'OK' },
  }),
];

function client(events = FIXTURE) {
  return new SidecarClient({ fetchImpl: makeFetch(events).fetchImpl });
}

describe('aggregate', () => {
  it('groups error counts by route', async () => {
    const { groups } = await aggregate(client(), { groupBy: 'route', filter: 'status:ERROR' });
    const byKey = Object.fromEntries(groups.map((g) => [g.key, g.count]));
    expect(byKey['/checkout']).toBe(2);
    expect(byKey['/login']).toBe(1);
    expect(byKey['/home']).toBeUndefined();
  });

  it('groups all events (no filter) by status code', async () => {
    const { groups } = await aggregate(client(), { groupBy: 'statusCode' });
    const byKey = Object.fromEntries(groups.map((g) => [g.key, g.count]));
    expect(byKey['500']).toBe(2);
    expect(byKey['503']).toBe(1);
    expect(byKey['200']).toBe(1);
  });

  it('unknown groupBy field buckets everything under "(none)", not a crash', async () => {
    const { groups } = await aggregate(client(), { groupBy: 'nope_not_a_field' });
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('(none)');
    expect(groups[0].count).toBe(4);
  });

  it('withinMinutes maps to a since window', async () => {
    const now = Date.now();
    const recent = [
      span({ timestamp: now - 60_000, attributes: { 'http.route': '/fresh' } }),
      span({ timestamp: now - 10 * 60_000, attributes: { 'http.route': '/stale' } }),
    ];
    const { groups } = await aggregate(client(recent), { groupBy: 'route', withinMinutes: 5 });
    const keys = groups.map((g) => g.key);
    expect(keys).toContain('/fresh');
    expect(keys).not.toContain('/stale');
  });

  it('sidecar-down surfaces SidecarUnavailableError', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    await expect(
      aggregate(new SidecarClient({ fetchImpl }), { groupBy: 'route' }),
    ).rejects.toBeInstanceOf(SidecarUnavailableError);
  });
});

describe('assert', () => {
  it('exists: true passes when a match is present and returns a sample', async () => {
    const res = await assertTelemetry(client(), {
      filter: 'route:/checkout status:ERROR',
      expect: { exists: true },
    });
    expect(res.pass).toBe(true);
    expect(res.actual).toBe(2);
    expect(res.sample).toBeDefined();
  });

  it('count matches the exact number', async () => {
    const res = await assertTelemetry(client(), {
      filter: 'route:/checkout status:ERROR',
      expect: { count: 2 },
    });
    expect(res.pass).toBe(true);
    expect(res.actual).toBe(2);
  });

  it('min / max bounds evaluate correctly', async () => {
    const min = await assertTelemetry(client(), { filter: 'status:ERROR', expect: { min: 3 } });
    expect(min.pass).toBe(true); // 3 errors >= 3
    const max = await assertTelemetry(client(), { filter: 'status:ERROR', expect: { max: 2 } });
    expect(max.pass).toBe(false); // 3 errors is not <= 2
  });

  it('fix-check: assert red, then (fixed telemetry) assert green', async () => {
    // Red: the 500s on /checkout are present.
    const red = await assertTelemetry(client(), {
      filter: 'route:/checkout status:ERROR',
      expect: { exists: false },
    });
    expect(red.pass).toBe(false);
    expect(red.actual).toBe(2);

    // Green: after the fix, telemetry no longer has /checkout errors.
    const fixed = FIXTURE.filter((e) => e.data.attributes['http.route'] !== '/checkout');
    const green = await assertTelemetry(client(fixed), {
      filter: 'route:/checkout status:ERROR',
      expect: { exists: false },
    });
    expect(green.pass).toBe(true);
    expect(green.actual).toBe(0);
  });

  it('the returned sample is redacted (reads via loadEvents, #60)', async () => {
    const secret = span({
      timestamp: 2000,
      status: { code: 'ERROR' },
      attributes: { 'http.route': '/checkout', 'http.request.header.authorization': 'Bearer leak' },
    });
    const res = await assertTelemetry(client([secret]), {
      filter: 'route:/checkout',
      expect: { exists: true },
    });
    expect(res.sample).toBeDefined();
    expect(res.sample?.data.attributes['http.request.header.authorization']).toBeUndefined();
  });

  it('sidecar-down surfaces SidecarUnavailableError', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    await expect(
      assertTelemetry(new SidecarClient({ fetchImpl }), {
        filter: 'status:ERROR',
        expect: { exists: true },
      }),
    ).rejects.toBeInstanceOf(SidecarUnavailableError);
  });
});

/**
 * #108 — `withinMinutes` on `aggregate` and `assert` means "when the thing
 * HAPPENED", resolved per event type: span start for spans, emit time for logs.
 * (Contract decision (a), answered by Christopher on the issue 2026-07-24.)
 */
describe('aggregate + assert withinMinutes axis (#108)', () => {
  function nano(ms: number): string {
    return `${BigInt(ms) * 1_000_000n}n`;
  }

  /** A span that STARTED at `startMs` and was INGESTED at `ingestMs`. */
  function timedSpan(route: string, startMs: number, ingestMs: number): SidecarEvent {
    return {
      type: 'span',
      timestamp: ingestMs,
      data: {
        traceId: `trace-${route}`,
        spanId: `span-${route}`,
        name: `GET ${route}`,
        kind: 'SERVER',
        startTimeUnixNano: nano(startMs),
        endTimeUnixNano: nano(ingestMs),
        serviceName: 'web',
        status: { code: 'ERROR' },
        statusCode: 500,
        attributes: { 'http.route': route, 'http.status_code': 500 },
      },
    };
  }

  /** A log, which carries its own emit timestamp (already correct). */
  function timedLog(route: string, emitMs: number): SidecarEvent {
    return {
      type: 'log',
      timestamp: emitMs,
      data: {
        traceId: `trace-${route}`,
        level: 'error',
        message: `failed ${route}`,
        serviceName: 'web',
        attributes: { 'http.route': route },
      },
    };
  }

  describe('aggregate', () => {
    it('excludes a span that STARTED outside the window but was ingested inside it', async () => {
      const now = Date.now();
      const events = [
        timedSpan('/slow-old', now - 9 * 60_000, now - 60_000),
        timedSpan('/fresh', now - 60_000, now - 30_000),
      ];
      const { groups } = await aggregate(client(events), { groupBy: 'route', withinMinutes: 5 });
      const keys = groups.map((g) => g.key);
      expect(keys).toContain('/fresh');
      expect(keys).not.toContain('/slow-old');
    });

    it('keeps logs on their own emit timestamp — they are already correct', async () => {
      const now = Date.now();
      const events = [timedLog('/logged', now - 2 * 60_000), timedLog('/stale', now - 20 * 60_000)];
      const { groups } = await aggregate(client(events), { groupBy: 'route', withinMinutes: 5 });
      const keys = groups.map((g) => g.key);
      expect(keys).toEqual(['/logged']);
    });

    it('does NOT widen the sidecar query — ingest >= span start, so no margin is needed', async () => {
      await withPinnedClock(async (now) => {
        const { fetchImpl, calls } = makeFetch([timedSpan('/r', now - 60_000, now - 30_000)]);
        await aggregate(new SidecarClient({ fetchImpl }), { groupBy: 'route', withinMinutes: 5 });

        const sent = calls.map((u) => new URL(u)).find((u) => u.pathname === '/api/events');
        if (!sent) throw new Error('expected an /api/events call');
        const since = Number(sent.searchParams.get('since'));
        // Exact, not tolerant — the clock is pinned. See `withPinnedClock`.
        expect(now - since).toBe(5 * 60_000);
      });
    });

    it('a span straddling the window boundary is out while its log inside it is in', async () => {
      // The documented consequence of contract (a) for a MIXED query: a request that
      // began 9 minutes ago and logged 2 minutes ago is outside a 5-minute window but
      // its log is inside one. Both statements are individually true under "when the
      // thing happened" — pinned here so the behavior is a decision, not a surprise.
      const now = Date.now();
      const events = [
        timedSpan('/straddler', now - 9 * 60_000, now - 60_000),
        timedLog('/straddler-log', now - 2 * 60_000),
      ];
      const { groups } = await aggregate(client(events), { groupBy: 'route', withinMinutes: 5 });
      expect(groups.map((g) => g.key)).toEqual(['/straddler-log']);
    });
  });

  describe('assert', () => {
    it('does not let a stale slow span flip a pass into a fail (the verify verb)', async () => {
      // The sharp case: an agent has fixed the bug and asks "no 500s on /checkout in
      // the last 5 minutes?". A pre-fix request that STARTED 9 minutes ago but only
      // flushed 1 minute ago is inside the ingest window and outside the real one, so
      // the ingest axis reports the fix as failed when it worked.
      const now = Date.now();
      const stalePreFix = timedSpan('/checkout', now - 9 * 60_000, now - 60_000);

      const res = await assertTelemetry(client([stalePreFix]), {
        filter: 'route:/checkout statusCode:500',
        expect: { exists: false },
        withinMinutes: 5,
      });
      expect(res.pass).toBe(true);
      expect(res.actual).toBe(0);
    });

    it('does not let a stale slow span hide a real failure either', async () => {
      // The mirror image, so the fix cannot be "just exclude more": a 500 that really
      // did start inside the window must still be counted.
      const now = Date.now();
      const res = await assertTelemetry(client([timedSpan('/checkout', now - 60_000, now - 30_000)]), {
        filter: 'route:/checkout statusCode:500',
        expect: { min: 1 },
        withinMinutes: 5,
      });
      expect(res.pass).toBe(true);
      expect(res.actual).toBe(1);
    });

    it('returns the most recently STARTED match as the sample, not the last ingested', async () => {
      // Same-batch flush, so ingest ties and the sample is whichever the sidecar
      // returned first. The sample is what the agent inspects to explain the failure.
      const BATCH = 90_000;
      const events = [
        timedSpan('/older', 10_000, BATCH),
        timedSpan('/newer', 10_500, BATCH),
      ];
      const res = await assertTelemetry(client(events), {
        filter: 'statusCode:500',
        expect: { min: 1 },
      });
      expect(res.sample?.data.attributes['http.route']).toBe('/newer');
    });

    it('falls back to the ingest timestamp when a span has no startTimeUnixNano', async () => {
      // Preserves the #102 fallback rather than dropping the span from the window.
      // (Passes in RED by design.)
      const now = Date.now();
      const noNano = timedSpan('/checkout', 0, now - 60_000);
      noNano.data.startTimeUnixNano = undefined;

      const res = await assertTelemetry(client([noNano]), {
        filter: 'route:/checkout statusCode:500',
        expect: { min: 1 },
        withinMinutes: 5,
      });
      expect(res.pass).toBe(true);
      expect(res.actual).toBe(1);
    });
  });
});
