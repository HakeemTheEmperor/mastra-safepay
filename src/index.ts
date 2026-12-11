/**
 * mastra-safepay — safe-by-default money-movement tool pack for Mastra.
 *
 * M1 surface: the provider seam, the in-memory store/audit, the payment service,
 * and the approval-gated tool factory. The payout workflow (M2), webhook intake
 * (M3), Postgres store (M4), and Yellow Card adapter (M5) build on these.
 */

export type {
  PaymentStatus,
  PayoutInput,
  PaymentIntent,
} from "./types.js";
export { TERMINAL_STATUSES, isTerminal } from "./types.js";

export type {
  PaymentProvider,
  ProviderPayment,
  ProviderPaymentRequest,
  ProviderStatus,
  PaymentEvent,
  WebhookHeaders,
} from "./provider.js";

export {
  deriveIdempotencyKey,
  resolveIdempotencyKey,
  DERIVED_KEY_PREFIX,
} from "./idempotency.js";

export { AUDIT_META_ALLOWLIST, redactMeta } from "./redact.js";

export type { Audit, AuditInput, AuditRow, AuditTransition } from "./audit.js";
export { InMemoryAudit } from "./audit.js";

export type { IntentStore } from "./store.js";
export {
  InMemoryIntentStore,
  DuplicateKeyError,
  IntentNotFoundError,
} from "./store.js";

export type { PaymentServiceDeps, SubmitResult, Transactor } from "./service.js";
export { PaymentService, ApprovalStateError } from "./service.js";

export type { PaymentToolsConfig } from "./tools.js";
export { createPaymentTools } from "./tools.js";

export type { PayoutWorkflowDeps } from "./workflow.js";
export {
  createPayoutWorkflow,
  payoutWorkflowInputSchema,
  payoutWorkflowOutputSchema,
  approvalResumeSchema,
  settlementResumeSchema,
} from "./workflow.js";

export type {
  SettlementResume,
  ResumeOutcome,
  WorkflowResumer,
  WebhookSeenStore,
  WebhookReceiver,
  WebhookReceiverConfig,
  WebhookResult,
  WebhookOutcome,
} from "./webhook.js";
export { createWebhookReceiver, InMemoryWebhookSeen } from "./webhook.js";

export { createWorkflowResumer } from "./resumer.js";

export type { ReconcileConfig, ReconcileReport } from "./reconcile.js";
export { reconcilePayments, reconcileEventId } from "./reconcile.js";
export { createReconcileStep } from "./reconcile-step.js";

// Convenience re-export; also available at the `mastra-safepay/providers/memory`
// subpath for tree-shaking.
export { MemoryProvider } from "./providers/memory.js";

// The Postgres reference store is exposed at the `mastra-safepay/store/postgres`
// subpath (it needs the optional `pg` peer); not re-exported here to keep the
// root entry free of the pg type dependency.
