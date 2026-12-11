import type { ResumeOutcome, SettlementResume, WorkflowResumer } from "./webhook.js";

/**
 * A Mastra-backed {@link WorkflowResumer}.
 *
 * Structurally typed so this file imports no framework: any object exposing
 * `createRun({ runId }).resume({ resumeData })` satisfies it, which the Mastra
 * workflow handle does. Concurrent resumes of the same run are claimed
 * atomically by Mastra (`WORKFLOW_RESUME_ALREADY_CLAIMED`); a resume of an
 * already-terminal run is treated as a no-op so a late webhook or a
 * reconcile/webhook race resolves exactly once (FR-4/FR-6).
 */

interface ResumableRun {
  resume(args: { resumeData: SettlementResume }): Promise<{ status: string }>;
}

interface ResumableWorkflow {
  createRun(opts: { runId: string }): Promise<ResumableRun>;
}

const ALREADY_CLAIMED = "WORKFLOW_RESUME_ALREADY_CLAIMED";

export function createWorkflowResumer(workflow: ResumableWorkflow): WorkflowResumer {
  return async (runId, resumeData): Promise<ResumeOutcome> => {
    try {
      const run = await workflow.createRun({ runId });
      const result = await run.resume({ resumeData });
      return { status: result.status, resumed: result.status === "success" };
    } catch (err) {
      if (isAlreadyResolved(err)) {
        return { status: "already-resolved", resumed: false, alreadyResolved: true };
      }
      throw err;
    }
  };
}

/**
 * True when a resume failed because the run is no longer resumable — either
 * claimed by a concurrent caller, or already past its suspended step.
 */
function isAlreadyResolved(err: unknown): boolean {
  const e = err as { id?: string; message?: string } | undefined;
  if (!e) return false;
  if (e.id === ALREADY_CLAIMED) return true;
  const msg = (e.message ?? "").toLowerCase();
  return (
    msg.includes(ALREADY_CLAIMED.toLowerCase()) ||
    msg.includes("already claimed") ||
    msg.includes("not suspended") ||
    msg.includes("cannot resume") ||
    msg.includes("already completed") ||
    msg.includes("is not in a suspended")
  );
}
