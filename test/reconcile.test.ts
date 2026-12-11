import { Mastra } from "@mastra/core";
import { LibSQLStore } from "@mastra/libsql";
import { describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import { MemoryProvider } from "../src/providers/memory.js";
import { reconcilePayments } from "../src/reconcile.js";
import { createWorkflowResumer } from "../src/resumer.js";
import { PaymentService } from "../src/service.js";
import { InMemoryIntentStore } from "../src/store.js";
import { createWebhookReceiver, InMemoryWebhookSeen } from "../src/webhook.js";
import { createPayoutWorkflow } from "../src/workflow.js";

const payout = { amount: "100", currency: "USDC", destination: "vendor-x" };

function makeSetup() {
  const provider = new MemoryProvider();
  const store = new InMemoryIntentStore();
  const audit = new InMemoryAudit();
  const seen = new InMemoryWebhookSeen();
  const service = new PaymentService({ provider, store, audit });
  const workflow = new Mastra({
    storage: new LibSQLStore({ id: "s", url: ":memory:" }),
    workflows: { payoutWorkflow: createPayoutWorkflow({ service }) },
  }).getWorkflow("payoutWorkflow");
  const resumer = createWorkflowResumer(workflow);
  const receiver = createWebhookReceiver({ provider, intents: store, seen, resumer });
  return { provider, store, audit, seen, service, workflow, resumer, receiver };
}

async function startAndApprove(s: ReturnType<typeof makeSetup>) {
  const run = await s.workflow.createRun();
  await run.start({ inputData: payout });
  await run.resume({ resumeData: { approved: true } });
  return (await s.store.list())[0]!;
}

const settledCount = async (audit: InMemoryAudit) =>
  (await audit.list()).filter((r) => r.transition === "settled").length;

describe("reconciliation (FR-6)", () => {
  it("recovers a dropped webhook and drives the run to terminal exactly once", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);

    // The provider settled, but the webhook was dropped — nothing delivered.
    expect(s.provider.settle(intent.providerRef!, { drop: true })).toHaveLength(0);
    expect((await s.store.getById(intent.id))!.status).toBe("submitted"); // run still waiting

    const report = await reconcilePayments({
      provider: s.provider,
      intents: s.store,
      seen: s.seen,
      resumer: s.resumer,
    });
    expect(report).toMatchObject({ checked: 1, resumed: 1, stillPending: 0 });
    expect((await s.store.getById(intent.id))!.status).toBe("settled");
    expect(await settledCount(s.audit)).toBe(1);

    // Second pass is a no-op: nothing left in `submitted`.
    const again = await reconcilePayments({
      provider: s.provider,
      intents: s.store,
      seen: s.seen,
      resumer: s.resumer,
    });
    expect(again).toMatchObject({ checked: 0, resumed: 0 });
  });

  it("leaves a still-processing payout suspended", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);
    // No settle call — provider still reports pending.

    const report = await reconcilePayments({
      provider: s.provider,
      intents: s.store,
      seen: s.seen,
      resumer: s.resumer,
    });
    expect(report).toMatchObject({ checked: 1, resumed: 0, stillPending: 1 });
    expect((await s.store.getById(intent.id))!.status).toBe("submitted");
  });

  it("a late real webhook after reconcile changes nothing (exactly once)", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);

    s.provider.settle(intent.providerRef!, { drop: true });
    await reconcilePayments({
      provider: s.provider,
      intents: s.store,
      seen: s.seen,
      resumer: s.resumer,
    });
    expect(await settledCount(s.audit)).toBe(1);

    // The real webhook finally arrives (a fresh event id, not deduped).
    const [delivery] = s.provider.settle(intent.providerRef!);
    const res = await s.receiver.handle(delivery!.rawBody, delivery!.headers);

    expect(res.ok).toBe(true); // handled gracefully, no throw
    expect(await settledCount(s.audit)).toBe(1); // still exactly one settlement
    expect((await s.store.getById(intent.id))!.status).toBe("settled");
  });
});
