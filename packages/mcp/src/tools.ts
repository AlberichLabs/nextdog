/**
 * Transport-agnostic tool handlers for the @nextdog/mcp server.
 *
 * Each handler takes a {@link SidecarClient} and plain arguments, queries the
 * sidecar's read-only HTTP API, and returns a plain JSON-serializable result.
 * The MCP server wiring (`server.ts`) is responsible only for schema declaration
 * and turning these results / thrown errors into MCP tool responses. Keeping the
 * logic here (free of any MCP SDK types) is what lets us unit-test the tools
 * against a mocked sidecar without standing up a transport.
 *
 * READ-ONLY: nothing here mutates sidecar state.
 *
 * PRIVACY (issue #60): the MCP server is an egress surface — its output leaves
 * the machine to the AI agent — so every event is routed through the shared
 * egress redactor ({@link redactEvents}) at one chokepoint, {@link loadEvents},
 * before it becomes tool output. The sidecar stores credential headers verbatim
 * for Replay; they are stripped here by default so tokens never reach the agent.
 * Every tool MUST fetch via `loadEvents`, never `client.events` directly.
 */
import type { EventQuery, ReplayPayload, ReplayResult, SidecarClient } from './client';
import { deriveFacets, type Facet } from './facets';
import { matchesQuery } from './matcher';
import { buildMeta, notice, type TelemetryMeta, type TelemetryRead, withNotice } from './meta';
import { redactEvents, stripSensitiveHeaders } from './redact';
import { RPC_PROCEDURE_ATTR, resolveEventRpcRoute } from './rpc-route';
import { parseStackFrames, type StackFrame } from './stack-frames';
import { isLog, isSpan, type SidecarEvent, type SpanEvent } from './types';

const DEFAULT_LIMIT = 50;

/**
 * The ONLY way tools read events: fetch from the sidecar, redact credential headers
 * before anything leaves the machine, and record the PROVENANCE of the read.
 * Centralizing this is the #60 invariant — a new tool that calls `loadEvents`
 * inherits redaction for free.
 *
 * It now returns {@link TelemetryRead} rather than a bare array (#113). That is the
 * point, not an inconvenience: because `meta` is a REQUIRED field on every reading
 * tool's result type, a new tool cannot compile without threading provenance
 * through, so "an empty result must be distinguishable from a failed one" is
 * enforced by the compiler instead of by a reviewer remembering. Same trick as the
 * redaction chokepoint above, applied to truthfulness about emptiness.
 *
 * `windowMs` is the caller's `withinMinutes` in ms; it lets the read notice that the
 * requested window reaches back past the sidecar's own start (the #112 aftermath).
 * Health is fetched alongside the events and is non-fatal — a missing `/health`
 * degrades what we can report, it never fails a query that otherwise succeeded.
 *
 * This is also where RPC mounts are resolved (#116). Doing it HERE is what keeps the
 * rule out of every individual tool: `route()`, the `route:` token in `matcher.ts`,
 * `aggregate`'s grouping, `list_recent_traces`'s filter and the facet derivation all
 * read `http.route`, so normalizing once means none of them needs a
 * framework-specific branch. Non-RPC events pass through untouched — see
 * `rpc-route.ts` for why only a `[trpc]`-named segment qualifies and why resolving
 * every dynamic segment would have been a regression for ordinary REST routes.
 */
async function loadEvents(
  client: SidecarClient,
  query: EventQuery = {},
  opts: { windowMs?: number } = {},
): Promise<TelemetryRead<SidecarEvent>> {
  const [raw, health] = await Promise.all([client.events(query), client.health()]);
  const events = redactEvents(raw).map(resolveEventRpcRoute);
  return {
    events,
    meta: buildMeta(events.map(eventTimeMs), {
      uptimeSec: health?.uptime,
      windowMs: opts.windowMs,
    }),
  };
}

/** `withinMinutes` as milliseconds, for the provenance window check. */
function windowMsOf(withinMinutes?: number): number | undefined {
  return withinMinutes !== undefined ? withinMinutes * 60_000 : undefined;
}

function route(event: SidecarEvent): string | undefined {
  const a = event.data.attributes;
  const r = a['http.route'] ?? a['http.target'] ?? event.data.name;
  return r === undefined ? undefined : String(r);
}

