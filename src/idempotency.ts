import { createHash } from "node:crypto";
import type { PayoutInput } from "./types.js";

/**
 * Idempotency keys (FR-2 / D2).
 *
 * A caller may supply a key. If not, one is derived deterministically from the
 * intent fields so that two structurally identical payout requests collapse to a
 * single intent and a single provider submission.
 */

export const DERIVED_KEY_PREFIX = "sp_";

/**
 * Derive a stable key from the money-moving fields. Amount is normalised so that
 * "100" and "100.0" are treated as the same payout.
 */
export function deriveIdempotencyKey(
  input: Pick<PayoutInput, "amount" | "currency" | "destination">,
): string {
  const canonical = [
    normalizeAmount(input.amount),
    input.currency.trim().toUpperCase(),
    input.destination.trim(),
  ].join("|");
  const digest = createHash("sha256").update(canonical).digest("hex");
  return `${DERIVED_KEY_PREFIX}${digest.slice(0, 32)}`;
}

/** Resolve the effective key: caller-supplied wins, else derived. */
export function resolveIdempotencyKey(input: PayoutInput): string {
  const supplied = input.idempotencyKey?.trim();
  return supplied && supplied.length > 0
    ? supplied
    : deriveIdempotencyKey(input);
}

/** Strip a trailing-zero / redundant-decimal so equal amounts hash equally. */
function normalizeAmount(amount: string): string {
  const trimmed = amount.trim();
  if (!trimmed.includes(".")) return trimmed;
  const withoutTrailingZeros = trimmed.replace(/0+$/, "").replace(/\.$/, "");
  return withoutTrailingZeros.length > 0 ? withoutTrailingZeros : "0";
}
