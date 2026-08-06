import { describe, expect, it } from 'vitest';
import type { SSEEvent } from '../../hooks/use-sse';
import { buildCurl } from '../copy-curl';

function loginEvent(): SSEEvent {
  return {
    type: 'span',
    timestamp: 1_000,
    data: {
      traceId: 't1',
      spanId: 's1',
      name: 'POST /api/login',
      kind: 'SERVER',
      startTimeUnixNano: '1000000000',
      endTimeUnixNano: '1500000000',
      attributes: {
        'http.method': 'POST',
        'http.route': '/api/login',
        'http.request.header.authorization': 'Bearer eyJsecret',
        'http.request.cookies': 'session=eyJsession',
        'http.request.body': '{"email":"a@b.com","password":"hunter2"}',
      },
      status: { code: 'OK' },
      serviceName: 'web',
    },
  };
}

/**
 * Issue #114 — "Copy curl" (safe mode) strips cookies and auth headers, but
 * pastes the request body verbatim. The button promised safety it did not
 * deliver for bodies; the copied text must say what it is carrying.
 */
describe('buildCurl safe mode (#114)', () => {
  it('omits credential headers and cookies', () => {
    const curl = buildCurl(loginEvent(), false);
    expect(curl).not.toContain('eyJsecret');
    expect(curl).not.toContain('eyJsession');
  });

  it('still includes the request body — fidelity is the point of a curl', () => {
    expect(buildCurl(loginEvent(), false)).toContain('hunter2');
  });

  it('annotates the body so the copied text discloses it is verbatim', () => {
    const curl = buildCurl(loginEvent(), false);
    const annotation = curl
      .split('\n')
      .find((line) => line.includes('#') && line.toLowerCase().includes('body'));
    expect(annotation).toBeDefined();
    expect((annotation as string).toLowerCase()).toContain('verbatim');
  });

  it('adds no body annotation when there is no body', () => {
    const event = loginEvent();
    delete event.data.attributes['http.request.body'];
    expect(buildCurl(event, false).toLowerCase()).not.toContain('body as captured');
  });
});
