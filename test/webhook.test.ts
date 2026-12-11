import { Mastra } from "@mastra/core";
import { LibSQLStore } from "@mastra/libsql";
import { describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import { MemoryProvider } from "../src/providers/memory.js";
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

/** Start a run and approve it, leaving it suspended at settlement. */
async function startAndApprove(s: ReturnType<typeof makeSetup>) {
  const run = await s.workflow.createRun();
  await run.start({ inputData: payout });
  await run.resume({ resumeData: { approved: true } });
  const intent = (await s.store.list())[0]!;
  return intent;
}

const settledCount = async (audit: InMemoryAudit) =>
  (await audit.list()).filter((r) => r.transition === "settled").length;

describe("webhook intake & resumption (FR-4)", () => {
  it("a verified settlement webhook resumes the run to success", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);

    const [delivery] = s.provider.settle(intent.providerRef!);
    const res = await s.receiver.handle(delivery!.rawBody, delivery!.headers);

    expect(res).toMatchObject({ ok: true, outcome: "resumed", status: "success" });
    expect((await s.store.getById(intent.id))!.status).toBe("settled");
    expect(await settledCount(s.audit)).toBe(1);
  });

  it("a redelivered webhook resumes at most once (dedupe on event id)", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);

    const deliveries = s.provider.settle(intent.providerRef!, { duplicate: true });
    const first = await s.receiver.handle(deliveries[0]!.rawBody, deliveries[0]!.headers);
    const second = await s.receiver.handle(deliveries[1]!.rawBody, deliveries[1]!.headers);

    expect(first.outcome).toBe("resumed");
    expect(second.outcome).toBe("deduped");
    expect(await settledCount(s.audit)).toBe(1);
  });

  it("rejects an invalid signature before parsing or resuming", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);

    const [delivery] = s.provider.settle(intent.providerRef!);
    const res = await s.receiver.handle(delivery!.rawBody + " ", delivery!.headers);

    expect(res).toEqual({ ok: false, outcome: "invalid-signature" });
    expect((await s.store.getById(intent.id))!.status).toBe("submitted");
    expect(await settledCount(s.audit)).toBe(0);
  });

  it("ignores a non-terminal event (processing never drives settlement)", async () => {
    const s = makeSetup();
    const intent = await startAndApprove(s);

    const delivery = s.provider.signedWebhook({
      eventId: "evt-pending",
      providerRef: intent.providerRef!,
      status: "pending",
    });
    const res = await s.receiver.handle(delivery.rawBody, delivery.headers);

    expect(res.outcome).toBe("ignored-non-terminal");
    expect((await s.store.getById(intent.id))!.status).toBe("submitted");
  });

  it("reports an unknown payment reference", async () => {
    const s = makeSetup();
    await startAndApprove(s);

    const delivery = s.provider.signedWebhook({
      eventId: "evt-x",
      providerRef: "mempay_does_not_exist",
      status: "settled",
    });
    const res = await s.receiver.handle(delivery.rawBody, delivery.headers);
    expect(res).toMatchObject({ ok: false, outcome: "unknown-payment" });
  });
});
