/**
 * RPC-mount route resolution (issue #116).
 *
 * THE DEFECT: on Next.js App Router, every tRPC procedure is served by one
 * catch-all handler at `app/api/trpc/[trpc]/route.ts`. Next names the span after the
 * route PATTERN, so an entire API collapses to a single identity:
 *
 *     48  "executing api route (app) /api/trpc/[trpc]"
 *     46  "POST /api/trpc/[trpc]"
 *      2  "GET /api/trpc/[trpc]"
 *
 * 96 spans, one name. Route grouping — the one capability the MCP does better than
 * grep, because a raw log line carries no route and the correlation IS the product —
 * returns a single row for the whole application. `aggregate` by route is useless,
 * and `list_recent_traces --route` cannot select an operation.
 *
 * THIS IS A SURFACING PROBLEM, NOT A CAPTURE PROBLEM. The procedure was captured all
 * along, in `http.target`: `/api/trpc/auth.login`, `/api/trpc/challenges.invite`, …
 * The pattern is the identity Next assigns; the concrete segment is where the whole
 * meaning lives. So the fix reads what is already there rather than capturing more.
 *
 * WHY THIS IS NOT IN THE CAPTURE PATH (`@nextdog/node`'s exporter):
 *
 *   1. The data is already captured — capture needs no change, and a capture-time
 *      fix would only benefit telemetry recorded AFTER the upgrade, while this
 *      resolves retroactively over the 24h of history already on disk.
 *   2. The exporter ships inside every user's dev server, where weight is a stated
 *      constraint. Framework-shaped naming rules do not belong there.
 *   3. Rewriting attributes at capture would be lossy and irreversible: the original
 *      `http.route` is what Next actually matched, and a later reader may need it.
 *      Resolving on read keeps the raw record intact on disk.
 *
 * WHY IT IS NOT A tRPC ADAPTER EITHER: there is no tRPC dependency here — not a
 * runtime one, not even a type import. The rule is a string operation over OTel
 * attributes NextDog already stores. An adapter would be a package, a publish-order
 * entry and a version to keep in step, all to hold one pure function that needs
 * nothing from tRPC itself. It would also require the user to install and configure
 * it, and zero-config is the product.
 *
 * WHY ORDINARY ROUTES CANNOT DEGRADE — the load-bearing constraint. The tempting
 * general rule, "resolve every dynamic segment from the concrete path", is WRONG: it
 * would turn `/users/[id]` into `/users/1`, `/users/2`, `/users/3` … and destroy
 * exactly the grouping this issue exists to restore, for every REST app, in exchange
 * for fixing tRPC. The two cases are genuinely different:
 *
 *   - `/users/[id]`      — the PATTERN is the operation; the segment is DATA.
 *   - `/api/trpc/[trpc]` — the pattern is a mount point; the SEGMENT is the operation.
 *
 * Nothing in the path shape distinguishes them, so we key on the placeholder NAME
 * instead. Only a segment named `trpc` is treated as an RPC mount, which is the
 * convention every tRPC-on-Next.js setup uses (`[trpc]`, or `[...trpc]`). Any other
 * dynamic segment is left untouched, so a non-tRPC app sees byte-identical behaviour
 * and nobody has to know what tRPC is or configure anything.
 */

/** Attribute bag as it arrives from the sidecar. */
export type Attributes = Record<string, unknown>;

/**
 * A dynamic Next.js segment whose placeholder is named `trpc` — `[trpc]` or the
 * catch-all `[...trpc]`. Deliberately NOT "any dynamic segment": see the header.
 */
const RPC_MOUNT_SEGMENT = /^\[\.{0,3}trpc\]$/i;

export interface ResolvedRpcRoute {
  /** The route with the mount placeholder replaced, e.g. `/api/trpc/auth.login`. */
  route: string;
  /** The procedure path itself, e.g. `auth.login`. */
  procedure: string;
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

/** The concrete request path, from whichever attribute carries it, query stripped. */
function concretePath(attributes: Attributes): string {
  const raw =
    str(attributes['http.target']) ||
    str(attributes['url.path']) ||
    str(attributes['http.url']) ||
    str(attributes['url.full']);
  if (!raw) return '';
  const withoutQuery = raw.split(/[?#]/, 1)[0];
  // `http.url` / `url.full` are absolute; reduce to a path so segment indices line
  // up with the route pattern's.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(withoutQuery)) {
    try {
      return new URL(withoutQuery).pathname;
    } catch {
      return '';
    }
  }
  return withoutQuery;
}

/**
 * Resolve an RPC mount to its concrete procedure, or `undefined` when the span is
 * not an RPC mount — which is the overwhelmingly common case and must stay free.
 *
 * A BATCHED call (`?batch=1` with `auth.me,auth.session`) keeps its comma-joined
 * form. That is honest rather than lazy: it really was ONE http request carrying two
 * procedures, and splitting it would invent request counts that never happened.
 */
export function resolveRpcRoute(attributes: Attributes): ResolvedRpcRoute | undefined {
  const pattern = str(attributes['http.route']);
  if (!pattern) return undefined;

  const patternSegments = pattern.split('/');
  const mountIndex = patternSegments.findIndex((s) => RPC_MOUNT_SEGMENT.test(s));
  if (mountIndex === -1) return undefined;

  const path = concretePath(attributes);
  if (!path) return undefined;

  const pathSegments = path.split('/');
  const isCatchAll = patternSegments[mountIndex].startsWith('[...');
  // A catch-all swallows the remainder of the path; a single dynamic segment takes
  // exactly one. Either way the procedure is what actually filled the placeholder.
  const procedure = (
    isCatchAll ? pathSegments.slice(mountIndex).join('/') : (pathSegments[mountIndex] ?? '')
  ).trim();
  if (!procedure) return undefined;

  const resolvedSegments = [...patternSegments.slice(0, mountIndex), procedure];
  return { route: resolvedSegments.join('/'), procedure };
}

/** Span attribute the resolved procedure is published under. */
export const RPC_PROCEDURE_ATTR = 'rpc.procedure';

/**
 * Return an event with RPC attribution resolved, or the event unchanged when it is
 * not an RPC mount.
 *
 * Applied at the `loadEvents` chokepoint, this is what makes ONE rule reach the whole
 * surface: `route()`, the `route:` filter token in `matcher.ts`, `aggregate`'s
 * grouping, `list_recent_traces`'s filter and the facet derivation all read
 * `http.route`, so normalizing it once fixes every one of them without a
 * framework-specific branch in any of them.
 *
 * `http.route.pattern` preserves what Next actually matched, so nothing is lost and
 * an agent can still group by mount if it wants to. The span NAME is rewritten only
 * by substituting the pattern where it literally appears, which upgrades both of
 * Next's forms (`POST /api/trpc/[trpc]` and `executing api route (app)
 * /api/trpc/[trpc]`) without inventing a name for anything else.
 */
export function resolveEventRpcRoute<E extends { data: { name?: string; attributes: Attributes } }>(
  event: E,
): E {
  const attributes = event.data.attributes;
  if (!attributes) return event;

  const resolved = resolveRpcRoute(attributes);
  if (!resolved) return event;

  const pattern = str(attributes['http.route']);
  const name = event.data.name;

  return {
    ...event,
    data: {
      ...event.data,
      ...(name && pattern && name.includes(pattern)
        ? { name: name.split(pattern).join(resolved.route) }
        : {}),
      attributes: {
        ...attributes,
        'http.route': resolved.route,
        'http.route.pattern': pattern,
        [RPC_PROCEDURE_ATTR]: resolved.procedure,
      },
    },
  };
}
