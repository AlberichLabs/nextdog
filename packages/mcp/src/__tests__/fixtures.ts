import { vi } from 'vitest';
import type { SidecarEvent } from '../types';

/**
 * A small multi-service fixture: one healthy GET trace on `web`, one failing
 * POST /api/checkout trace spanning `web` -> `payments` with an error span and a
 * correlated error log, plus a couple of standalone logs.
 */

export const TRACE_OK = 'trace-ok-0001';
export const TRACE_ERR = 'trace-err-0002';

function nano(ms: number): string {
  return `${BigInt(ms) * 1_000_000n}n`;
}

export const spanWebOk: SidecarEvent = {
  type: 'span',
  timestamp: 1000,
  data: {
    traceId: TRACE_OK,
    spanId: 'web-ok-root',
    name: 'GET /api/health',
    kind: 'SERVER',
    startTimeUnixNano: nano(1000),
    endTimeUnixNano: nano(1012),
    serviceName: 'web',
    status: { code: 'OK' },
    statusCode: 200,
    attributes: { 'http.route': '/api/health', 'http.method': 'GET', 'http.status_code': 200 },
  },
};

export const spanWebCheckoutRoot: SidecarEvent = {
  type: 'span',
  timestamp: 2000,
  data: {
    traceId: TRACE_ERR,
    spanId: 'web-checkout-root',
    name: 'POST /api/checkout',
    kind: 'SERVER',
    startTimeUnixNano: nano(2000),
    endTimeUnixNano: nano(2150),
    serviceName: 'web',
    status: { code: 'ERROR', message: 'Internal Server Error' },
    statusCode: 500,
    attributes: { 'http.route': '/api/checkout', 'http.method': 'POST', 'http.status_code': 500 },
  },
};

export const spanPaymentsChild: SidecarEvent = {
  type: 'span',
  timestamp: 2020,
  data: {
    traceId: TRACE_ERR,
    spanId: 'payments-charge',
    parentSpanId: 'web-checkout-root',
    name: 'charge',
    kind: 'CLIENT',
    startTimeUnixNano: nano(2020),
    endTimeUnixNano: nano(2140),
    serviceName: 'payments',
    status: { code: 'ERROR', message: 'card declined' },
    attributes: {
      'db.system': 'stripe',
      'exception.stacktrace': 'Error: card declined\n    at charge (payments.ts:42)',
    },
  },
};

export const logCheckoutError: SidecarEvent = {
  type: 'log',
  timestamp: 2030,
  data: {
    traceId: TRACE_ERR,
    spanId: 'web-checkout-root',
    level: 'error',
    message: 'checkout failed: card declined',
    serviceName: 'web',
    attributes: { code: 'CARD_DECLINED' },
  },
};

export const logWebInfo: SidecarEvent = {
  type: 'log',
  timestamp: 1005,
  data: {
    traceId: TRACE_OK,
    spanId: 'web-ok-root',
    level: 'info',
    message: 'health check ok',
    serviceName: 'web',
    attributes: {},
  },
};

export const logPaymentsWarn: SidecarEvent = {
  type: 'log',
  timestamp: 2025,
  data: {
    level: 'warn',
    message: 'retrying charge',
    serviceName: 'payments',
    attributes: {},
  },
};

export const ALL_EVENTS: SidecarEvent[] = [
  logWebInfo,
  spanWebOk,
  spanWebCheckoutRoot,
  logPaymentsWarn,
  spanPaymentsChild,
  logCheckoutError,
];

export interface MakeFetchOptions {
  /**
   * Sidecar process uptime in seconds, as reported by `/health`. Lets a test say
   * "this sidecar started N seconds ago" so the #113 restart notice can be
   * exercised without waiting on a real process lifecycle.
   */
  uptimeSec?: number;
}

/** Build a fake fetch that serves `/api/events`, `/api/services`, `/health`. */
export function makeFetch(
  events: SidecarEvent[] = ALL_EVENTS,
  options: MakeFetchOptions = {},
): {
  fetchImpl: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push(url);
    const u = new URL(url);

    if (u.pathname === '/health') {
      // Mirrors the real sidecar's payload (`core/src/server.ts` GET /health),
      // which has always included `uptime` from `process.uptime()`.
      return jsonResponse({
        status: 'ok',
        service: 'nextdog-sidecar',
        version: '0.0.0-test',
        uptime: options.uptimeSec ?? 86_400,
      });
    }
    if (u.pathname === '/api/services') {
      const names = [...new Set(events.map((e) => e.data.serviceName))];
      return jsonResponse({ services: names });
    }
    if (u.pathname === '/api/events') {
      let out = events;
      const type = u.searchParams.get('type');
      const service = u.searchParams.get('service');
      const traceId = u.searchParams.get('traceId');
      const since = u.searchParams.get('since');
      if (type) out = out.filter((e) => e.type === type);
      if (service) out = out.filter((e) => e.data.serviceName === service);
      // Mirror the sidecar's FileStore filter exactly: it excludes events whose
      // traceId is PRESENT and differs; events with no traceId pass through.
      if (traceId) out = out.filter((e) => !('traceId' in e.data) || e.data.traceId === traceId);
      if (since) out = out.filter((e) => e.timestamp > Number(since));
      return jsonResponse({ events: out });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

/** An arbitrary but FIXED "now", so pinned-clock tests do not depend on the wall clock at all. */
export const PINNED_NOW = Date.UTC(2026, 6, 24, 12, 0, 0);

/**
 * Run `fn` with the system clock pinned to {@link PINNED_NOW}, so the tool's
 * internal `Date.now()` and the test's own `now` are the SAME instant.
 *
 * Needed by any assertion that compares a tool-computed time window against a
 * separately sampled `Date.now()`. Those are races, and races rigged to lose: the
 * tool samples at or after the test does, so a window of W comes back as
 * `W - elapsed`, which drops below W the moment one millisecond passes. On a loaded
 * runner that is a coin flip.
 *
 * Widening the tolerance is NOT the fix. The only thing these assertions exist to
 * check is "no over-fetch margin" versus "a small over-fetch margin", and any
 * tolerance loose enough to absorb CI scheduling jitter is also loose enough to hide
 * exactly the margin under test. Pinning the clock removes the second sample
 * instead, which lets the assertion be exact and makes it impossible to drift.
 */
export async function withPinnedClock<T>(fn: (now: number) => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  vi.setSystemTime(PINNED_NOW);
  try {
    return await fn(PINNED_NOW);
  } finally {
    vi.useRealTimers();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}
