/**
 * Core domain types for mastra-safepay.
 *
 * Money amounts are kept as opaque decimal strings (e.g. "100", "100.50") rather
 * than floats, so no rounding is introduced in transit. Arithmetic and
 * currency-precision handling are the provider's concern, not this pack's.
 */

/** Lifecycle of a payment intent. The audit trail (FR-5) records each transition. */
export type PaymentStatus =
  | "proposed"
  | "approved"
  | "declined"
  | "submitted"
  | "settled"
  | "failed";

/** Terminal statuses never transition again (monotonic status, FR-4/D3). */
export const TERMINAL_STATUSES = ["settled", "failed", "declined"] as const;

export function isTerminal(status: PaymentStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** The intent a caller proposes: what to pay, to whom, in what currency. */
export interface PayoutInput {
  /** Decimal string in major units, e.g. "100" or "100.50". */
  amount: string;
  /** Currency / asset code, e.g. "USDC", "USD", "NGN". */
  currency: string;
  /** Opaque destination handle. Treated as sensitive — never written to logs/audit. */
  destination: string;
  /** Caller-supplied idempotency key. If omitted, derived from the intent fields. */
  idempotencyKey?: string;
  /** Optional workflow run id this intent belongs to (set by the payout workflow, M2). */
  runId?: string;
}

/** A persisted payment intent (mirrors the `mp_payment_intent` reference table). */
export interface PaymentIntent {
  id: string;
  idempotencyKey: string;
  amount: string;
  currency: string;
  destination: string;
  status: PaymentStatus;
  /** Name of the provider that owns the submission. */
  provider: string;
  /** Provider's own reference, set once the payout is submitted. */
  providerRef?: string;
  runId?: string;
  createdAt: string;
  updatedAt: string;
}
