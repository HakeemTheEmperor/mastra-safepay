import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import type { PaymentService } from "./service.js";

/**
 * Payout workflow (FR-3 / D1).
 *
 * Pipeline: create intent (idempotent) -> suspend for approval -> submit ->
 * suspend for settlement -> finalize. The run resumes from the provider's
 * settlement webhook (M3) and never polls; snapshots persist to the configured
 * storage provider, so a run survives a process restart (A4/A5).
 *
 * Built as a factory over a {@link PaymentService} so the same correctness core
 * backs both the tools (M1) and the workflow. The `@mastra/core/workflows`
 * import is isolated to this file.
 */

export const payoutWorkflowInputSchema = z.object({
  amount: z.string().regex(/^\d+(\.\d+)?$/),
  currency: z.string().min(1),
  destination: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
});

export const payoutWorkflowOutputSchema = z.object({
  intentId: z.string(),
  idempotencyKey: z.string(),
  status: z.enum(["declined", "settled", "failed"]),
});

/** Resume payload for the approval step. */
export const approvalResumeSchema = z.object({
  approved: z.boolean(),
  actor: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
});

/** Resume payload for the settlement step — shaped to a parsed webhook event. */
export const settlementResumeSchema = z.object({
  eventStatus: z.enum(["settled", "failed"]),
  providerRef: z.string().optional(),
  eventId: z.string().optional(),
});

const intentRefSchema = z.object({
  intentId: z.string(),
  idempotencyKey: z.string(),
});

const approvalOutputSchema = intentRefSchema.extend({
  decision: z.enum(["approved", "declined"]),
  providerRef: z.string().optional(),
});

export interface PayoutWorkflowDeps {
  service: PaymentService;
  /** Override the workflow id (defaults to "payoutWorkflow"). */
  id?: string;
}

export function createPayoutWorkflow(deps: PayoutWorkflowDeps) {
  const { service } = deps;
  const id = deps.id ?? "payoutWorkflow";

  // 1. Create the intent, idempotently. No money moves here. The run id is
  //    stamped on the intent so the settlement webhook can map back to this run.
  const createIntentStep = createStep({
    id: "create-intent",
    inputSchema: payoutWorkflowInputSchema,
    outputSchema: intentRefSchema,
    execute: async ({ inputData, runId }) => {
      const { intent } = await service.propose({ ...inputData, runId }, "agent");
      return { intentId: intent.id, idempotencyKey: intent.idempotencyKey };
    },
  });

  // 2. Suspend for human approval. On approve -> submit; on decline -> no provider call.
  const approvalStep = createStep({
    id: "approval",
    inputSchema: intentRefSchema,
    resumeSchema: approvalResumeSchema,
    suspendSchema: intentRefSchema.extend({ awaiting: z.literal("approval") }),
    outputSchema: approvalOutputSchema,
    execute: async ({ inputData, resumeData, suspend }) => {
      if (!resumeData) {
        return (await suspend({
          intentId: inputData.intentId,
          idempotencyKey: inputData.idempotencyKey,
          awaiting: "approval",
        })) as never;
      }

      const actor = resumeData.actor ?? "operator";
      if (!resumeData.approved) {
        await service.decline({ intentId: inputData.intentId }, actor, resumeData.reason);
        return {
          intentId: inputData.intentId,
          idempotencyKey: inputData.idempotencyKey,
          decision: "declined" as const,
        };
      }

      const { intent } = await service.submit(inputData.intentId, actor);
      return {
        intentId: intent.id,
        idempotencyKey: intent.idempotencyKey,
        decision: "approved" as const,
        ...(intent.providerRef !== undefined ? { providerRef: intent.providerRef } : {}),
      };
    },
  });

  // 3. Suspend for settlement; resume on the webhook event; finalize.
  const settlementStep = createStep({
    id: "settlement",
    inputSchema: approvalOutputSchema,
    resumeSchema: settlementResumeSchema,
    suspendSchema: z.object({
      intentId: z.string(),
      providerRef: z.string().optional(),
      awaiting: z.literal("settlement"),
    }),
    outputSchema: payoutWorkflowOutputSchema,
    execute: async ({ inputData, resumeData, suspend }) => {
      // A declined payout never submitted — finalize terminally without waiting.
      if (inputData.decision === "declined") {
        return {
          intentId: inputData.intentId,
          idempotencyKey: inputData.idempotencyKey,
          status: "declined" as const,
        };
      }

      if (!resumeData) {
        return (await suspend({
          intentId: inputData.intentId,
          ...(inputData.providerRef !== undefined ? { providerRef: inputData.providerRef } : {}),
          awaiting: "settlement",
        })) as never;
      }

      const { intent } = await service.applySettlement(inputData.intentId, {
        status: resumeData.eventStatus,
        ...(resumeData.providerRef !== undefined ? { providerRef: resumeData.providerRef } : {}),
        ...(resumeData.eventId !== undefined ? { eventId: resumeData.eventId } : {}),
      });

      return {
        intentId: intent.id,
        idempotencyKey: intent.idempotencyKey,
        status: intent.status as "settled" | "failed",
      };
    },
  });

  return createWorkflow({
    id,
    inputSchema: payoutWorkflowInputSchema,
    outputSchema: payoutWorkflowOutputSchema,
  })
    .then(createIntentStep)
    .then(approvalStep)
    .then(settlementStep)
    .commit();
}
