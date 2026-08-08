/**
 * Captures HTTP request metadata (headers, cookies, body) and stores it
 * so the span exporter can enrich spans with this data for replay.
 *
 * Works by monkey-patching Node's http.Server to intercept incoming requests.
 * Metadata is stored keyed by "method url" for correlation with OTel spans
 * in the exporter (since the OTel active span is not available at request time).
 */
import * as http from 'node:http';
import { bodyRedactionFields, redactBody, WITHHELD } from './redact-body';
import { createRequestContext, requestContextStorage } from './request-context';

export interface RequestMetadata {
  method: string;
  url: string;
  headers: Record<string, string>;
  /**
   * The request's authority (host[:port]) from the `Host` header — e.g.
   * `localhost:3001`. The app can run on any port, so this is the only reliable
   * source of the real port for URL/Replay reconstruction (issue #78). Surfaced
   * on the span as the canonical `http.host` attribute by the exporter.
   */
  host?: string;
  cookies: string;
  body?: string;
  /** Response status code of the ORIGINAL request (what actually happened) */
  responseStatus?: number;
  /** Response headers of the original request */
  responseHeaders?: Record<string, string>;
  /** Captured response body (text/JSON only; binary is summarized; capped) */
  responseBody?: string;
  capturedAt: number;
}

// Store captured request metadata keyed by "METHOD url" for recent lookups.
// Multiple requests to the same URL are queued oldest-first (FIFO): captures are
// push()ed on, and getRequestMetadata shift()s the oldest matching entry off.
const requestStore = new Map<string, RequestMetadata[]>();

// Max request body size to capture (16KB — enough for API payloads, avoids memory issues)
const MAX_BODY_SIZE = 16 * 1024;

// Max response body size to capture (50KB — matches the replay endpoint's cap;
// responses are typically larger than requests). Capped so a streaming or large
// response never buffers unbounded memory in the user's dev server.
const MAX_RESPONSE_BODY_SIZE = 50 * 1024;

// Content-type prefixes/fragments we consider safe to capture as text.
// Anything else (images, fonts, octet-stream, video, etc.) is summarized, not buffered.
const TEXT_CONTENT_TYPES = [
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/graphql',
  'text/',
  '+json',
  '+xml',
];

function isTextContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return TEXT_CONTENT_TYPES.some((t) => ct.includes(t));
}

// Content-Encoding values that mean the body is compressed (not raw text/UTF-8).
// We do NOT decompress — capturing the raw bytes as text would store mojibake —
// so a compressed body is summarized like the binary case.
const COMPRESSED_ENCODINGS = ['gzip', 'br', 'deflate', 'compress', 'zstd'];

function compressionOf(contentEncoding: string): string | null {
  const ce = contentEncoding.toLowerCase().trim();
  if (!ce || ce === 'identity') return null;
  // content-encoding can be a comma-separated list (e.g. "gzip, br").
  const found = COMPRESSED_ENCODINGS.find((enc) =>
    ce.split(',').some((part) => part.trim() === enc),
  );
  return found ?? ce; // unknown non-identity encoding: still treat as compressed
}

// Cleanup entries older than 60s to prevent memory leaks
const CLEANUP_INTERVAL = 30_000;
const MAX_AGE = 60_000;

function captureHeaders(req: http.IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value && key !== 'host') {
      headers[key] = Array.isArray(value) ? value.join(', ') : value;
    }
  }
  return headers;
}

/**
 * Coerce a chunk of any shape Node/undici may hand us — Buffer, string, or an
 * ArrayBufferView (Uint8Array, as produced by Web `ReadableStream` bodies) —
 * into a Buffer for capture. Returns null for anything we can't read as bytes.
 * Views are wrapped zero-copy (we only ever read the bytes; the same chunk is
 * always forwarded UNCHANGED to the real consumer/writer).
 */
function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding);
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return null;
}

/**
 * Capture the request body by passively observing `req.push()`.
 *
 * `IncomingMessage` extends `Readable`, and the HTTP parser feeds EVERY body
 * byte into the stream via `push()` — regardless of how the eventual consumer
 * drains it. Pages Router reads the raw Node stream via `req.on('data')`;
 * App Router builds a Web `Request` whose body undici drains via
 * `read()`/async-iteration and NEVER registers a `'data'` listener (issue #74).
 * Both paths sit DOWNSTREAM of `push()`, so teeing `push` captures the body in
 * either case without adding listeners (no flowing-mode change) and without
 * consuming the bytes the real reader needs.
 */
