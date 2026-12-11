import type { PaymentProvider } from "./provider.js";
import type { IntentStore } from "./store.js";
import type { WebhookSeenStore, WorkflowResumer } from "./webhook.js";

/**
 * Reconciliation (FR-6).
 *
 * Lists the payouts still waiting on settlement, asks the provider for their
 * real status, and drives any whose webhook never arrived to its terminal state
 * — exactly once. "Exactly once" is enforced two ways: a reconcile event id is
 * recorded in the same dedupe store the webhook uses, and the resumer treats an
 * already-resolved run as a no-op. So a dropped webhook is recovered, and a
 * late real webhook afterwards changes nothing.
 */

export interface ReconcileConfig {
  provider: PaymentProvider;
  intents: IntentStore;
  seen: WebhookSeenStore;
  resumer: WorkflowResumer;
  /** Cap how many pending intents to examine in one pass. */
  limit?: number;
}

export interface ReconcileReport {
  checked: number;
  resumed: number;
  stillPending: number;
  skipped: number;
}

/** Stable, idempotent event id for a reconcile-driven settlement. */
export function reconcileEventId(
  providerName: string,
  providerRef: string,
  status: "settled" | "failed",
): string {
  return `recon_${providerName}_${providerRef}_${status}`;
}

export async function reconcilePayments(config: ReconcileConfig): Promise<ReconcileReport> {
  const { provider, intents, seen, resumer } = config;
  const pending = await intents.list({ status: "submitted", ...(config.limit ? { limit: config.limit } : {}) });

  const report: ReconcileReport = {
    checked: pending.length,
    resumed: 0,
    stillPending: 0,
    skipped: 0,
  };

  for (const intent of pending) {
    if (!intent.providerRef || !intent.runId) {
      report.skipped += 1;
      continue;
    }

    const payment = await provider.getPayment(intent.providerRef);
    if (payment.status !== "settled" && payment.status !== "failed") {
      // Provider still processing — the webhook may yet arrive.
      report.stillPending += 1;
      continue;
    }

    // Webhook never arrived: synthesize a settlement, deduped like a real event.
    const eventId = reconcileEventId(provider.name, intent.providerRef, payment.status);
    const isNew = await seen.markSeen(provider.name, eventId);
    if (!isNew) {
      report.skipped += 1;
      continue;
    }

    const outcome = await resumer(intent.runId, {
      eventStatus: payment.status,
      providerRef: intent.providerRef,
      eventId,
    });
    if (outcome.alreadyResolved) report.skipped += 1;
    else report.resumed += 1;
  }

  return report;
}
