# @nextdog/mcp

A **read-only [MCP](https://modelcontextprotocol.io) server** that lets an AI coding
agent — Claude Code, Cursor, Claude Desktop — query your **live local NextDog
telemetry** while you debug. Instead of copy-pasting logs and stack traces into the
chat, the agent reads the actual span tree and correlated error logs straight from
the running NextDog sidecar.

> *"Why did `POST /api/checkout` just 500?"* → the agent calls `get_errors`, then
> `get_trace`, and reasons over the real spans + logs.

It is a tiny local **stdio** process. No network egress, no account, no recurring
cost. Read-only: it never mutates sidecar state.

## Tools

| Tool | What it does |
| --- | --- |
| `list_recent_traces` | Recent request traces, newest first. Optional `route` (substring), `status` (`ERROR`/`OK` or an HTTP code like `500`), `service`, `withinMinutes`, `errorsOnly`, `limit`. |
| `get_trace` | Full span tree for one `traceId` + the console logs correlated to it, in time order. |
| `search_logs` | Search telemetry with the **same Datadog-style grammar the dashboard search bar uses** — `level:error`, `service:web`, `status:ERROR`, `route:/api`, `!` / `-` negation, `OR` groups, free text. Logs only by default; set `includeSpans: true` to also match spans. |
| `get_errors` | Recent error spans (status `ERROR` or HTTP ≥ 500) with captured stack traces. Optional `service`, `withinMinutes`, `limit`. The returned `timestamp` is when the request **started**. |

### tRPC and other catch-all mounts

On Next.js App Router every tRPC procedure is served by one catch-all handler, so
Next names every span after the route **pattern** — `/api/trpc/[trpc]`. Left alone,
an entire API groups into a single row and route-based analysis stops working.

NextDog resolves those automatically. A span whose route pattern contains a
`[trpc]` / `[...trpc]` segment is attributed by the **procedure** already present in
`http.target`:

| Field | Value |
| --- | --- |
| `route` | `/api/trpc/auth.login` (was `/api/trpc/[trpc]`) |
| `rpc.procedure` | `auth.login` |
| `http.route.pattern` | `/api/trpc/[trpc]` — what Next actually matched, preserved |

So `aggregate` by `route` or by `rpc.procedure` gives one row per operation,
`search_logs route:auth.login` selects a single procedure, and span names read
`POST /api/trpc/auth.login`.

**Nothing to configure, and no effect on non-tRPC apps.** Only a placeholder named
`trpc` is treated as an RPC mount. Ordinary dynamic segments are left exactly as
they are — `/users/[id]` stays `/users/[id]` and does **not** explode into
`/users/1`, `/users/2`, … For `/users/[id]` the pattern is the operation and the
segment is data; for `/api/trpc/[trpc]` the segment *is* the operation. That is the
whole distinction, and it is why the rule keys on the placeholder name rather than
resolving every dynamic segment.

A batched tRPC call keeps its comma-joined procedure list, because it genuinely was
one HTTP request carrying several procedures.

### Trusting an empty result (`meta`)

**An error is never reported as an empty result.** If the sidecar cannot be reached,
every tool raises a tool error — it never returns `[]`. Empty means *I looked and
there was nothing*; an error means *I could not look*.

Some empty answers are still not findings, though, because the sidecar answered but
had nothing useful to answer with. So **every event-reading tool returns a `meta`
block**:

| Field | Meaning |
| --- | --- |
| `eventsScanned` | Events examined before filtering. **`0` means an empty result says nothing about your query.** |
| `observedFrom` / `observedTo` | Epoch-ms bounds of the data actually examined. |
| `sidecarUptimeSec` | Sidecar process uptime, to sanity-check any answer. |
| `notices` | Structural reasons this result may not mean what it looks like. |

`notices` is the discriminator:

- **empty result + `notices: []`** → a trustworthy negative. The thing really is not there.
- **empty result + notices** → not a finding. Read the notice and re-query.

Notice codes: `no_data_in_window` (nothing was captured at all),
`sidecar_restarted_within_window` (your window predates the sidecar's own start, so
part of it was never observed — see [idle shutdown](#if-the-sidecar-disappears-mid-session-idle-shutdown)),
`run_label_unmatched` (a run label matched nothing, often because the request was
never stamped), `results_truncated` (output capped; counts are still exact).

Genuine negatives stay clean — if every empty answer were flagged, the flag would
carry no information.

> `assert` is where this matters most: `expect: { exists: false }` **passes** on an
> empty result, so a sidecar holding no telemetry makes every absence-assertion pass.
> Check `meta.notices` before trusting a green light.

### Time semantics

Every tool that orders results or takes a `withinMinutes` window resolves time as
**when the thing happened**, not when the sidecar ingested it:

- **Spans** use the OTel span start (`startTimeUnixNano`). The sidecar stamps spans
  on arrival, and a whole export batch lands with one timestamp — so ingest time
  can't tell apart two requests that flushed together, and it lags the real start
  by the request's own duration plus up to one batch-processor delay.
- **Logs** use their own emit timestamp, which is already the time they happened.

So `withinMinutes: 5` on a mixed query means "spans that started in the last 5
minutes, plus logs emitted in the last 5 minutes." A slow request that began 9
minutes ago and logged 2 minutes ago is outside the window while its log is inside
it — both readings are correct on the axis each event carries.

Ordering ties (same millisecond) break on a stable, intrinsic key, so repeated calls
return the same order.

### Filter grammar (`search_logs`)

The grammar is ported verbatim from the dashboard, so a query returns the same
results you'd see typing it into the NextDog search bar:

- **Facets:** `level:`, `service:`, `route:`, `status:`, `statusCode:`, `name:`,
  `message:`, `kind:`, `type:`, `trace:`/`traceId:`, `span:`/`spanId:`, `runtime:`,
  plus any span attribute key. Exact match for `level`/`service`/`status`/`kind`;
  substring for `route`/`name`/`message`/attributes.
- **Free text:** a bare term matches across name, message, service, level, status,
  and attribute values.
- **Negation:** `!level:debug` or `-service:web`.
- **OR groups:** `level:error OR level:warn`. Tokens are AND-ed; `OR`-joined tokens
  form one group (groups AND'd, tokens within a group OR'd).

Example: `level:error OR status:ERROR !route:/health`

## Requirements / data source

This server reads **live** from the NextDog sidecar's HTTP API (default
`http://localhost:6789`). **The sidecar must be running** — it normally starts
automatically inside your dev server via the framework adapter
(`@nextdog/next` / `@nextdog/nuxt` / `@nextdog/sveltekit`). If the sidecar is not
reachable, every tool returns a clear error telling you to start your dev server
(it does not crash the agent).

Set `NEXTDOG_URL` to point at a non-default address.

### If the sidecar disappears mid-session (idle shutdown)

The sidecar is a **separate process from your dev server, with its own lifecycle**.
It self-shuts-down after 60s of inactivity. Reading through this MCP server counts
as activity, so an ordinary session keeps it alive — but a long silent pause with no
queries, no traffic and no open dashboard can still let the window elapse.

If tools start failing to connect partway through a session, that is the likely
cause. Restart your dev server to respawn the sidecar, and disable the timer for the
rest of the session:

```bash
NEXTDOG_IDLE_MS=0 pnpm dev
```

A connection failure is reported as a **tool error**, never as an empty result — an
empty result always means "I looked and there was nothing", never "I could not
look". See `meta.notices` on every tool result for the weaker version of the same
signal (e.g. telemetry that predates a sidecar restart).

> **Reading history after the dev server stops** — NextDog also persists telemetry
> as NDJSON at `~/.nextdog/data` (24h retention). A FileStore-direct fallback that
> reads that file when the sidecar is down is a planned follow-up; today this server
> uses the HTTP path only.

## Install & register

Install in your project (or use `npx`):

```bash
pnpm add -D @nextdog/mcp
```

### Claude Code / Cursor — `.mcp.json`

Add a `.mcp.json` at your project root (Claude Code and Cursor both read this):

```json
{
  "mcpServers": {
    "nextdog": {
      "command": "npx",
      "args": ["-y", "@nextdog/mcp"],
      "env": {
        "NEXTDOG_URL": "http://localhost:6789"
      }
    }
  }
}
```

If you installed it as a dev dependency, you can point at the local bin instead:

```json
{
  "mcpServers": {
    "nextdog": {
      "command": "nextdog-mcp"
    }
  }
}
```

### Claude Desktop

Add the same server block to `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "nextdog": {
      "command": "npx",
      "args": ["-y", "@nextdog/mcp"]
    }
  }
}
```

Restart the client; the four NextDog tools then appear to the agent.

## Privacy

These tools surface **whatever the sidecar already returns**, which may include
captured request/response bodies and query params held in span attributes.

**Credential headers are redacted by default.** The MCP server is an egress
surface, so every event it returns is routed through a shared redactor that strips
credential-bearing headers (`authorization`, `proxy-authorization`, `x-api-key`,
`x-auth-token`, `cookie`, `set-cookie`). NextDog stores those headers locally so
one-click **Replay** can re-authenticate, but they never reach the agent. Other
captured content — bodies, SQL, non-credential headers, query params — is surfaced
as-is: if it contains secrets, that exposure exists in the dashboard today and
reaches the agent here the same way.

## Programmatic use

The tool handlers are exported and transport-agnostic, so you can drive them
directly (e.g. from a test or a custom integration) without an MCP transport:

```ts
import { SidecarClient, getTrace, searchLogs } from '@nextdog/mcp';

const client = new SidecarClient({ baseUrl: 'http://localhost:6789' });
const { results } = await searchLogs(client, { filter: 'level:error' });
const trace = await getTrace(client, { traceId: results[0]?.data.traceId! });
```

## License

MIT
