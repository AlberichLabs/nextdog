import { useCallback, useState } from 'preact/hooks';
import { css } from 'styled-system/css';
import type { SSEEvent } from '../hooks/use-sse';
import { extractHttpMeta } from '../utils/format';

/** Sensitive headers to strip in safe mode */
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-api-key',
  'x-auth-token',
  'proxy-authorization',
]);

/**
 * Build a curl command for a captured request.
 *
 * Exported for testing. "Safe" mode (`includeSensitive: false`) strips
 * credential headers and cookies — but it has always pasted the request BODY
 * verbatim, and a login body carries a password (#114). Stripping the body
 * would defeat the purpose of a curl, so the copied text says what it carries.
 */
export function buildCurl(event: SSEEvent, includeSensitive: boolean): string {
  const attrs = event.data.attributes;
  const { method, url } = extractHttpMeta(attrs, event.data.name);

  const parts = [`curl -X ${method}`];

  // Add headers from attributes
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith('http.request.header.')) {
      const headerName = key.replace('http.request.header.', '');
      if (!includeSensitive && SENSITIVE_HEADERS.has(headerName.toLowerCase())) continue;
      parts.push(`  -H '${headerName}: ${String(value)}'`);
    }
  }

  // Add cookies if present and in full mode
  const cookies = attrs['http.request.cookies'] ?? attrs.cookie;
  if (cookies && includeSensitive) {
    parts.push(`  -b '${String(cookies)}'`);
  } else if (cookies && !includeSensitive) {
    parts.push(`  # cookies omitted (use Full mode to include)`);
  }

  // Add body if present. Included in BOTH modes — a curl without its body is
  // not a reproduction — so annotate it rather than silently shipping secrets.
  const body = attrs['http.request.body'];
  if (body) {
    parts.push(`  # request body as captured (verbatim — may contain credentials)`);
    parts.push(`  -d '${String(body)}'`);
  }

  parts.push(`  '${url}'`);
  return parts.join(' \\\n');
}

const styles = {
  wrapper: css({
    display: 'flex',
    gap: '1',
  }),
  pill: css({
    padding: '2px 10px',
    borderRadius: 'full',
    fontSize: 'sm',
    fontWeight: 500,
    border: '1px solid token(colors.border.subtle)',
    cursor: 'pointer',
    background: 'transparent',
    color: 'fg.dim',
  }),
  pillFullDefault: css({
    padding: '2px 10px',
    borderRadius: 'full',
    fontSize: 'sm',
    fontWeight: 500,
    border: '1px solid token(colors.border.subtle)',
    cursor: 'pointer',
    background: 'transparent',
    color: 'yellow',
  }),
  pillFullCopied: css({
    padding: '2px 10px',
    borderRadius: 'full',
    fontSize: 'sm',
    fontWeight: 500,
    border: '1px solid token(colors.border.subtle)',
    cursor: 'pointer',
    background: 'transparent',
    color: 'green',
  }),
};

interface CopyCurlProps {
  event: SSEEvent;
}

export function CopyCurl({ event }: CopyCurlProps) {
  const [copied, setCopied] = useState<'safe' | 'full' | null>(null);

  const copy = useCallback(
    async (mode: 'safe' | 'full') => {
      const curl = buildCurl(event, mode === 'full');
      await navigator.clipboard.writeText(curl);
      setCopied(mode);
      setTimeout(() => setCopied(null), 2000);
    },
    [event],
  );

  return (
    <div className={styles.wrapper}>
      <button
        type="button"
        className={styles.pill}
        onClick={() => copy('safe')}
        title="Copy curl without cookies/auth headers (the request body is still included verbatim)"
      >
        {copied === 'safe' ? '✓ Copied' : 'Copy curl'}
      </button>
      <button
        type="button"
        className={copied === 'full' ? styles.pillFullCopied : styles.pillFullDefault}
        onClick={() => copy('full')}
        title="Copy curl with all headers including cookies (may contain session tokens)"
      >
        {copied === 'full' ? '✓ Copied' : 'Full'}
      </button>
    </div>
  );
}
