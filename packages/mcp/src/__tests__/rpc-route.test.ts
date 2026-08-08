import { describe, expect, it } from 'vitest';
import { SidecarClient } from '../client';
import { resolveRpcRoute } from '../rpc-route';
import { aggregate, describeTelemetry, listRecentTraces, searchLogs } from '../tools';
import type { SidecarEvent } from '../types';
import { makeFetch } from './fixtures';

/**
 * #116 — tRPC apps collapsed to a single route.
 *
 * Every tRPC procedure arrives at the same Next.js catch-all mount, so 96 spans
 * shared one name: `/api/trpc/[trpc]`. Route grouping — the one thing the MCP
 * demonstrably did better than grep — returned a single row for an entire API.
 *
 * The meaning was never missing, only unsurfaced: the procedure is already in
 * `http.target`. The route PATTERN is the identity Next assigns; the concrete
 * segment is where the operation lives.
 */

function trpcSpan(procedure: string, ms: number, method = 'POST'): SidecarEvent {
  return {
    type: 'span',
    timestamp: ms,
    data: {
      traceId: `t-${procedure}-${ms}`,
      spanId: `s-${procedure}-${ms}`,
      name: `${method} /api/trpc/[trpc]`,
      kind: 'SERVER',
      startTimeUnixNano: `${BigInt(ms) * 1_000_000n}n`,
      endTimeUnixNano: `${BigInt(ms + 5) * 1_000_000n}n`,
      serviceName: 'web',
      status: { code: 'OK' },
      statusCode: 200,
      attributes: {
        'http.route': '/api/trpc/[trpc]',
        'http.target': `/api/trpc/${procedure}`,
        'http.method': method,
        'http.status_code': 200,
      },
    },
  };
}

describe('#116 resolveRpcRoute — the pure rule', () => {
  it('lifts the procedure out of the catch-all mount', () => {
    const resolved = resolveRpcRoute({
      'http.route': '/api/trpc/[trpc]',
      'http.target': '/api/trpc/auth.login',
    });
    expect(resolved?.procedure).toBe('auth.login');
    expect(resolved?.route).toBe('/api/trpc/auth.login');
  });

  it('ignores the query string tRPC appends', () => {
    const resolved = resolveRpcRoute({
      'http.route': '/api/trpc/[trpc]',
      'http.target': '/api/trpc/challenges.invite?batch=1&input=%7B%7D',
    });
    expect(resolved?.procedure).toBe('challenges.invite');
  });

  it('handles the catch-all spelling [...trpc]', () => {
    const resolved = resolveRpcRoute({
      'http.route': '/api/trpc/[...trpc]',
      'http.target': '/api/trpc/assessments.promote',
    });
    expect(resolved?.procedure).toBe('assessments.promote');
  });

  it('falls back to url.path / http.url when http.target is absent', () => {
    const resolved = resolveRpcRoute({
      'http.route': '/api/trpc/[trpc]',
      'http.url': 'http://localhost:3000/api/trpc/sessions.saveReview',
    });
    expect(resolved?.procedure).toBe('sessions.saveReview');
  });

  // ORDINARY ROUTES MUST NOT DEGRADE. This is the load-bearing half of the fix:
  // resolving every dynamic segment would turn /users/[id] into /users/1,
  // /users/2, … and destroy exactly the grouping this issue exists to restore.
  // For /users/[id] the PATTERN is the operation and the segment is data; for
  // /api/trpc/[trpc] the segment IS the operation. Only the tRPC mount is touched.
  it.each([
    ['a plain static route', { 'http.route': '/api/health', 'http.target': '/api/health' }],
    ['an entity id parameter', { 'http.route': '/users/[id]', 'http.target': '/users/42' }],
    ['a blog catch-all', { 'http.route': '/blog/[...slug]', 'http.target': '/blog/a/b' }],
    ['a nested param', { 'http.route': '/org/[org]/repo/[repo]', 'http.target': '/org/x/repo/y' }],
  ])('leaves %s completely alone', (_name, attrs) => {
    expect(resolveRpcRoute(attrs)).toBeUndefined();
  });

  it('returns nothing when there is no route pattern at all', () => {
    expect(resolveRpcRoute({ 'http.target': '/api/trpc/auth.login' })).toBeUndefined();
  });

  it('returns nothing when the mount has no concrete segment to resolve', () => {
    expect(
      resolveRpcRoute({ 'http.route': '/api/trpc/[trpc]', 'http.target': '/api/trpc/' }),
    ).toBeUndefined();
  });

  it('keeps a batched call as the one request it actually was', () => {
    const resolved = resolveRpcRoute({
      'http.route': '/api/trpc/[trpc]',
      'http.target': '/api/trpc/auth.me,auth.session?batch=1',
    });
    expect(resolved?.procedure).toBe('auth.me,auth.session');
  });
});

