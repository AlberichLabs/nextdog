/**
 * Opt-in, capture-time redaction of credential fields in request/response
 * BODIES (issue #114).
 *
 * ## Posture
 *
 * NextDog's telemetry posture is **verbatim capture, no redaction by default,
 * user-opt-in** — the Datadog model. Fidelity is the product: a debugger that
 * silently mangles the payload you are trying to debug is worse than useless,
 * and guessing which fields are secret is exactly the kind of magic that erodes
 * trust. So this module ships **OFF**. With no configuration, every function
 * here is the identity function and bodies are captured byte-for-byte as before.
 *
 * What it changes is that redaction is now *possible, cheap, and documented*:
 * one env var turns it on.
 *
 *     NEXTDOG_REDACT_BODY_FIELDS=recommended
 *     NEXTDOG_REDACT_BODY_FIELDS=password,newPassword,token,ssn
 *
 * ## Why at capture time, not at render/egress time
 *
 * The existing credential-HEADER redactor (`sensitive-headers.ts`) runs at
 * egress, which is right for headers: they are stored verbatim on purpose so
 * one-click Replay can re-authenticate. Bodies have no such requirement, and a
 * secret that reaches `~/.nextdog/data` has already leaked — every later
 * consumer (dashboard, trace export, MCP, the NDJSON file a developer attaches
 * to a bug report) inherits the problem. Redacting here, before the value is
 * ever written down, is the only place that fixes all of them at once.
 *
 * ## What it can and cannot do
 *
 * Redaction is **structural** for `application/json` and
 * `application/x-www-form-urlencoded`: the body is parsed, matching keys have
 * their values replaced, and it is re-serialized. If nothing matched, the
 * ORIGINAL string is returned untouched — a no-op never reformats a body.
 *
 * For anything we cannot parse (multipart, RSC payloads, GraphQL, a body
 * truncated at the 16KB cap), per-field redaction is impossible. Rather than
 * silently leak, we fall back to withholding the WHOLE body — but only when a
 * configured field name actually appears in it. This is deliberately loud: you
 * asked for the field to be redacted, so you are told the body was withheld
 * instead of quietly getting the secret anyway.
 *
 * The crude substring fallback is NOT applied to bodies that parsed cleanly:
 * `{"message":"your password was changed"}` is ordinary prose and stays intact.
 */

/** Env var that enables body redaction. Unset or empty = OFF (the default). */
export const BODY_REDACTION_ENV = 'NEXTDOG_REDACT_BODY_FIELDS';

/** Replacement for a redacted field value. */
export const REDACTED = '[redacted by nextdog]';

/** Replacement for a whole body we could not parse but must not emit. */
export const WITHHELD =
  '[withheld by nextdog: body redaction is enabled and this body is not JSON or ' +
  'form-encoded, so per-field redaction was not possible]';

/**
 * The list `NEXTDOG_REDACT_BODY_FIELDS=recommended` expands to. Deliberately
 * conservative — field names whose values are almost never the thing you are
 * debugging. Names are matched case-insensitively against object keys.
 */
export const SUGGESTED_BODY_REDACT_FIELDS: readonly string[] = [
  'password',
  'newPassword',
  'oldPassword',
  'currentPassword',
  'confirmPassword',
  'passwordConfirmation',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'secret',
  'clientSecret',
  'apiKey',
  'privateKey',
  'otp',
  'code',
  'pin',
];

/** The literal value that expands to {@link SUGGESTED_BODY_REDACT_FIELDS}. */
const RECOMMENDED_TOKEN = 'recommended';

/**
 * Parse the comma-separated field-name spec into a lowercase set. An unset,
 * empty, or all-whitespace spec yields an EMPTY set, which means "off".
 */
export function parseRedactFields(spec: string | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  if (!spec) return out;
  for (const raw of spec.split(',')) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    if (name === RECOMMENDED_TOKEN) {
      for (const f of SUGGESTED_BODY_REDACT_FIELDS) out.add(f.toLowerCase());
    } else {
      out.add(name);
    }
  }
  return out;
}

// Memoized on the raw env string so a per-request read costs a string compare,
// while a test (or a dev editing .env.local and restarting) still sees changes.
let cachedSpec: string | undefined;
let cachedFields: ReadonlySet<string> = new Set();

/** The currently configured redaction fields, read from the environment. */
export function bodyRedactionFields(): ReadonlySet<string> {
  const spec = process.env[BODY_REDACTION_ENV];
  if (spec !== cachedSpec) {
    cachedSpec = spec;
    cachedFields = parseRedactFields(spec);
  }
  return cachedFields;
}

/** True if `contentType` names a form-urlencoded payload. */
function isFormEncoded(contentType: string): boolean {
  return contentType.toLowerCase().includes('application/x-www-form-urlencoded');
}

/**
 * Walk a parsed JSON value, replacing the value of every key that matches
 * `fields`. Returns the new value and whether anything changed.
 */
function redactJsonValue(
  value: unknown,
  fields: ReadonlySet<string>,
): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const r = redactJsonValue(item, fields);
      if (r.changed) changed = true;
      return r.value;
    });
    return { value: changed ? out : value, changed };
  }

  if (value !== null && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (fields.has(key.toLowerCase())) {
        out[key] = REDACTED;
        changed = true;
        continue;
      }
      const r = redactJsonValue(item, fields);
      if (r.changed) changed = true;
      out[key] = r.value;
    }
    return { value: changed ? out : value, changed };
  }

  return { value, changed: false };
}

/** True if any configured field name appears anywhere in the raw body text. */
function mentionsAnyField(body: string, fields: ReadonlySet<string>): boolean {
  const haystack = body.toLowerCase();
  for (const field of fields) {
    if (haystack.includes(field)) return true;
  }
  return false;
}

/**
 * Redact configured credential fields from a captured body.
 *
 * Returns the input unchanged when redaction is off (`fields` empty), when the
 * body is absent/empty, or when nothing matched. See the module doc for the
 * exact guarantees and their limits.
 */
export function redactBody(
  body: string | undefined,
  fields: ReadonlySet<string>,
  contentType = '',
): string | undefined {
  if (body === undefined || body === '' || fields.size === 0) return body;

  // Form-encoded: parse structurally. Checked before JSON because a form body
  // never parses as JSON anyway, and the content-type is authoritative here.
  if (isFormEncoded(contentType)) {
    try {
      const params = new URLSearchParams(body);
      let changed = false;
      for (const key of [...new Set(params.keys())]) {
        if (fields.has(key.toLowerCase())) {
          params.set(key, REDACTED);
          changed = true;
        }
      }
      return changed ? params.toString() : body;
    } catch {
      // Fall through to the withhold path below.
    }
  } else {
    // Try JSON regardless of the declared content-type: plenty of clients POST
    // JSON with a sloppy or missing header, and a successful parse is proof.
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed !== null && typeof parsed === 'object') {
        const { value, changed } = redactJsonValue(parsed, fields);
        // A no-op must not reformat the developer's body.
        return changed ? JSON.stringify(value) : body;
      }
      // A bare JSON scalar has no fields to redact.
      return body;
    } catch {
      // Not JSON — fall through to the withhold path below.
    }
  }

  // Unparseable: we cannot locate the field, so we must not guess. Withhold the
  // whole body if — and only if — a configured name actually appears in it.
  return mentionsAnyField(body, fields) ? WITHHELD : body;
}
