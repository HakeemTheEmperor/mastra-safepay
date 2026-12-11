/**
 * The provider seam (FR-7 / D4).
 *
 * Everything above this interface — tools, service, workflow — is
 * provider-agnostic. `MemoryProvider` is the default and powers all tests/demos
 * with no account; `YellowCardProvider` (M5) plugs in here without touching the
 * tools or workflow.
 *
 * No payment SDK is imported in core; providers are the only adapters.
 */

/** A provider-side payment status. Narrower than the intent lifecycle. */
export type ProviderStatus = "pending" | "settled" | "failed";

/** The request handed to a provider to submit a payout. */
export interface ProviderPaymentRequest {
  /** The intent's idempotency key — providers MUST be idempotent on it (D2). */
  idempotencyKey: string;
  amount: string;
  currency: string;
  destination: string;
}

/** A provider-side payment record. */
export interface ProviderPayment {
  /** The provider's own stable reference for this payment. */
  providerRef: string;
  status: ProviderStatus;
}

/** Incoming headers for a webhook, lower-cased keys recommended. */
export type WebhookHeaders = Record<string, string | undefined>;

/**
 * A parsed settlement event. `eventId` is the dedupe/resume key (D3); `raw` is
 * the untouched payload and MUST NOT be logged or written to the audit (FR-8).
 */
export interface PaymentEvent {
  /** Provider-unique event id — dedupe + run-resume key. */
  eventId: string;
  /** The payment this event is about. */
  providerRef: string;
  status: ProviderStatus;
  /** Raw payload, retained only for the adapter's use. Never logged. */
  raw?: unknown;
}

/**
 * The adapter contract. Four methods, no more: create, read, verify, parse.
 */
export interface PaymentProvider {
  /** Stable provider name, stored on the intent (e.g. "memory", "yellowcard"). */
  readonly name: string;

  /** Submit a payout. MUST be idempotent on `req.idempotencyKey`. */
  createPayment(req: ProviderPaymentRequest): Promise<ProviderPayment>;

  /** Read current provider-side status (reconciliation, FR-6). */
  getPayment(providerRef: string): Promise<ProviderPayment>;

  /**
   * Verify a webhook's authenticity BEFORE it is trusted, parsed, or logged
   * (FR-4 / security). Implementations use a constant-time signature check.
   */
  verifyWebhook(rawBody: string, headers: WebhookHeaders): boolean | Promise<boolean>;

  /** Parse a (already-verified) webhook body into a settlement event. */
  parseEvent(rawBody: string, headers: WebhookHeaders): PaymentEvent;
}