function captureBody(req: http.IncomingMessage, metadata: RequestMetadata): void {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  const chunks: Buffer[] = [];
  let size = 0;
  const originalPush = req.push;

  const contentType = String(req.headers['content-type'] ?? '');

  const finalizeBody = (): void => {
    if (chunks.length === 0) return;
    const body = Buffer.concat(chunks).toString('utf-8');
    const capped = body.length > MAX_BODY_SIZE ? body.slice(0, MAX_BODY_SIZE) : body;
    // Redact BEFORE the value is handed to the exporter — a credential that
    // reaches `~/.nextdog/data` has already leaked (#114). Off by default:
    // with no configured fields this is the identity function.
    metadata.body = redactBody(capped, bodyRedactionFields(), contentType);
    chunks.length = 0;
  };

  req.push = function (
    this: http.IncomingMessage,
    chunk: unknown,
    encoding?: BufferEncoding,
  ): boolean {
    if (chunk == null) {
      // push(null) signals end-of-stream — assemble the captured body now.
      finalizeBody();
    } else if (size < MAX_BODY_SIZE) {
      const buf = toBuffer(chunk, encoding);
      if (buf) {
        // Copy only up to the cap so a large upload can't grow memory unbounded.
        const remaining = MAX_BODY_SIZE - size;
        chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
        size += buf.length;
      }
    }
    return (originalPush as (...a: unknown[]) => boolean).call(this, chunk, encoding);
  } as typeof req.push;

  // Belt-and-suspenders: if the stream ends without a push(null) we observed
  // (e.g. an early destroy), still assemble whatever we captured.
  req.on('end', finalizeBody);
}

/**
 * Passively tee the response so we record what the ORIGINAL request actually
 * returned (status, headers, body) WITHOUT re-issuing it via Replay.
 *
 * This wraps res.write/res.end on the single ServerResponse instance: each chunk
 * is observed (copied into a capped buffer) and then forwarded UNCHANGED to the
 * original method. We never consume the stream the client needs, never alter the
 * bytes/headers/timing the client sees, and stop buffering once the cap is hit so
 * a large or streaming response can't exhaust memory.
 */
