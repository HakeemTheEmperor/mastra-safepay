import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { Audit } from "./audit.js";
import type { PaymentProvider } from "./provider.js";
import { PaymentService } from "./service.js";
import type { IntentStore } from "./store.js";
import type { PaymentIntent } from "./types.js";

/**
 * Tool factory (FR-1 / D1 / D5).
 *
 * Builds the agent-facing tools over a {@link PaymentService}. The money-moving
 * tool is gated with `requireApproval: true` so it is held as a
 * `tool-call-approval` chunk and never reaches the provider until a human calls
 * `approveToolCall` — the gate is unconditional and has no auto-approve path.
 * Read-only tools carry no gate.
 *
 * The Mastra import lives only in this file, so a change to the framework's tool
 * surface stays localized here.
 */

export interface PaymentToolsConfig {
  provider: PaymentProvider;
  store: IntentStore;
  audit: Audit;
  /** Optional pre-built service (tests inject a deterministic one). */
  service?: PaymentService;
}

const payoutInputSchema = z.object({
  amount: z
    .string()
    .regex(/^\d+(\.\d+)?$/, "amount must be a non-negative decimal string"),
  currency: z.string().min(1),
  destination: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
  actor: z.string().min(1).optional(),
});

const payoutOutputSchema = z.object({
  intentId: z.string(),
  idempotencyKey: z.string(),
  providerRef: z.string(),
  status: z.string(),
  /** True when this call replayed an already-submitted intent (idempotent). */
  duplicate: z.boolean(),
});

const refInputSchema = z
  .object({
    intentId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.intentId ?? v.idempotencyKey), {
    message: "provide intentId or idempotencyKey",
  });

const intentSummarySchema = z.object({
  intentId: z.string(),
  idempotencyKey: z.string(),
  amount: z.string(),
  currency: z.string(),
  status: z.string(),
  provider: z.string(),
  providerRef: z.string().optional(),
  runId: z.string().optional(),
});

const listInputSchema = z.object({
  status: z
    .enum(["proposed", "approved", "declined", "submitted", "settled", "failed"])
    .optional(),
  limit: z.number().int().positive().max(200).optional(),
});

/** Intent summary for tool output — omits `destination` by design (FR-8). */
function toSummary(intent: PaymentIntent) {
  return {
    intentId: intent.id,
    idempotencyKey: intent.idempotencyKey,
    amount: intent.amount,
    currency: intent.currency,
    status: intent.status,
    provider: intent.provider,
    ...(intent.providerRef !== undefined ? { providerRef: intent.providerRef } : {}),
    ...(intent.runId !== undefined ? { runId: intent.runId } : {}),
  };
}

export function createPaymentTools(config: PaymentToolsConfig) {
  const service =
    config.service ??
    new PaymentService({
      provider: config.provider,
      store: config.store,
      audit: config.audit,
    });

  /** Money-moving tool. Gated: no provider call until a human approves (FR-1). */
  const initiatePayout = createTool({
    id: "initiatePayout",
    description:
      "Propose and submit a payout. Requires explicit human approval before any money moves; carries an idempotency key so retries never double-spend.",
    inputSchema: payoutInputSchema,
    outputSchema: payoutOutputSchema,
    requireApproval: true,
    execute: async (input) => {
      const { actor, ...payout } = input;
      const { intent, duplicate } = await service.approveAndSubmit(
        payout,
        actor ?? "operator",
      );
      return {
        intentId: intent.id,
        idempotencyKey: intent.idempotencyKey,
        providerRef: intent.providerRef ?? "",
        status: intent.status,
        duplicate,
      };
    },
  });

  /** Read-only: current status of one intent. No approval gate. */
  const getPaymentStatus = createTool({
    id: "getPaymentStatus",
    description: "Look up the current status of a payout by intent id or idempotency key.",
    inputSchema: refInputSchema,
    outputSchema: intentSummarySchema,
    execute: async (input) => toSummary(await service.getStatus(input)),
  });

  /** Read-only: list payouts. No approval gate. */
  const listPayments = createTool({
    id: "listPayments",
    description: "List payouts, optionally filtered by status.",
    inputSchema: listInputSchema,
    outputSchema: z.object({ payments: z.array(intentSummarySchema) }),
    execute: async (input) => {
      const rows = await service.list(input);
      return { payments: rows.map(toSummary) };
    },
  });

  return { initiatePayout, getPaymentStatus, listPayments, service };
}
