import type { PaymentProvider, WebhookHeaders } from "./provider.js";
import type { IntentStore } from "./store.js";

/**
 * Webhook intake, dedupe & run resumption (FR-4 / D3).
 *
 * A thin receiver: verify the provider webhook BEFORE trusting or parsing it,
 * dedupe on the provider event id, map the event to the waiting run, and resume
 * it at most once. Status is monotonic — a non-terminal event never drives the
 * settlement suspension, and a terminal event is applied once (the service's
 * monotonic guard handles any late/replayed terminal).
 *
 * This module imports no framework: it takes a {@link WorkflowResumer} callback,
 * so it is unit-testable and the Mastra surface stays isolated (see resumer.ts).
 */

/** Resume payload handed to the suspended settlement step. */
export interface SettlementResume {
  eventStatus: "settled" | "failed";
  providerRef?: string;
  eventId?: string;
}

export interface ResumeOutcome {
  /** The workflow run status after resuming (e.g. "success", "suspended"). */
  status: string;
  /** True when the run reached a terminal success. */
  resumed: boolean;
  /** True when the run was already resolved/claimed elsewhere (no-op). */
  alreadyResolved?: boolean;
}

/** Resumes a suspended workflow run by id. Implemented over Mastra in resumer.ts. */
export type WorkflowResumer = (
  runId: string,
  resumeData: SettlementResume,
) => Promise<ResumeOutcome>;

/**
 * Settlement-event dedupe store (`mp_webhook_seen`, keyed by provider+eventId).
 * {@link markSeen} is an atomic test-and-set: true only for the first sighting.
 */
export interface WebhookSeenStore {
  markSeen(provider: string, eventId: string): Promise<boolean>;
}

export class InMemoryWebhookSeen implements WebhookSeenStore {
  private readonly seen = new Set<string>();

  async markSeen(provider: string, eventId: string): Promise<boolean> {
    const key = `${provider}:${eventId}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

export type WebhookOutcome =
  | "resumed"
  | "deduped"
  | "ignored-non-terminal"
  | "invalid-signature"
  | "unknown-payment"
  | "no-run"
  | "already-resolved";

export interface WebhookResult {
  ok: boolean;
  outcome: WebhookOutcome;
  /** Run status when a resume happened. */
  status?: string;
}

export interface WebhookReceiverConfig {
  provider: PaymentProvider;
  intents: IntentStore;
  seen: WebhookSeenStore;
  resumer: WorkflowResumer;
}

export interface WebhookReceiver {
  handle(rawBody: string, headers: WebhookHeaders): Promise<WebhookResult>;
}

export function createWebhookReceiver(config: WebhookReceiverConfig): WebhookReceiver {
  const { provider, intents, seen, resumer } = config;

  return {
    async handle(rawBody, headers) {
      // 1. Verify BEFORE trusting, parsing, or logging the body.
      const valid = await provider.verifyWebhook(rawBody, headers);
      if (!valid) return { ok: false, outcome: "invalid-signature" };

      const event = provider.parseEvent(rawBody, headers);

      // 2. Monotonic: a non-terminal event never drives the settlement suspension.
      if (event.status !== "settled" && event.status !== "failed") {
        return { ok: true, outcome: "ignored-non-terminal" };
      }

      // 3. Dedupe on provider event id — resume at most once per event (FR-4 AC).
      const isNew = await seen.markSeen(provider.name, event.eventId);
      if (!isNew) return { ok: true, outcome: "deduped" };

      // 4. Map the event to the waiting run.
      const intent = await intents.getByProviderRef(event.providerRef);
      if (!intent) return { ok: false, outcome: "unknown-payment" };
      if (!intent.runId) return { ok: false, outcome: "no-run" };

      // 5. Resume the run to its terminal state.
      const outcome = await resumer(intent.runId, {
        eventStatus: event.status,
        providerRef: event.providerRef,
        eventId: event.eventId,
      });
      if (outcome.alreadyResolved) {
        return { ok: true, outcome: "already-resolved", status: outcome.status };
      }
      return { ok: true, outcome: "resumed", status: outcome.status };
    },
  };
}
