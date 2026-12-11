import { pathToFileURL } from "node:url";
import type { AuditRow } from "../../src/index.js";
import { buildSafepay, type SafepayApp } from "./mastra.js";

/**
 * Deterministic end-to-end demo (FR-9 AC).
 *
 * Drives the payout workflow through its full lifecycle — propose, approve,
 * submit, settle via the webhook receiver — with no payment account and no LLM
 * key. This is the <10-minute path the README quickstart runs.
 */

export interface DemoResult {
  status: string;
  trail: AuditRow[];
  outcome: string;
}

export async function runDemo(app: SafepayApp = buildSafepay({ url: ":memory:" })): Promise<DemoResult> {
  const { workflow, provider, store, audit, receiver } = app;

  // 1. Agent proposes a payout; the workflow suspends for human approval.
  const run = await workflow.createRun();
  const started = await run.start({
    inputData: { amount: "100", currency: "USDC", destination: "vendor-acme" },
  });
  if (started.status !== "suspended") {
    throw new Error(`expected approval suspension, got ${started.status}`);
  }

  // 2. A human approves → the payout submits and the run suspends for settlement.
  await run.resume({ resumeData: { approved: true, actor: "ada" } });
  const intent = (await store.list())[0];
  if (!intent?.providerRef) throw new Error("payout did not submit");

  // 3. The provider settles and sends its webhook; the receiver resumes the run.
  const [delivery] = provider.settle(intent.providerRef);
  const res = await receiver.handle(delivery!.rawBody, delivery!.headers);

  const finalIntent = await store.getById(intent.id);
  const trail = await audit.list(intent.id);
  return { status: finalIntent?.status ?? "unknown", trail, outcome: res.outcome };
}

async function main(): Promise<void> {
  const { status, trail, outcome } = await runDemo(buildSafepay({ url: "file:./safepay-demo.db" }));
  console.log("\nmastra-safepay demo — approval-gated, idempotent, webhook-settled payout\n");
  for (const row of trail) {
    console.log(`  ${String(row.seq).padStart(2)}  ${row.transition.padEnd(10)} by ${row.actor}`);
  }
  console.log(`\n  webhook outcome: ${outcome}`);
  console.log(`  final status:    ${status}\n`);
  if (status !== "settled") {
    console.error("demo did not reach a settled payout");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