function statusCode(event: SidecarEvent): number | undefined {
  const raw = event.data.statusCode ?? event.data.attributes['http.status_code'];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function isErrorSpan(event: SidecarEvent): boolean {
  if (!isSpan(event)) return false;
  if ((event.data.status?.code ?? '').toUpperCase() === 'ERROR') return true;
  const code = statusCode(event);
  return code !== undefined && code >= 500;
}

/**
 * Epoch-ms start of a span, from the OTel `startTimeUnixNano` the exporter
 * records — i.e. when the request actually happened.
 *
 * `event.timestamp` is when the SIDECAR ingested the span, which is a different
 * clock: a whole export batch lands with one ingest timestamp, so requests
 * seconds apart tie there (#101). We fall back to it only when the span carries
 * no usable nano start, so ordering degrades to the old behavior rather than
 * collapsing to 0.
 */
function spanStartMs(span: SpanEvent): number {
  const raw = span.data.startTimeUnixNano;
  if (!raw) return span.timestamp;
  try {
    const nanos = BigInt(String(raw).replace(/n$/, ''));
    return nanos >= 0n ? Number(nanos / 1_000_000n) : span.timestamp;
  } catch {
    return span.timestamp;
  }
}

/**
 * Epoch ms of WHEN THE THING HAPPENED, resolved per event type — the single time
 * axis every user-facing tool orders and windows on (#106, #107, #108).
 *
 * The two event types reach us on different clocks, and only one of them is wrong:
 *
 * - **spans** are stamped `Date.now()` at INGEST (`core/src/server.ts:351`), so a
 *   whole export batch shares one value and it lags the real start by the span's
 *   own duration plus up to one BatchSpanProcessor delay (OTel default 5s). We use
 *   {@link spanStartMs} instead, falling back to ingest only when there is no
 *   usable `startTimeUnixNano`.
 * - **logs** are ingested with the emit timestamp the client sent
 *   (`core/src/server.ts:371` passes a well-formed log event through untouched), so
 *   `event.timestamp` already IS when the log happened. Nothing to correct.
 *
 * This is the contract Christopher chose for #108 — option (a), one parameter with
 * two backing fields by event type — applied uniformly rather than per tool.
 */
function eventTimeMs(event: SidecarEvent): number {
  return isSpan(event) ? spanStartMs(event) : event.timestamp;
}

/**
 * A stable identity for tie-breaking events that genuinely happened in the same
 * millisecond. Intrinsic to the event, so it does not depend on the order the
 * sidecar returned things in.
 */
function tieKey(event: SidecarEvent): string {
  return `${event.data.spanId ?? ''}|${event.data.traceId ?? ''}|${event.type}`;
}

/**
 * Newest-first by {@link eventTimeMs}, with a deterministic tiebreak.
 *
 * The tiebreak is the point, not a detail: a run's events (and a trace's spans)
 * normally flush in ONE batch, so without it the comparator returns 0 for every
 * pair and a stable sort just echoes whatever order the sidecar happened to
 * return — ordering that silently changes between two reads of the same data.
 */
function byRecencyDesc(a: SidecarEvent, b: SidecarEvent): number {
  const delta = eventTimeMs(b) - eventTimeMs(a);
  if (delta !== 0) return delta;
  const [x, y] = [tieKey(a), tieKey(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Map a `withinMinutes` window to the exclusive `since` epoch-ms cursor we send the sidecar. */
function sinceFromWithinMinutes(withinMinutes?: number): number | undefined {
  return withinMinutes !== undefined ? Date.now() - withinMinutes * 60_000 : undefined;
}

/**
 * THE `withinMinutes` window test — the single definition of what the window means,
 * used by every tool either directly or through {@link withinWindow}.
 *
 * EXCLUSIVE, mirroring the sidecar's own `?since=` so the client-side re-filter and
 * the server-side one agree on the boundary. `since === undefined` means "no window",
 * so everything is in.
 *
 * Takes a bare epoch-ms rather than an event because the two callers apply the window
 * at different granularities — see {@link withinWindow}.
 */
function isWithinWindow(timeMs: number, since: number | undefined): boolean {
  return since === undefined || timeMs > since;
}

/**
 * Re-apply a `withinMinutes` window on the "when it happened" axis, PER EVENT
 * (#106, #108).
 *
 * The sidecar's `?since=` can only filter on INGEST time, so the window is applied
 * in two steps — and the second step costs nothing extra, because a span is always
 * ingested at or after it started:
 *
 *     spanStart > T  =>  ingest >= spanStart > T
 *
 * So the ingest-axis `since` already returns a strict SUPERSET of what a
 * happened-at window wants: it can over-include but can never drop a match.
 * We send the same `since` we always did — NO over-fetch margin, which would buy
 * nothing — and drop the over-included events here. Logs are unaffected (their
 * timestamp already is the emit time), so this only ever tightens spans.
 *
 * NOT usable by `list_recent_traces`, which windows whole TRACES on their root
 * span's start (#104). Filtering a trace's events individually is a different and
 * wrong operation: it would drop a root that started outside the window while
 * KEEPING its in-window children, and those orphans then re-group into a phantom
 * trace whose "root" is a child span — resurrecting the very over-inclusion #104
 * removed, with a wrong `spanCount` and a wrong `rootName` on top. The two callers
 * share the boundary rule via {@link isWithinWindow}, which is the only part that
 * is genuinely common.
 */
function withinWindow(events: SidecarEvent[], since: number | undefined): SidecarEvent[] {
  if (since === undefined) return events;
  return events.filter((e) => isWithinWindow(eventTimeMs(e), since));
}

/** A compact summary of a root request span, for list/overview tools. */
export interface TraceSummary {
  traceId: string;
  rootName?: string;
  service: string;
  route?: string;
  statusCode?: number;
  status?: string;
  isError: boolean;
  /**
   * Epoch ms when the root span STARTED (not when the sidecar ingested it).
   * Falls back to the ingest timestamp for spans with no `startTimeUnixNano`.
   */
  startTime?: number;
  spanCount: number;
}

function summarizeTrace(traceId: string, spans: SpanEvent[]): TraceSummary {
  // Prefer the root (no parent) SERVER span; fall back to the earliest-started.
  const sorted = [...spans].sort((a, b) => spanStartMs(a) - spanStartMs(b));
  const root = sorted.find((s) => !s.data.parentSpanId) ?? sorted[0];
  return {
    traceId,
    rootName: root?.data.name,
    service: root?.data.serviceName ?? spans[0]?.data.serviceName ?? '',
    route: root ? route(root) : undefined,
    statusCode: root ? statusCode(root) : undefined,
    status: root?.data.status?.code,
    isError: spans.some(isErrorSpan),
    startTime: root ? spanStartMs(root) : undefined,
    spanCount: spans.length,
  };
}

function groupByTrace(spans: SpanEvent[]): Map<string, SpanEvent[]> {
  const byTrace = new Map<string, SpanEvent[]>();
  for (const span of spans) {
    const id = span.data.traceId;
    if (!id) continue;
    const list = byTrace.get(id);
    if (list) list.push(span);
    else byTrace.set(id, [span]);
  }
  return byTrace;
}

export interface ListRecentTracesArgs {
  /** Substring match on route/target/name (same semantics as the `route:` facet). */
  route?: string;
  /** Filter to traces whose root status matches, e.g. `ERROR` or an HTTP code like `500`. */
  status?: string;
  service?: string;
  /** Only include traces whose root span STARTED within the last N minutes. */
  withinMinutes?: number;
  /** Only include error traces. */
  errorsOnly?: boolean;
  limit?: number;
}

/**
 * list_recent_traces — recent request traces, newest first, with optional
 * route/status/service/time filters. Returns one summary row per trace.
 *
 * "Newest" means the root span's START time, not when the sidecar ingested it:
 * a whole export batch shares one ingest timestamp, so ingest order cannot tell
 * apart two requests that flushed together (#101).
 *
 * `withinMinutes` is likewise a SPAN-START window (#104), matching what its schema
 * always claimed. The sidecar's `?since=` can only filter on ingest time, so the
 * window is applied in two steps — and that costs nothing extra, because a span is
 * always ingested at or after it started:
 *
 *     spanStart > T  =>  ingest >= spanStart > T
 *
 * So the ingest-axis `since` already returns a strict SUPERSET of the traces a
 * span-start window wants: it can over-include but can never drop one. We pass the
 * same `since` we always did (no over-fetch margin — that would buy nothing) and
 * then drop the over-included traces here. The defect this removes is the
 * over-inclusion: ingest lags start by the span's own DURATION plus up to one
 * BatchSpanProcessor delay, so a long-running request that began well outside the
 * window still landed inside it — and long-running requests are exactly the ones
 * someone asking "what happened in the last 5 minutes" is hunting.
 */
export async function listRecentTraces(
  client: SidecarClient,
  args: ListRecentTracesArgs = {},
): Promise<{ traces: TraceSummary[]; meta: TelemetryMeta }> {
  const since = sinceFromWithinMinutes(args.withinMinutes);

  const { events, meta } = await loadEvents(
    client,
    { type: 'span', service: args.service, since },
    { windowMs: windowMsOf(args.withinMinutes) },
  );
  const spans = events.filter(isSpan);
  const byTrace = groupByTrace(spans);

  let summaries = [...byTrace.entries()].map(([id, s]) => summarizeTrace(id, s));

  // Re-apply the window on the span-start axis (#104), per TRACE — the unit this
  // tool returns — using the trace's root-span start. The boundary rule is shared
  // with every other tool via `isWithinWindow`; the per-event `withinWindow` is
  // deliberately NOT used here (see its note: filtering a trace's spans
  // individually orphans in-window children of an out-of-window root). A summary
  // with no startTime at all is kept: we have no basis to exclude it, and the
  // sidecar already vouched for it on the ingest axis.
  summaries = summaries.filter(
    (t) => t.startTime === undefined || isWithinWindow(t.startTime, since),
  );

  if (args.route) {
    const needle = args.route.toLowerCase();
    summaries = summaries.filter((t) => (t.route ?? '').toLowerCase().includes(needle));
  }
  if (args.status) {
    const wanted = args.status.toLowerCase();
    summaries = summaries.filter(
      (t) =>
        (t.status ?? '').toLowerCase() === wanted || String(t.statusCode ?? '') === args.status,
    );
  }
  if (args.errorsOnly) {
    summaries = summaries.filter((t) => t.isError);
  }

  // Newest request first, by SPAN START (#101). traceId breaks genuine ties so
  // the order is stable no matter what order the sidecar returned events in.
  summaries.sort((a, b) => {
    const delta = (b.startTime ?? 0) - (a.startTime ?? 0);
    if (delta !== 0) return delta;
    return a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0;
  });
  return { traces: summaries.slice(0, args.limit ?? DEFAULT_LIMIT), meta };
}

/** One node in the reconstructed span tree. */
export interface SpanTreeNode {
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  kind?: string;
  service: string;
  status?: string;
  statusCode?: number;
  durationMs?: number;
  /**
   * Epoch ms when the span STARTED (not when the sidecar ingested it). Falls back
   * to the ingest timestamp for spans with no `startTimeUnixNano` (#103).
   */
  startTime: number;
  attributes: Record<string, unknown>;
  children: SpanTreeNode[];
}

function durationMs(span: SpanEvent): number | undefined {
  const { startTimeUnixNano, endTimeUnixNano } = span.data;
  if (!startTimeUnixNano || !endTimeUnixNano) return undefined;
  try {
    const start = BigInt(startTimeUnixNano.replace(/n$/, ''));
    const end = BigInt(endTimeUnixNano.replace(/n$/, ''));
    return Number(end - start) / 1_000_000;
  } catch {
    return undefined;
  }
}

function toNode(span: SpanEvent): SpanTreeNode {
  return {
    spanId: span.data.spanId,
    parentSpanId: span.data.parentSpanId,
    name: span.data.name,
    kind: span.data.kind,
    service: span.data.serviceName,
    status: span.data.status?.code,
    statusCode: statusCode(span),
    durationMs: durationMs(span),
    startTime: spanStartMs(span),
    attributes: span.data.attributes,
    children: [],
  };
}

/**
 * Build a parent→child forest from a flat span list. Spans whose parent is not
 * present in the set (e.g. an upstream span from another service) are treated as
 * roots so nothing is silently dropped.
 *
 * Siblings are ordered by SPAN START, not sidecar ingest time (#103). This matters
 * more here than in the trace list (#101): every span of one trace normally flushes
 * in the SAME export batch, so they all share one ingest timestamp and an
 * ingest-ordered sort tie-breaks on nothing — leaving whatever order the sidecar
 * happened to return. Sibling order is how a reader infers sequential-vs-concurrent
 * execution, so that is a wrong answer, not a cosmetic one.
 */
export function buildSpanTree(spans: SpanEvent[]): SpanTreeNode[] {
  const nodes = new Map<string, SpanTreeNode>();
  for (const span of spans) {
    if (span.data.spanId) nodes.set(span.data.spanId, toNode(span));
  }

  const roots: SpanTreeNode[] = [];
  for (const span of spans) {
    const node = span.data.spanId ? nodes.get(span.data.spanId) : toNode(span);
    if (!node) continue;
    const parentId = span.data.parentSpanId;
    const parent = parentId ? nodes.get(parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  // Earliest-started first. spanId breaks genuine simultaneity (a concurrent
  // fan-out really does start two children at the same ms) so the order is the
  // same on every call regardless of the order the sidecar returned events in —
  // a reader must never see two renderings of one trace disagree.
  const byStart = (a: SpanTreeNode, b: SpanTreeNode) => {
    const delta = a.startTime - b.startTime;
    if (delta !== 0) return delta;
    const [x, y] = [a.spanId ?? '', b.spanId ?? ''];
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const sortRec = (n: SpanTreeNode) => {
    n.children.sort(byStart);
    n.children.forEach(sortRec);
  };
  roots.sort(byStart);
  roots.forEach(sortRec);
  return roots;
}

export interface CorrelatedLog {
  timestamp: number;
  level?: string;
  message?: string;
  spanId?: string;
  service: string;
  attributes: Record<string, unknown>;
}

export interface GetTraceResult {
  traceId: string;
  found: boolean;
  spanTree: SpanTreeNode[];
  logs: CorrelatedLog[];
  meta: TelemetryMeta;
}

/**
 * get_trace — full span tree for one trace plus the console logs correlated to it
 * (same `traceId`), in time order.
 *
 * NOTE: the sidecar's `/api/events?traceId=` filter only *excludes* events whose
 * `traceId` differs — events with no `traceId` at all (e.g. an untraced
 * `console.log`) pass the server filter through. We re-assert the `traceId` match
 * here so a trace view only ever contains events that genuinely belong to it.
 */
export async function getTrace(
  client: SidecarClient,
  args: { traceId: string },
): Promise<GetTraceResult> {
  const { events: fetched, meta } = await loadEvents(client, { traceId: args.traceId });
  const events = fetched.filter((e) => e.data.traceId === args.traceId);
  const spans = events.filter(isSpan);
  const logs = events.filter(isLog);

  return {
    traceId: args.traceId,
    found: spans.length > 0 || logs.length > 0,
    meta,
    spanTree: buildSpanTree(spans),
    logs: logs
      .map((l) => ({
        timestamp: l.timestamp,
        level: l.data.level,
        message: l.data.message,
        spanId: l.data.spanId,
        service: l.data.serviceName,
        attributes: l.data.attributes,
      }))
      .sort((a, b) => a.timestamp - b.timestamp),
  };
}

export interface SearchLogsArgs {
  /** Datadog-style filter string, e.g. `level:error service:web OR status:ERROR !route:/health`. */
  filter?: string;
  /** Restrict to logs only (default) or include spans too. */
  includeSpans?: boolean;
  limit?: number;
}

/**
 * search_logs — query events with the same Datadog-style grammar the dashboard
 * search bar uses (`level:error`, `service:`, `status:`, `!`, `OR`, free text).
 * Defaults to logs only; set `includeSpans` to also match spans.
 *
 * Ordered by {@link byRecencyDesc}, i.e. on the "when it happened" axis (#110).
 * Sorting the raw `timestamp` was correct only while the result set was logs
 * (whose timestamp IS their emit time); with `includeSpans` the set is mixed, and
 * a span's timestamp is its INGEST stamp, so raw sorting interleaves two clocks
 * and floats a batch-flushed span above logs it actually preceded. That is
 * precisely what someone reading a search result as a timeline is misled by.
 */
export async function searchLogs(
  client: SidecarClient,
  args: SearchLogsArgs = {},
): Promise<{ results: SidecarEvent[]; count: number; meta: TelemetryMeta }> {
  const { events, meta } = await loadEvents(client, args.includeSpans ? {} : { type: 'log' });
  const filter = args.filter ?? '';
  const matched = events
    .filter((e) => matchesQuery(e, filter))
    .sort(byRecencyDesc)
    .slice(0, args.limit ?? DEFAULT_LIMIT);
  return { results: matched, count: matched.length, meta };
}

export interface ErrorSpanSummary {
  traceId?: string;
  spanId?: string;
  name?: string;
  service: string;
  route?: string;
  statusCode?: number;
  status?: string;
  message?: string;
  /** Stack trace, if captured on the span (`exception.stacktrace` / `error.stack`). */
  stack?: string;
  /**
   * Structured frames parsed from `stack` (#89) — ADDITIVE alongside `stack`,
   * present only when the stack is parseable. Positions are as-captured (source
   * maps deferred; see `stack-frames.ts`).
   */
  frames?: StackFrame[];
  /**
   * The source location that emitted the span, from OTel `code.*` attributes,
   * when the instrumentation captured it. Additive; omitted when absent.
   */
  source?: { file?: string; line?: number; column?: number; function?: string };
  /**
   * Epoch ms when the failing request STARTED — not when the sidecar ingested the
   * span (#106). Falls back to the ingest timestamp for spans with no
   * `startTimeUnixNano`. Same axis as `TraceSummary.startTime` and
   * `SpanTreeNode.startTime`, so values from the three tools are comparable.
   */
  timestamp: number;
}

function stackTrace(span: SpanEvent): string | undefined {
  const a = span.data.attributes;
  const s = a['exception.stacktrace'] ?? a['exception.stack'] ?? a['error.stack'] ?? a.stack;
  return s === undefined ? undefined : String(s);
}

/** Emitting source location from OTel `code.*` attributes, or undefined if none present. */
function codeSource(span: SpanEvent): ErrorSpanSummary['source'] | undefined {
  const a = span.data.attributes;
  const file = a['code.filepath'] ?? a['code.file.path'];
  const line = a['code.lineno'] ?? a['code.line.number'];
  const column = a['code.column'] ?? a['code.column.number'];
  const fn = a['code.function'] ?? a['code.function.name'];
  if (file === undefined && line === undefined && column === undefined && fn === undefined) {
    return undefined;
  }
  const source: ErrorSpanSummary['source'] = {};
  if (file !== undefined) source.file = String(file);
  if (line !== undefined && Number.isFinite(Number(line))) source.line = Number(line);
  if (column !== undefined && Number.isFinite(Number(column))) source.column = Number(column);
  if (fn !== undefined) source.function = String(fn);
  return source;
}

/**
 * get_errors — recent error spans (status ERROR or HTTP >= 500) with their
 * captured stack traces, newest first.
 *
 * This is the tool an agent reaches for FIRST when something breaks, so all three
 * of its time-dependent behaviors run on the span-START axis (#106), not sidecar
 * ingest time:
 *
 * 1. `withinMinutes` is a span-start window (see {@link withinWindow}).
 * 2. "Newest first" is most-recently-STARTED first, with a deterministic tiebreak
 *    ({@link byRecencyDesc}) — errors from one flush share an ingest timestamp, so
 *    an ingest sort tie-breaks on nothing and can send the agent to the wrong
 *    failure on a rerun.
 * 3. The returned `timestamp` reports when the request started.
 *
 * (3) is a visible OUTPUT-CONTRACT change and is deliberate: an agent reads that
 * value and correlates the failure against logs, traces and its own clock, and the
 * ingest stamp answers a question nobody asked ("when did the exporter flush?").
 * It also aligns this tool with `TraceSummary.startTime` (#101) and
 * `SpanTreeNode.startTime` (#103), so one clock runs through the whole surface.
 * We do NOT additionally surface the ingest stamp: nothing consumes it, the MCP's
 * output is an agent's context window, and a second time field on every error is
 * an invitation to reason on the wrong one. Cross-tool use stays safe — this value
 * is <= the old one, so feeding it to `events_since` as a cursor over-fetches
 * (returns a superset) rather than skipping events.
 */
export async function getErrors(
  client: SidecarClient,
  args: { service?: string; withinMinutes?: number; limit?: number } = {},
): Promise<{ errors: ErrorSpanSummary[]; meta: TelemetryMeta }> {
  const since = sinceFromWithinMinutes(args.withinMinutes);
  const { events, meta } = await loadEvents(
    client,
    { type: 'span', service: args.service, since },
    { windowMs: windowMsOf(args.withinMinutes) },
  );
  const errors = withinWindow(events, since)
    .filter(isSpan)
    .filter(isErrorSpan)
    .sort(byRecencyDesc)
    .slice(0, args.limit ?? DEFAULT_LIMIT)
    .map((s): ErrorSpanSummary => {
      const stack = stackTrace(s);
      const frames = parseStackFrames(stack);
      const source = codeSource(s);
      return {
        traceId: s.data.traceId,
        spanId: s.data.spanId,
        name: s.data.name,
        service: s.data.serviceName,
        route: route(s),
        statusCode: statusCode(s),
        status: s.data.status?.code,
        message: s.data.status?.message,
        stack,
        ...(frames ? { frames } : {}),
        ...(source ? { source } : {}),
        timestamp: spanStartMs(s),
      };
    });
  return { errors, meta };
}

// ---------------------------------------------------------------------------
// v1 debug loop — drive → observe → verify (issues #86, #87, #88)
// ---------------------------------------------------------------------------

export interface ReplayRequestArgs {
  /** Replay the request captured on this span. */
  spanId?: string;
  /** With `spanId`: reconstruct the request and return it WITHOUT sending it. */
  prepareOnly?: boolean;
  /** Edited replay: send exactly this request (takes precedence over `spanId`). */
  request?: {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    body?: string;
  };
}

/**
 * replay_request — the "drive" verb. Replays a captured request (by `spanId`,
 * optionally with edits, or a fully custom `request`) through the sidecar's
 * `POST /api/replay` and returns the live response, or — in `prepareOnly` mode —
 * the reconstructed request without sending it.
 *
 * PRIVACY (#60): for a *sent* replay, credentials re-authenticate server-side and
 * never reach us. For a `prepareOnly` echo the sidecar hands back the
 * reconstructed request WITH its captured credential headers, so we strip
 * `authorization`/`cookie`/`x-api-key`/`set-cookie` (and the rest of
 * SENSITIVE_HEADERS) before returning it — captured credentials must never egress
 * to the agent. Response headers of a sent replay are the replayed endpoint's own
 * and are returned as-is (that is the point of a replay).
 */
export async function replayRequest(
  client: SidecarClient,
  args: ReplayRequestArgs = {},
): Promise<ReplayResult> {
  const payload: ReplayPayload = {
    spanId: args.spanId,
    prepareOnly: args.prepareOnly,
    request: args.request,
  };
  const result = await client.replay(payload);

  // A sent replay has a `status`; a prepareOnly echo does not. Only the echo of
  // the reconstructed request may carry captured credentials, so strip there.
  const isSentResponse = typeof result === 'object' && result !== null && 'status' in result;
  if (args.prepareOnly === true && !isSentResponse) {
    return { ...result, headers: stripSensitiveHeaders(result.headers) };
  }
  return result;
}

export interface EventsSinceArgs {
  /** Return events strictly newer than this epoch-ms cursor. Omit for all history. */
  cursor?: number;
  /** `search_logs` filter grammar. */
  filter?: string;
  limit?: number;
}

export interface EventsSinceResult {
  events: SidecarEvent[];
  /** Max event timestamp seen — poll from here next to chain without gaps/dupes. */
  nextCursor: number;
  meta: TelemetryMeta;
}

/**
 * events_since — the deterministic "observe" primitive. Returns events strictly
 * newer than `cursor` (via the sidecar's `?since=` param) that match `filter`,
 * plus a `nextCursor` to poll from.
 *
 * `nextCursor` advances to the max timestamp of ALL events the window returned —
 * not just the matching ones — so a follow-up call skips the non-matching tail
 * and chaining yields no gap and no duplicate. When the window is truncated by
 * `limit`, `nextCursor` stops at the last returned event so nothing is skipped.
 * On an empty window the input `cursor` is returned unchanged. (Cursors are event
 * timestamps; two events sharing a timestamp at the boundary is the inherent
 * limit of a timestamp cursor.)
 */
export async function eventsSince(
  client: SidecarClient,
  args: EventsSinceArgs = {},
): Promise<EventsSinceResult> {
  const { events: fetched, meta } = await loadEvents(client, { since: args.cursor });
  const sorted = [...fetched].sort((a, b) => a.timestamp - b.timestamp);
  const matched = sorted.filter((e) => matchesQuery(e, args.filter ?? ''));

  const limit = args.limit ?? DEFAULT_LIMIT;
  const truncated = matched.length > limit;
  const out = truncated ? matched.slice(0, limit) : matched;

  let nextCursor: number;
  if (truncated) {
    nextCursor = out[out.length - 1].timestamp;
  } else if (sorted.length > 0) {
    nextCursor = sorted[sorted.length - 1].timestamp;
  } else {
    nextCursor = args.cursor ?? 0;
  }

  return { events: out, nextCursor, meta };
}

export interface WaitForEventArgs {
  /** `search_logs` filter grammar — the event(s) to wait for. */
  predicate: string;
  /** Max time to block, ms. Defaults to 5000, capped at 30000. */
  timeoutMs?: number;
  /** Only consider events strictly newer than this epoch-ms cursor. */
  cursor?: number;
  /** Poll interval, ms (default 250). Kept off the MCP schema; used by tests. */
  pollIntervalMs?: number;
}

export interface WaitForEventResult {
  matched: boolean;
  timedOut: boolean;
  events: SidecarEvent[];
  nextCursor: number;
  /**
   * Provenance of the LAST poll. This is where a timeout stops being ambiguous: a
   * timeout with a clean `meta` means the event genuinely never arrived, while a
   * timeout whose meta carries `no_data_in_window` means nothing was being captured
   * at all and the wait proved nothing about the app (#113).
   */
  meta: TelemetryMeta;
}

/** Default and hard cap for `wait_for_event`'s bounded poll loop. */
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const MAX_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * wait_for_event — blocks until an event matching `predicate` appears, or times
 * out. A bounded, cancellable `since`-poll loop in the MCP over `events_since`
 * (no sidecar change). `timeoutMs` is clamped to [0, 30000] so an absurd value
 * cannot spin forever; the loop always terminates at the deadline.
 *
 * TODO(v2): stream via a resume-cursor on the sidecar's `/sse`
 * (`core/src/sse-stream.ts`) instead of polling — out of scope for v1 (#87).
 */
export async function waitForEvent(
  client: SidecarClient,
  args: WaitForEventArgs,
): Promise<WaitForEventResult> {
  const timeoutMs = Math.min(
    Math.max(0, args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
    MAX_WAIT_TIMEOUT_MS,
  );
  const pollIntervalMs = Math.max(1, args.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let cursor = args.cursor;

  for (;;) {
    const { events, nextCursor, meta } = await eventsSince(client, {
      cursor,
      filter: args.predicate,
    });
    if (events.length > 0) {
      return { matched: true, timedOut: false, events, nextCursor, meta };
    }
    cursor = nextCursor;
    if (Date.now() >= deadline) {
      return { matched: false, timedOut: true, events: [], nextCursor: cursor ?? 0, meta };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }
}

const NONE_BUCKET = '(none)';

/**
 * Resolve the group/aggregate key for an event field. Reuses the same field
 * vocabulary as the matcher/facets (route, status, service, level, …); anything
 * unrecognized falls through to `data.attributes[field]`, and a genuinely absent
 * value buckets under `(none)` rather than crashing.
 */
function fieldValue(event: SidecarEvent, field: string): string {
  switch (field) {
    case 'route':
      return route(event) ?? NONE_BUCKET;
    case 'status':
      return event.data.status?.code ?? NONE_BUCKET;
    case 'statusCode':
    case 'status_code': {
      const c = statusCode(event);
      return c === undefined ? NONE_BUCKET : String(c);
    }
    case 'service':
      return event.data.serviceName || NONE_BUCKET;
    case 'level':
      return event.data.level ?? NONE_BUCKET;
    case 'name':
      return event.data.name ?? NONE_BUCKET;
    case 'kind':
      return event.data.kind ?? NONE_BUCKET;
    case 'method': {
      const m =
        event.data.attributes['http.method'] ?? event.data.attributes['http.request.method'];
      return m === undefined ? NONE_BUCKET : String(m);
    }
    case 'trace':
    case 'traceId':
      return event.data.traceId ?? NONE_BUCKET;
    case 'span':
    case 'spanId':
      return event.data.spanId ?? NONE_BUCKET;
    case 'type':
      return event.type;
  }
  const attr = event.data.attributes[field];
  return attr === undefined ? NONE_BUCKET : String(attr);
}

export interface AggregateArgs {
  /** Event field to group by (route, status, statusCode, service, level, or any attribute). */
  groupBy: string;
  /** `search_logs` filter grammar to narrow before grouping. */
  filter?: string;
  withinMinutes?: number;
}

export interface AggregateResult {
  groupBy: string;
  groups: Array<{ key: string; count: number }>;
  meta: TelemetryMeta;
}

/**
 * aggregate — counts matching events grouped by a span/log field. Pure reduction
 * over `loadEvents` (redaction inherited, #60). Groups are returned largest-first.
 *
 * `withinMinutes` is a WHEN-IT-HAPPENED window (#108): span start for spans, emit
 * time for logs. See {@link eventTimeMs} for why those are the same axis, and
 * {@link withinWindow} for why re-filtering the sidecar's ingest-axis superset is
 * exact and free.
 */
export async function aggregate(
  client: SidecarClient,
  args: AggregateArgs,
): Promise<AggregateResult> {
  const since = sinceFromWithinMinutes(args.withinMinutes);
  const { events: loaded, meta } = await loadEvents(
    client,
    { since },
    { windowMs: windowMsOf(args.withinMinutes) },
  );
  const events = withinWindow(loaded, since);
  const matched = events.filter((e) => matchesQuery(e, args.filter ?? ''));

  const counts = new Map<string, number>();
  for (const e of matched) {
    const key = fieldValue(e, args.groupBy);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const groups = [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  return { groupBy: args.groupBy, groups, meta };
}

/** The comparison an `assert` checks the matched count against. Provide exactly one. */
export interface AssertExpect {
  count?: number;
  min?: number;
  max?: number;
  exists?: boolean;
}

export interface AssertArgs {
  /** `search_logs` filter grammar — the events to count. */
  filter: string;
  expect: AssertExpect;
  withinMinutes?: number;
}

export interface AssertResult {
  pass: boolean;
  actual: number;
  /** First matching event (redacted), when there is one. */
  sample?: SidecarEvent;
  /**
   * Provenance (#113). Load-bearing on THIS tool above all others: `assert` is what
   * an agent calls to decide whether a fix worked, and `{ exists: false }` PASSES on
   * an empty result. So a sidecar holding no telemetry at all makes every
   * absence-assertion pass — a green light produced by measuring nothing. Check
   * `meta.notices` before trusting a pass.
   */
  meta: TelemetryMeta;
}

function evaluateExpect(actual: number, expect: AssertExpect): boolean {
  if (expect.exists !== undefined) return expect.exists ? actual > 0 : actual === 0;
  let pass = true;
  let checked = false;
  if (expect.count !== undefined) {
    pass = pass && actual === expect.count;
    checked = true;
  }
  if (expect.min !== undefined) {
    pass = pass && actual >= expect.min;
    checked = true;
  }
  if (expect.max !== undefined) {
    pass = pass && actual <= expect.max;
    checked = true;
  }
  // No expectation supplied → nothing to assert; treat as a failed (unmet) check.
  return checked ? pass : false;
}

/**
 * assert — the "verify" verb. Counts events matching `filter` and evaluates the
 * count against `expect` ({count}/{min}/{max}/{exists}), returning a boolean the
 * agent can branch on plus the actual count and a (redacted) sample. Pure
 * reduction over `loadEvents` (redaction inherited, #60).
 *
 * Named `assertTelemetry` to avoid shadowing Node's `assert`; registered as the
 * `assert` MCP tool.
 *
 * `withinMinutes` is a WHEN-IT-HAPPENED window (#108) — span start for spans, emit
 * time for logs ({@link eventTimeMs}). This tool is the one where the axis is
 * load-bearing rather than cosmetic: it is what an agent calls to decide whether a
 * fix WORKED, so a window on the wrong axis does not raise an error, it silently
 * flips a pass into a fail or a fail into a pass. The classic case: a pre-fix
 * request that started 9 minutes ago but only flushed 1 minute ago sits inside an
 * ingest window and outside the real one, and reports a working fix as broken.
 * `sample` is likewise the most recently STARTED match, not the last ingested.
 */
export async function assertTelemetry(
  client: SidecarClient,
  args: AssertArgs,
): Promise<AssertResult> {
  const since = sinceFromWithinMinutes(args.withinMinutes);
  const { events: loaded, meta } = await loadEvents(
    client,
    { since },
    { windowMs: windowMsOf(args.withinMinutes) },
  );
  const events = withinWindow(loaded, since);
  const matched = events.filter((e) => matchesQuery(e, args.filter)).sort(byRecencyDesc);

  const actual = matched.length;
  return {
    pass: evaluateExpect(actual, args.expect),
    actual,
    sample: matched[0],
    meta,
  };
}

// ---------------------------------------------------------------------------
// v2 depth — describe the query surface, scope parallel-safe repros (#89/#90/#91)
// ---------------------------------------------------------------------------

/** A facet as returned by `describe_telemetry`: values are capped, counts are not. */
export interface BoundedFacet extends Facet {
  /** Distinct values that EXIST, before the `valueLimit` cap. Always exact. */
  totalValues: number;
  /** True when `values` is a prefix of the real list. */
  truncated: boolean;
}

export interface DescribeTelemetryResult {
  /** Distinct service names known to the sidecar (`/api/services`). */
  services: string[];
  /** Facets (services, routes, attribute keys) with observed values + counts. */
  facets: BoundedFacet[];
  meta: TelemetryMeta;
}

export interface DescribeTelemetryArgs {
  /** Return only this facet key (e.g. `route`, `rpc.procedure`) instead of all of them. */
  facet?: string;
  /** Max values per facet (default 20). Counts and `totalValues` stay exact. */
  valueLimit?: number;
}

/** Default cap on values returned per facet. */
const DEFAULT_FACET_VALUE_LIMIT = 20;

/**
 * `rpc.procedure` as a NAMED facet (#116), computed here rather than by
 * `deriveFacets`.
 *
 * It cannot come from the shared derivation: that treats anything not explicitly
 * named as a generic attribute and DROPS attributes with more than 20 distinct
 * values as high-cardinality noise. A real tRPC app has far more procedures than
 * that — the sibling app has 68 — so the facet would vanish on exactly the codebases
 * this issue is about. Naming it exempts it from the cardinality cap, which is safe
 * now only because #113 bounds the value list; before that, adding this facet would
 * have made the output-limit blowout worse.
 *
 * `deriveFacets` itself is deliberately untouched: it is a hand-kept mirror of
 * `@nextdog/ui`'s copy, guarded byte-for-byte by `facets-parity.test.ts`.
 */
function rpcProcedureFacet(events: SidecarEvent[]): Facet[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    const value = e.data.attributes?.[RPC_PROCEDURE_ATTR];
    if (value === undefined || value === null || value === '') continue;
    const key = String(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size === 0) return [];
  return [
    {
      key: RPC_PROCEDURE_ATTR,
      label: 'RPC Procedure',
      values: [...counts.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
    },
  ];
}

/**
 * describe_telemetry — introspect the filterable surface so the agent can
 * discover valid `service:` / `route:` / attribute tokens before querying,
 * instead of guessing. Facets are derived from the SAME reduction the dashboard
 * facet drawer uses ({@link deriveFacets}), which carries the sensitive /
 * high-cardinality DENY-LIST across verbatim — so this introspection tool can't
 * become a credential-leak side channel. Events are read through `loadEvents`, so
 * credential headers are already stripped before faceting (#60).
 *
 * BOUNDED OUTPUT (#113): on a real app's telemetry volume this returned every
 * distinct value of every facet and blew the MCP tool-output limit, so the one tool
 * whose entire job is orientation-before-guessing was unusable exactly when it was
 * needed. Values are now capped per facet, `facet` narrows to a single key, and
 * `valueLimit` pages deeper.
 *
 * The cap is on VALUES ONLY. `totalValues` and every `count` remain exact, so the
 * shape of the data is never misreported — truncation loses detail, it must never
 * silently understate a distribution. That distinction is the same one this whole
 * issue is about: a partial answer has to announce that it is partial.
 */
export async function describeTelemetry(
  client: SidecarClient,
  args: DescribeTelemetryArgs = {},
): Promise<DescribeTelemetryResult> {
  const [{ events, meta }, services] = await Promise.all([loadEvents(client), client.services()]);

  const valueLimit = Math.max(1, args.valueLimit ?? DEFAULT_FACET_VALUE_LIMIT);
  const all = [...deriveFacets(events), ...rpcProcedureFacet(events)];
  const selected = args.facet ? all.filter((f) => f.key === args.facet) : all;

  const facets: BoundedFacet[] = selected.map((f) => ({
    ...f,
    values: f.values.slice(0, valueLimit),
    totalValues: f.values.length,
    truncated: f.values.length > valueLimit,
  }));

  const truncatedKeys = facets.filter((f) => f.truncated).map((f) => f.key);
  const finalMeta = truncatedKeys.length
    ? withNotice(
        meta,
        notice(
          'results_truncated',
          `Truncated facets: ${truncatedKeys.join(', ')}. Re-query with ` +
            `{ facet: "<key>", valueLimit: <n> } to see more.`,
        ),
      )
    : meta;

  return { services, facets, meta: finalMeta };
}

/**
 * Run scoping (#91) — STAMPING MECHANISM: Option A (header, zero core change).
 *
 * `begin_run` hands back a `x-nextdog-run: <label>` header; the agent drives the
 * repro with `replay_request({ request: { headers: { 'x-nextdog-run': label } } })`.
 * The framework adapter already records every request header as a
 * `http.request.header.<name>` span attribute (`@nextdog/node`
 * `exporter.ts` → `http.request.header.x-nextdog-run`), so the driven request's
 * resulting span is stamped WITHOUT any sidecar/core change. `get_run` then filters
 * events on that attribute. Option B (sidecar echoes a correlation attribute onto
 * the replay's span) would need a core replay-path change, so Option A wins on
 * "least/no core change". The label attribute is non-sensitive, so it survives the
 * #60 egress redactor — exactly what lets `get_run` filter on it.
 *
 * No persisted state / no user-data writes: `begin_run` is a pure handle, `get_run`
 * a pure read+filter. Graceful fallback: an unstamped driven request simply yields
 * an empty run, never a crash.
 */
export const RUN_HEADER = 'x-nextdog-run';
/** Span attribute the adapter records the run header under. */
export const RUN_ATTR = `http.request.header.${RUN_HEADER}`;

export interface BeginRunArgs {
  /** Optional caller-chosen label; a collision-resistant one is generated if omitted. */
  label?: string;
}

export interface BeginRunResult {
  label: string;
  /** Add this header to the `replay_request` you drive the repro with, to stamp it. */
  header: Record<string, string>;
  /** The span attribute `get_run` filters on (for reference). */
  attribute: string;
  startedAt: number;
}

function generateLabel(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `run-${Date.now().toString(36)}-${rand}`;
}

/**
 * begin_run — start a correlation scope for a parallel-safe repro. Returns the
 * label and the `x-nextdog-run` header to stamp driven `replay_request`s with.
 * Stateless: the label is the correlation key, so `get_run` works even across
 * processes and needs no prior `begin_run`.
 */
export async function beginRun(args: BeginRunArgs = {}): Promise<BeginRunResult> {
  const label = args.label && args.label.trim().length > 0 ? args.label : generateLabel();
  return {
    label,
    header: { [RUN_HEADER]: label },
    attribute: RUN_ATTR,
    startedAt: Date.now(),
  };
}

export interface GetRunArgs {
  /** The run label to scope to (from `begin_run`). */
  label: string;
}

export interface GetRunResult {
  label: string;
  events: SidecarEvent[];
  count: number;
  meta: TelemetryMeta;
}

/** True if an event was stamped with exactly this run label. */
function eventInRun(event: SidecarEvent, label: string): boolean {
  const a = event.data.attributes;
  // Exact equality (not the matcher's substring attr semantics) so a prefix run
  // label — `run-1` vs `run-12` — can never bleed across overlapping runs.
  return String(a[RUN_ATTR] ?? '') === label || String(a[RUN_HEADER] ?? '') === label;
}

/**
 * get_run — return only the events belonging to a labeled run, newest first.
 * Reads through `loadEvents` (redaction inherited, #60) and filters by the run
 * attribute; an unknown/never-stamped label yields an empty run rather than an error.
 *
 * "Newest first" is on the WHEN-IT-HAPPENED axis (#107), which matters more here
 * than anywhere else in the family: a single run's spans almost always flush in one
 * export batch, so they share one ingest timestamp, an ingest sort tie-breaks on
 * NOTHING, and the order degrades to however the sidecar happened to return them —
 * arbitrary, and free to differ between two reads of the same run. Run scoping
 * exists precisely to be reliable when recency ordering is not, so that is the one
 * thing it cannot be.
 *
 * A run is MIXED: it can contain logs as well as spans. Logs are not part of this
 * defect family (their timestamp is already the emit time), so {@link eventTimeMs}
 * resolves each type on its own field and both land on one comparable axis instead
 * of assuming every event has a `startTimeUnixNano`. {@link byRecencyDesc} then
 * breaks genuine same-millisecond ties on an intrinsic key, so repeated calls agree.
 */
export async function getRun(client: SidecarClient, args: GetRunArgs): Promise<GetRunResult> {
  const { events: loaded, meta } = await loadEvents(client);
  const events = loaded.filter((e) => eventInRun(e, args.label)).sort(byRecencyDesc);

  // An unmatched label is the single most misleading empty result on this surface
  // (#113). `begin_run` → drive traffic → `get_run` returns `[]` reads as "the run
  // produced nothing", but the far likelier cause is that the request was never
  // STAMPED: run scoping depends on the x-nextdog-run header being recorded as a
  // span attribute, which only happens on instrumented SERVER request spans and
  // notably NOT on server-component page routes. The traffic happened, the spans
  // exist, and the run is empty anyway. Say so rather than let it read as a finding.
  const finalMeta = events.length === 0 ? withNotice(meta, notice('run_label_unmatched')) : meta;

  return { label: args.label, events, count: events.length, meta: finalMeta };
}