function captureResponse(res: http.ServerResponse, metadata: RequestMetadata): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflowed = false;
  let captured = false;
  // Headers passed inline to writeHead(status, headers) bypass setHeader() and
  // therefore never appear in res.getHeaders(). Capture them here so we record
  // exactly what the client received.
  const writeHeadHeaders: Record<string, string> = {};

  const observe = (chunk: unknown, encoding?: BufferEncoding): void => {
    if (overflowed || chunk == null) return;
    // App Router pipes the Web Response body to res as Uint8Array chunks (see
    // next/dist/server/pipe-readable) — handle any ArrayBufferView, not just
    // Buffers/strings, or the response body is silently dropped (issue #74).
    const buf = toBuffer(chunk, encoding);
    if (!buf) return;
    if (size + buf.length > MAX_RESPONSE_BODY_SIZE) {
      // Take what fits, then stop buffering.
      const remaining = MAX_RESPONSE_BODY_SIZE - size;
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        size += remaining;
      }
      overflowed = true;
      return;
    }
    chunks.push(buf);
    size += buf.length;
  };

  const finalize = (): void => {
    if (captured) return;
    captured = true;

    metadata.responseStatus = res.statusCode;

    const headers: Record<string, string> = {};
    const raw = res.getHeaders();
    for (const [key, value] of Object.entries(raw)) {
      if (value == null) continue;
      headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    // Merge in any headers passed inline to writeHead (setHeader-bypassing).
    Object.assign(headers, writeHeadHeaders);
    metadata.responseHeaders = headers;

    const contentType = headers['content-type'] ?? '';
    const compression = compressionOf(headers['content-encoding'] ?? '');
    if (size === 0) {
      // No body — leave responseBody undefined.
    } else if (compression) {
      // Compressed body: the buffered bytes are not UTF-8 text. Decoding them
      // would yield mojibake, so summarize instead of capturing garbage.
      metadata.responseBody = `[compressed ${compression} response, ${size} bytes — not captured]`;
    } else if (contentType && !isTextContentType(contentType)) {
      metadata.responseBody = `[binary ${contentType} response, ${size} bytes — not captured]`;
    } else {
      const body = Buffer.concat(chunks).toString('utf-8');
      // Same opt-in capture-time redaction as the request body (#114): a login
      // RESPONSE routinely carries the freshly minted token.
      const redacted = redactBody(body, bodyRedactionFields(), contentType) ?? body;
      metadata.responseBody =
        overflowed && redacted !== WITHHELD ? `${redacted}\n... (truncated)` : redacted;
    }
  };

  const originalWriteHead = res.writeHead.bind(res);
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  // res.writeHead(statusCode[, statusMessage][, headers])
  res.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
    const last = args[args.length - 1];
    if (last && typeof last === 'object') {
      if (Array.isArray(last)) {
        // Flat [k1, v1, k2, v2, ...] or array of [k, v] pairs.
        if (Array.isArray(last[0])) {
          for (const pair of last as [unknown, unknown][]) {
            if (pair && pair.length === 2)
              writeHeadHeaders[String(pair[0]).toLowerCase()] = String(pair[1]);
          }
        } else {
          for (let i = 0; i + 1 < last.length; i += 2) {
            writeHeadHeaders[String(last[i]).toLowerCase()] = String(last[i + 1]);
          }
        }
      } else {
        for (const [k, v] of Object.entries(last as Record<string, unknown>)) {
          if (v != null)
            writeHeadHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }
    }
    return (originalWriteHead as (...a: unknown[]) => http.ServerResponse)(...args);
  } as typeof res.writeHead;

  // res.write(chunk[, encoding][, cb])
  res.write = function (this: http.ServerResponse, chunk: unknown, ...rest: unknown[]) {
    // encoding is only meaningful for string chunks; it's the first non-callback arg.
    observe(chunk, typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : undefined);
    return (originalWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  } as typeof res.write;

  // res.end([chunk][, encoding][, cb])
  res.end = function (this: http.ServerResponse, ...args: unknown[]) {
    // The first arg is the final chunk only if it's a Buffer, string, or an
    // ArrayBufferView (Uint8Array — App Router / Web-stream bodies), not a
    // callback or bare encoding.
    const maybeChunk = args[0];
    if (
      maybeChunk != null &&
      (Buffer.isBuffer(maybeChunk) ||
        typeof maybeChunk === 'string' ||
        ArrayBuffer.isView(maybeChunk))
    ) {
      observe(maybeChunk, typeof args[1] === 'string' ? (args[1] as BufferEncoding) : undefined);
    }
    const result = (originalEnd as (...a: unknown[]) => http.ServerResponse)(...args);
    finalize();
    return result;
  } as typeof res.end;

  // Belt-and-suspenders: also capture if the response finishes/closes without
  // a final end() chunk path we observed (e.g. pipe()d streams).
  res.on('finish', finalize);
}

/**
 * Look up request metadata by method + URL path.
 * Finds the most recent capture matching these fields.
 */
export function getRequestMetadata(method: string, url: string): RequestMetadata | undefined {
  const key = `${method} ${url}`;
  const stack = requestStore.get(key);
  if (!stack || stack.length === 0) return undefined;
  // Return and consume the oldest matching entry (FIFO — first request in, first matched)
  return stack.shift();
}

function cleanup() {
  const now = Date.now();
  for (const [key, stack] of requestStore) {
    const filtered = stack.filter((m) => now - m.capturedAt < MAX_AGE);
    if (filtered.length === 0) {
      requestStore.delete(key);
    } else {
      requestStore.set(key, filtered);
    }
  }
}

export function startRequestCapture() {
  const timer = setInterval(cleanup, CLEANUP_INTERVAL);
  timer.unref();

  const originalEmit = http.Server.prototype.emit;

  http.Server.prototype.emit = function (event: string, ...args: unknown[]) {
    if (event === 'request') {
      const req = args[0] as http.IncomingMessage;
      const res = args[1] as http.ServerResponse | undefined;

      const headers = captureHeaders(req);
      // Record the real authority (host[:port]) the client dialed. We keep it OFF
      // `headers` (host is intentionally skipped there) and carry it separately so
      // the exporter can set the canonical `http.host` span attribute — without
      // which URL/Replay reconstruction falls back to a hardcoded port (#78).
      const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
      const metadata: RequestMetadata = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers,
        host,
        cookies: headers.cookie ?? '',
        capturedAt: Date.now(),
      };

      // Capture body asynchronously (mutates metadata.body when ready)
      captureBody(req, metadata);

      // Tee the response so we record what the original request actually
      // returned (status/headers/body), no Replay/re-issue required.
      if (res) {
        captureResponse(res, metadata);
      }

      // Store keyed by method + url
      const key = `${metadata.method} ${metadata.url}`;
      const stack = requestStore.get(key);
      if (stack) {
        stack.push(metadata);
      } else {
        requestStore.set(key, [metadata]);
      }

      // Run the rest of the request inside AsyncLocalStorage context
      // so console.log calls have access to request info
      const reqCtx = createRequestContext(metadata.method, metadata.url);
      return requestContextStorage.run(reqCtx, () => originalEmit.apply(this, [event, ...args]));
    }

    return originalEmit.apply(this, [event, ...args]);
  };
}
