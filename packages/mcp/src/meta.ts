/**
 * Result provenance for every event-reading tool (issue #113).
 *
 * THE PRINCIPLE: an error must be distinguishable from an empty result. "Empty"
 * means *I looked and there was nothing* — a real finding. An error means *I could
 * not look*. Collapsing the two is the root defect #113 reports, and it is worse
 * than an outage: a human reads a blank dashboard as suspicious, but an agent reads
 * an empty result set as a legitimate answer, so it reports a false negative with
 * confidence and moves on. An observability tool that lies by omission is worse than
 * one that is simply down, because the failure is invisible and self-confirming.
 *
 * A hard failure (sidecar unreachable, non-2xx, unparseable body) already throws
 * {@link import('./client').SidecarUnavailableError} and surfaces as an MCP tool
 * error, which is loud and correct. What this module covers is the WEAKER and more
 * dangerous case: the sidecar answers successfully, but the answer is empty for a
 * STRUCTURAL reason rather than a factual one —
 *
 *   - nothing was ever captured, so there was nothing to match;
 *   - the requested window predates the sidecar's own start, so part of it was
 *     never observed by anyone (the #112 idle-shutdown aftermath);
 *   - a run label was never stamped onto any captured request.
 *
 * Each of those returns `[]` and is indistinguishable from a real negative unless
 * the result says so.
 *
 * WHY A TYPE AND NOT A CONVENTION: `TelemetryMeta` is a REQUIRED field on every
 * reading tool's result, and `loadEvents` returns {@link TelemetryRead} rather than
 * a bare array. A new tool therefore cannot compile without threading provenance
 * through — the compiler enforces it instead of a reviewer having to remember. This
 * mirrors the existing `loadEvents` chokepoint that makes #60 redaction unforgettable.
 *
 * HOW A CONSUMER READS IT: `notices` is the discriminator. An empty result with NO
 * notices is a trustworthy negative. An empty result WITH notices is not a finding
 * at all. Keeping genuine negatives clean is what makes the signal worth reading —
 * if every empty answer were flagged, the flag would carry no information.
 */

export type NoticeCode =
  /** The query examined zero events, so an empty result says nothing about the query. */
  | 'no_data_in_window'
  /** The requested window extends before the sidecar started; that stretch was never captured. */
  | 'sidecar_restarted_within_window'
  /** A run label matched nothing — possibly never stamped rather than genuinely empty. */
  | 'run_label_unmatched'
  /** Output was capped to stay inside the MCP tool-output limit; more values exist. */
  | 'results_truncated';

export interface Notice {
  code: NoticeCode;
  /** Prose aimed at an autonomous consumer: what is uncertain, and what to do next. */
  message: string;
}

export interface TelemetryMeta {
  /**
   * How many events this query actually examined, BEFORE filtering. The single most
   * useful number for judging an empty result: `0` means the answer is "nothing was
   * captured", not "your filter matched nothing".
   */
  eventsScanned: number;
  /** Epoch-ms bounds of the data actually examined. Absent when nothing was scanned. */
  observedFrom?: number;
  observedTo?: number;
  /** Sidecar process uptime in seconds at query time; absent if `/health` did not answer. */
  sidecarUptimeSec?: number;
  /**
   * Structural reasons this result may not mean what it appears to. EMPTY is the
   * good case: it certifies that an empty result is a real negative.
   */
  notices: Notice[];
}

/** An event fetch plus the provenance of that fetch. Returned by `loadEvents`. */
export interface TelemetryRead<T> {
  events: T[];
  meta: TelemetryMeta;
}

const NOTICE_MESSAGES: Record<NoticeCode, string> = {
  no_data_in_window:
    'This query examined ZERO events, so an empty result is not a finding — nothing was ' +
    'captured to match against. Treat it as "no telemetry", not as "no such events". ' +
    'Common causes: the app has not been exercised since the sidecar started, the dev ' +
    'server is running without NextDog enabled, or the sidecar restarted (see uptime). ' +
    'Drive some traffic and query again before concluding anything.',
  sidecar_restarted_within_window:
    'The sidecar started more recently than the window you asked about, so part of that ' +
    'window was never observed by anyone — telemetry emitted while it was down was not ' +
    'captured. An empty or thin result here may reflect the gap rather than your app. ' +
    'Set NEXTDOG_IDLE_MS=0 to stop the sidecar idling out mid-session (see #112).',
  run_label_unmatched:
    'This run label matched zero captured requests. That may mean the run is genuinely ' +
    'empty, but it more often means the request was never stamped: run scoping relies on ' +
    'the x-nextdog-run header being recorded as a span attribute, and headers are only ' +
    'captured on instrumented SERVER request spans. Notably they are NOT captured on ' +
    'server-component page routes, so driving a page render rather than an API route ' +
    'yields an empty run even though the traffic happened. Verify with a tool that does ' +
    'not depend on run scoping (list_recent_traces or search_logs) before concluding the ' +
    'run produced nothing.',
  results_truncated:
    'Output was capped to stay inside the MCP tool-output limit. The counts reported are ' +
    'complete, but the value lists are not — narrow with the facet parameter, or raise ' +
    'valueLimit, to see the rest.',
};

export function notice(code: NoticeCode, detail?: string): Notice {
  const base = NOTICE_MESSAGES[code];
  return { code, message: detail ? `${base} ${detail}` : base };
}

/**
 * Build the provenance for a completed read.
 *
 * `windowMs` is the `withinMinutes` window the caller asked for, in ms, or
 * `undefined` for "all history". It is what makes the restart check meaningful: a
 * sidecar that started 20s ago cannot answer a 10-minute question, but it can
 * perfectly well answer a 10-second one.
 */
export function buildMeta(
  eventTimes: number[],
  opts: { uptimeSec?: number; windowMs?: number } = {},
): TelemetryMeta {
  const notices: Notice[] = [];
  const eventsScanned = eventTimes.length;

  // Callers pass the WHEN-IT-HAPPENED axis (span start for spans, emit time for
  // logs), not the sidecar's ingest stamp — the same axis every tool orders and
  // windows on. Keeping meta.ts free of that resolution is why this takes numbers.
  let observedFrom: number | undefined;
  let observedTo: number | undefined;
  for (const t of eventTimes) {
    if (observedFrom === undefined || t < observedFrom) observedFrom = t;
    if (observedTo === undefined || t > observedTo) observedTo = t;
  }

  if (eventsScanned === 0) notices.push(notice('no_data_in_window'));

  // "All history" (no window) is deliberately NOT flagged on uptime alone: the
  // sidecar persists to disk and rehydrates across restarts, so an unbounded query
  // still sees older events. The gap only becomes a claim we can make when the
  // caller named a window that provably reaches back past the process start.
  const { uptimeSec, windowMs } = opts;
  if (uptimeSec !== undefined && windowMs !== undefined && uptimeSec * 1000 < windowMs) {
    notices.push(
      notice(
        'sidecar_restarted_within_window',
        `Sidecar uptime is ${Math.round(uptimeSec)}s; you asked about the last ${Math.round(
          windowMs / 1000,
        )}s.`,
      ),
    );
  }

  return {
    eventsScanned,
    ...(observedFrom !== undefined ? { observedFrom } : {}),
    ...(observedTo !== undefined ? { observedTo } : {}),
    ...(uptimeSec !== undefined ? { sidecarUptimeSec: uptimeSec } : {}),
    notices,
  };
}

/** Append a notice to an existing meta, returning a new object. */
export function withNotice(meta: TelemetryMeta, n: Notice): TelemetryMeta {
  return { ...meta, notices: [...meta.notices, n] };
}
