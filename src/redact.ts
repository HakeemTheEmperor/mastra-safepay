/**
 * Redaction (FR-8 / D-security).
 *
 * Logs and audit rows carry ids, amounts, currency, status, and the idempotency
 * key ONLY — never full account numbers (the intent `destination`), secrets, or
 * raw provider payloads. Redaction is on by default and cannot be disabled by
 * accident: there is no flag to turn it off. The allowlist is the single source
 * of truth for what may leave the system in a log or audit row.
 */

/** The only keys permitted into a log/audit `meta` object. */
export const AUDIT_META_ALLOWLIST = [
  "amount",
  "currency",
  "status",
  "providerRef",
  "reason",
] as const;

type AllowedKey = (typeof AUDIT_META_ALLOWLIST)[number];

/**
 * Return a new object containing only allowlisted keys with primitive values.
 * Anything else — `destination`, `raw`, secrets, nested objects — is dropped.
 */
export function redactMeta(
  input: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!input) return out;
  for (const key of AUDIT_META_ALLOWLIST) {
    const value = (input as Record<AllowedKey, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[key] = value;
    }
  }
  return out;
}
