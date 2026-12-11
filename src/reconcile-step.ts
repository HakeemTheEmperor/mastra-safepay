import { createStep } from "@mastra/core/workflows";
import { z } from "zod";
import { type ReconcileConfig, reconcilePayments } from "./reconcile.js";

/**
 * A workflow-step wrapper over {@link reconcilePayments} (FR-6: "a workflow step
 * and a standalone function"). Lets a scheduled workflow run the reconcile pass.
 * The `@mastra/core/workflows` import is isolated here, keeping reconcile.ts
 * framework-free.
 */
export function createReconcileStep(config: ReconcileConfig) {
  return createStep({
    id: "reconcile",
    inputSchema: z.object({ limit: z.number().int().positive().optional() }),
    outputSchema: z.object({
      checked: z.number(),
      resumed: z.number(),
      stillPending: z.number(),
      skipped: z.number(),
    }),
    execute: async ({ inputData }) =>
      reconcilePayments({
        ...config,
        ...(inputData?.limit ? { limit: inputData.limit } : {}),
      }),
  });
}
