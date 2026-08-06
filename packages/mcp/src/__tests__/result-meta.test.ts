import { describe, expect, it } from 'vitest';
import { SidecarClient } from '../client';
import {
  aggregate,
  assertTelemetry,
  describeTelemetry,
  eventsSince,
  getErrors,
  getRun,
  getTrace,
  listRecentTraces,
  searchLogs,
} from '../tools';
import { ALL_EVENTS, makeFetch } from './fixtures';

/**
 * #113 — AN ERROR MUST BE DISTINGUISHABLE FROM AN EMPTY RESULT.
 *
 * "Empty" means *I looked and there was nothing* — a real finding. An error means
 * *I could not look*. Collapsing the two is the defect: a human sees a blank
 * dashboard and gets suspicious, but for an agent an empty result set is a
 * legitimate answer, so it reports a false negative with confidence and moves on.
 *
 * A hard failure already throws and surfaces as an MCP tool error. The gap this
 * covers is the WEAKER, more dangerous case: the sidecar answers successfully, but
 * the answer is empty for a structural reason rather than a factual one — nothing
 * was ever captured, the window predates the sidecar's own start, or the run label
 * was never stamped onto anything. Those are indistinguishable from a real negative
 * unless the result says so.
 *
 * So every event-reading tool carries `meta`, and the discriminator is
 * `meta.notices`: an empty result with NO notices is a trustworthy negative; an
 * empty result WITH notices is not a finding at all.
 */

function clientWith(events = ALL_EVENTS, opts?: { uptimeSec?: number }) {
  return new SidecarClient({ fetchImpl: makeFetch(events, opts).fetchImpl });
}

describe('#113 every event-reading tool reports what it actually looked at', () => {
  it('reports eventsScanned so an empty answer can be judged', async () => {
    const res = await searchLogs(clientWith(), { filter: 'level:error' });
    expect(res.meta.eventsScanned).toBeGreaterThan(0);
  });

  // The point of the type change: a tool cannot return a result without provenance.
  it.each([
    ['list_recent_traces', () => listRecentTraces(clientWith())],
    ['get_trace', () => getTrace(clientWith(), { traceId: 'trace-ok-0001' })],
    ['search_logs', () => searchLogs(clientWith())],
    ['get_errors', () => getErrors(clientWith())],
    ['events_since', () => eventsSince(clientWith())],
    ['aggregate', () => aggregate(clientWith(), { groupBy: 'route' })],
    ['assert', () => assertTelemetry(clientWith(), { filter: '', expect: { min: 1 } })],
    ['describe_telemetry', () => describeTelemetry(clientWith())],
    ['get_run', () => getRun(clientWith(), { label: 'nope' })],
  ])('%s carries meta.notices and meta.eventsScanned', async (_name, call) => {
    const res = (await call()) as { meta: { eventsScanned: number; notices: unknown[] } };
    expect(res.meta).toBeDefined();
    expect(Array.isArray(res.meta.notices)).toBe(true);
    expect(typeof res.meta.eventsScanned).toBe('number');
  });
});

describe('#113 an empty result caused by NO CAPTURE is flagged', () => {
  it('flags an empty result when the sidecar holds no telemetry at all', async () => {
    const res = await searchLogs(clientWith([]), { filter: 'level:error' });
    expect(res.results).toHaveLength(0);
    expect(res.meta.eventsScanned).toBe(0);
    expect(res.meta.notices.map((n) => n.code)).toContain('no_data_in_window');
  });

  it('explains in prose that the empty result is not a finding', async () => {
    const res = await assertTelemetry(clientWith([]), {
      filter: 'actor.id:*',
      expect: { exists: false },
    });
    const notice = res.meta.notices.find((n) => n.code === 'no_data_in_window');
    expect(notice?.message).toMatch(/not|no telemetry|nothing was captured/i);
  });

  // The other half, and the one that keeps the signal worth reading: a genuine
  // negative must come back CLEAN. If every empty answer were flagged, the flag
  // would carry no information and an agent would learn to ignore it.
  it('does NOT flag a genuine negative — data was present, the filter matched none', async () => {
    const res = await searchLogs(clientWith(), { filter: 'level:nonexistent-level' });
    expect(res.results).toHaveLength(0);
    expect(res.meta.eventsScanned).toBeGreaterThan(0);
    expect(res.meta.notices).toHaveLength(0);
  });
});

