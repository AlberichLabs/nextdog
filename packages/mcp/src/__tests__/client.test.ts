import { describe, expect, it, vi } from 'vitest';
import { SidecarClient, SidecarUnavailableError } from '../client';
import { makeFetch } from './fixtures';

describe('SidecarClient', () => {
  it('queries /api/events with the correct query params and base url', async () => {
    const { fetchImpl, calls } = makeFetch();
    const client = new SidecarClient({ baseUrl: 'http://localhost:6789', fetchImpl });

    await client.events({ type: 'span', service: 'web', traceId: 't1', since: 100, last: 10 });

    expect(calls).toHaveLength(1);
    const u = new URL(calls[0]);
    expect(u.origin).toBe('http://localhost:6789');
    expect(u.pathname).toBe('/api/events');
    expect(u.searchParams.get('type')).toBe('span');
    expect(u.searchParams.get('service')).toBe('web');
    expect(u.searchParams.get('traceId')).toBe('t1');
    expect(u.searchParams.get('since')).toBe('100');
    expect(u.searchParams.get('last')).toBe('10');
  });

  it('strips a trailing slash from the base url', async () => {
    const { fetchImpl, calls } = makeFetch();
    const client = new SidecarClient({ baseUrl: 'http://localhost:6789/', fetchImpl });
    await client.services();
    expect(calls[0]).toBe('http://localhost:6789/api/services');
  });

  it('returns the events array', async () => {
    const { fetchImpl } = makeFetch();
    const client = new SidecarClient({ fetchImpl });
    const events = await client.events();
    expect(events.length).toBeGreaterThan(0);
  });

  it('reports healthy when /health answers 2xx', async () => {
    const { fetchImpl } = makeFetch();
    const client = new SidecarClient({ fetchImpl });
    await expect(client.isHealthy()).resolves.toBe(true);
  });

  it('throws SidecarUnavailableError when fetch rejects (sidecar down)', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    const client = new SidecarClient({ baseUrl: 'http://localhost:6789', fetchImpl });
    await expect(client.events()).rejects.toBeInstanceOf(SidecarUnavailableError);
    await expect(client.isHealthy()).resolves.toBe(false);
  });

  it('throws SidecarUnavailableError on a non-2xx response', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: () => Promise.resolve({}),
    }) as unknown as typeof fetch;
    const client = new SidecarClient({ fetchImpl });
    await expect(client.events()).rejects.toBeInstanceOf(SidecarUnavailableError);
  });

  it('includes the base url and guidance in the error message', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('down')) as unknown as typeof fetch;
    const client = new SidecarClient({ baseUrl: 'http://localhost:6789', fetchImpl });
    await expect(client.events()).rejects.toThrow(/localhost:6789/);
    await expect(client.events()).rejects.toThrow(/dev server is running/);
  });

  // #112: the old message sent the reader to check the dev server — which is
  // running, and which is what STARTED the sidecar. The single most likely cause of
  // a mid-session disappearance is idle self-shutdown, and its fix lived only inside
  // ~/.nextdog/sidecar.log. Both must be inline in the error a consumer actually sees.
  it('names idle shutdown as a likely cause and gives the fix inline (#112)', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('down')) as unknown as typeof fetch;
    const client = new SidecarClient({ baseUrl: 'http://localhost:6789', fetchImpl });
    await expect(client.events()).rejects.toThrow(/idle/i);
    await expect(client.events()).rejects.toThrow(/NEXTDOG_IDLE_MS=0/);
  });

  it('passes an abortable timeout signal to fetch', async () => {
    const { fetchImpl } = makeFetch();
    const spy = vi.fn(fetchImpl);
    const client = new SidecarClient({
      timeoutMs: 1234,
      fetchImpl: spy as unknown as typeof fetch,
    });
    await client.services();
    const opts = spy.mock.calls[0][1] as { signal?: AbortSignal };
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps a timeout abort to SidecarUnavailableError', async () => {
    // AbortSignal.timeout rejects fetch with an AbortError; the client must
    // translate that into its actionable error rather than leaking the raw abort.
    const fetchImpl = vi.fn((_url: string, opts?: { signal?: AbortSignal }) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = opts?.signal;
        if (signal?.aborted) return reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    }) as unknown as typeof fetch;
    const client = new SidecarClient({ timeoutMs: 1, fetchImpl });
    await expect(client.events()).rejects.toBeInstanceOf(SidecarUnavailableError);
  });
});