describe('#116 route attribution through the tools', () => {
  const EVENTS = [
    trpcSpan('auth.login', 1000),
    trpcSpan('auth.login', 1100),
    trpcSpan('auth.register', 1200),
    trpcSpan('challenges.invite', 1300),
    trpcSpan('auth.me', 1400, 'GET'),
  ];

  function client(events: SidecarEvent[] = EVENTS) {
    return new SidecarClient({ fetchImpl: makeFetch(events).fetchImpl });
  }

  // The headline symptom: one row for an entire API.
  it('aggregate by route no longer collapses every procedure into one bucket', async () => {
    const { groups } = await aggregate(client(), { groupBy: 'route' });
    const keys = groups.map((g) => g.key);
    expect(keys).toContain('/api/trpc/auth.login');
    expect(keys).toContain('/api/trpc/auth.register');
    expect(keys).not.toContain('/api/trpc/[trpc]');
    expect(groups.find((g) => g.key === '/api/trpc/auth.login')?.count).toBe(2);
  });

  it('exposes the procedure as its own groupable facet', async () => {
    const { groups } = await aggregate(client(), { groupBy: 'rpc.procedure' });
    expect(groups.find((g) => g.key === 'auth.login')?.count).toBe(2);
    expect(groups.find((g) => g.key === 'challenges.invite')?.count).toBe(1);
  });

  it('list_recent_traces can filter down to one operation', async () => {
    const { traces } = await listRecentTraces(client(), { route: 'auth.register' });
    expect(traces).toHaveLength(1);
    expect(traces[0].route).toBe('/api/trpc/auth.register');
  });

  it('search_logs route: filter reaches a single procedure', async () => {
    const { results } = await searchLogs(client(), {
      filter: 'route:challenges.invite',
      includeSpans: true,
    });
    expect(results).toHaveLength(1);
  });

  it('rewrites the span name so a trace list is readable', async () => {
    const { traces } = await listRecentTraces(client(), { route: 'auth.register' });
    expect(traces[0].rootName).toBe('POST /api/trpc/auth.register');
  });

  it('surfaces rpc.procedure in describe_telemetry, uncapped by attribute cardinality', async () => {
    const many = Array.from({ length: 40 }, (_, i) => trpcSpan(`mod.proc${i}`, 2000 + i));
    const res = await describeTelemetry(client(many), { facet: 'rpc.procedure', valueLimit: 100 });
    const facet = res.facets.find((f) => f.key === 'rpc.procedure');
    expect(facet?.totalValues).toBe(40);
    expect(facet?.values).toHaveLength(40);
  });

  it('leaves a non-tRPC app’s route grouping exactly as it was', async () => {
    const rest: SidecarEvent[] = [
      {
        type: 'span',
        timestamp: 1000,
        data: {
          traceId: 'r1',
          spanId: 'r1',
          name: 'GET /users/[id]',
          kind: 'SERVER',
          startTimeUnixNano: `${1000n * 1_000_000n}n`,
          serviceName: 'web',
          attributes: { 'http.route': '/users/[id]', 'http.target': '/users/42' },
        },
      },
      {
        type: 'span',
        timestamp: 1100,
        data: {
          traceId: 'r2',
          spanId: 'r2',
          name: 'GET /users/[id]',
          kind: 'SERVER',
          startTimeUnixNano: `${1100n * 1_000_000n}n`,
          serviceName: 'web',
          attributes: { 'http.route': '/users/[id]', 'http.target': '/users/99' },
        },
      },
    ];
    const { groups } = await aggregate(client(rest), { groupBy: 'route' });
    expect(groups).toEqual([{ key: '/users/[id]', count: 2 }]);
  });
});