describe('#113 an empty result caused by a SIDECAR RESTART is flagged', () => {
  // The exact trial failure: the sidecar idled out (#112), respawned, and queries
  // after it returned nothing for a window that mostly predates its own start.
  // Telemetry emitted while it was down was never captured by anyone.
  it('flags a window that extends before the sidecar started', async () => {
    const res = await getErrors(clientWith(ALL_EVENTS, { uptimeSec: 20 }), { withinMinutes: 10 });
    expect(res.meta.notices.map((n) => n.code)).toContain('sidecar_restarted_within_window');
  });

  it('does not flag a window comfortably inside the sidecar uptime', async () => {
    const res = await getErrors(clientWith(ALL_EVENTS, { uptimeSec: 3600 }), { withinMinutes: 10 });
    expect(res.meta.notices.map((n) => n.code)).not.toContain('sidecar_restarted_within_window');
  });

  it('reports sidecar uptime so a consumer can sanity-check any answer', async () => {
    const res = await listRecentTraces(clientWith(ALL_EVENTS, { uptimeSec: 42 }));
    expect(res.meta.sidecarUptimeSec).toBe(42);
  });
});

describe('#113 get_run distinguishes "unknown label" from "run was empty"', () => {
  it('flags a label that matched zero captured requests', async () => {
    const res = await getRun(clientWith(), { label: 'run-never-stamped' });
    expect(res.count).toBe(0);
    expect(res.meta.notices.map((n) => n.code)).toContain('run_label_unmatched');
  });

  it('warns that run headers are not captured on server-component routes', async () => {
    const res = await getRun(clientWith(), { label: 'run-never-stamped' });
    const notice = res.meta.notices.find((n) => n.code === 'run_label_unmatched');
    expect(notice?.message).toMatch(/server.component/i);
  });

  it('stays clean when the label genuinely matched events', async () => {
    const stamped = [
      {
        ...ALL_EVENTS[1],
        data: {
          ...ALL_EVENTS[1].data,
          attributes: {
            ...ALL_EVENTS[1].data.attributes,
            'http.request.header.x-nextdog-run': 'run-real',
          },
        },
      },
      ...ALL_EVENTS,
    ];
    const res = await getRun(clientWith(stamped), { label: 'run-real' });
    expect(res.count).toBe(1);
    expect(res.meta.notices.map((n) => n.code)).not.toContain('run_label_unmatched');
  });
});

describe('#113 describe_telemetry is bounded so it cannot blow the output limit', () => {
  // The introspection tool exists to tell you what you can query BEFORE you guess.
  // On a real app's telemetry volume it exceeded the MCP tool output limit and
  // returned nothing usable — the one tool whose whole job is orientation.
  function manyProcedures() {
    return Array.from({ length: 300 }, (_, i) => ({
      type: 'span' as const,
      timestamp: 1000 + i,
      data: {
        traceId: `t-${i}`,
        spanId: `s-${i}`,
        name: `POST /api/trpc/proc${i}`,
        kind: 'SERVER',
        serviceName: 'web',
        startTimeUnixNano: `${BigInt(1000 + i) * 1_000_000n}n`,
        attributes: { 'http.route': `/api/thing${i}`, 'http.method': 'POST' },
      },
    }));
  }

  it('caps the values returned per facet by default', async () => {
    const res = await describeTelemetry(clientWith(manyProcedures()));
    const routeFacet = res.facets.find((f) => f.key === 'route');
    expect(routeFacet).toBeDefined();
    expect(routeFacet?.values.length).toBeLessThanOrEqual(20);
  });

  it('reports the true distinct count and that it truncated', async () => {
    const res = await describeTelemetry(clientWith(manyProcedures()));
    const routeFacet = res.facets.find((f) => f.key === 'route');
    expect(routeFacet?.totalValues).toBe(300);
    expect(routeFacet?.truncated).toBe(true);
    expect(res.meta.notices.map((n) => n.code)).toContain('results_truncated');
  });

  it('can narrow to a single facet instead of returning everything', async () => {
    const res = await describeTelemetry(clientWith(manyProcedures()), { facet: 'route' });
    expect(res.facets.map((f) => f.key)).toEqual(['route']);
  });

  it('can page deeper into one facet with a raised limit', async () => {
    const res = await describeTelemetry(clientWith(manyProcedures()), {
      facet: 'route',
      valueLimit: 50,
    });
    expect(res.facets[0].values).toHaveLength(50);
    expect(res.facets[0].truncated).toBe(true);
  });

  it('does not mark a small, complete facet as truncated', async () => {
    const res = await describeTelemetry(clientWith());
    const serviceFacet = res.facets.find((f) => f.key === 'service');
    expect(serviceFacet?.truncated).toBe(false);
    expect(serviceFacet?.totalValues).toBe(serviceFacet?.values.length);
  });
});
