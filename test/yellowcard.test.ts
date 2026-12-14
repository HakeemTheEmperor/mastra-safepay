import { createHmac } from "node:crypto";
import { Mastra } from "@mastra/core";
import { LibSQLStore } from "@mastra/libsql";
import { describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import {
  type HttpTransport,
  YellowCardError,
  YellowCardProvider,
} from "../src/providers/yellowcard.js";
import { createWorkflowResumer } from "../src/resumer.js";
import { PaymentService } from "../src/service.js";
import { InMemoryIntentStore } from "../src/store.js";
import { createWebhookReceiver, InMemoryWebhookSeen } from "../src/webhook.js";
import { createPayoutWorkflow } from "../src/workflow.js";
import { YellowCardSimulator } from "./helpers/yellowcard-sim.js";

const SECRET = "yc-test-secret";
const payout = { amount: "100", currency: "USDC", destination: "vendor-x" };
const req = { idempotencyKey: "k-1", ...payout };

function makeProvider() {
  const sim = new YellowCardSimulator({ webhookSecret: SECRET });
  const provider = new YellowCardProvider({
    apiKey: "sk-test",
    webhookSecret: SECRET,
    transport: sim.transport,
  });
  return { sim, provider };
}

describe("YellowCardProvider (FR-7, experimental)", () => {
  it("is marked experimental and named yellowcard", () => {
    const { provider } = makeProvider();
    expect(provider.experimental).toBe(true);
    expect(provider.name).toBe("yellowcard");
  });

  it("createPayment is idempotent on the Idempotency-Key", async () => {
    const { provider } = makeProvider();
    const a = await provider.createPayment(req);
    const b = await provider.createPayment(req);
    expect(a.providerRef).toBe(b.providerRef);
    expect(a.status).toBe("pending");
  });

  it("maps provider statuses and reflects them via getPayment", async () => {
    const { sim, provider } = makeProvider();
    const { providerRef } = await provider.createPayment(req);
    expect((await provider.getPayment(providerRef)).status).toBe("pending");
    sim.settle(providerRef);
    expect((await provider.getPayment(providerRef)).status).toBe("settled");

    const { providerRef: ref2 } = await provider.createPayment({ ...req, idempotencyKey: "k-2" });
    sim.fail(ref2);
    expect((await provider.getPayment(ref2)).status).toBe("failed");
  });

  it("verifies a well-signed webhook and rejects tampering", async () => {
    const { sim, provider } = makeProvider();
    const { providerRef } = await provider.createPayment(req);
    const [delivery] = sim.settle(providerRef);

    expect(provider.verifyWebhook(delivery!.rawBody, delivery!.headers)).toBe(true);
    expect(provider.verifyWebhook(`${delivery!.rawBody} `, delivery!.headers)).toBe(false);
    expect(provider.verifyWebhook(delivery!.rawBody, {})).toBe(false);
    expect(provider.verifyWebhook(delivery!.rawBody, { "x-yc-signature": "short" })).toBe(false);
  });

  it("accepts a base64 signature and rejects a hex one (X-YC-Signature contract)", async () => {
    const { sim, provider } = makeProvider();
    const { providerRef } = await provider.createPayment(req);
    const [delivery] = sim.settle(providerRef);

    // The simulator signs base64 — accepted.
    const base64Sig = createHmac("sha256", SECRET).update(delivery!.rawBody).digest("base64");
    expect(delivery!.headers["x-yc-signature"]).toBe(base64Sig);
    expect(provider.verifyWebhook(delivery!.rawBody, delivery!.headers)).toBe(true);

    // The same body signed as hex (the old, wrong encoding) — rejected.
    const hexSig = createHmac("sha256", SECRET).update(delivery!.rawBody).digest("hex");
    expect(provider.verifyWebhook(delivery!.rawBody, { "x-yc-signature": hexSig })).toBe(false);
  });

  it("parses a verified event into the common shape", async () => {
    const { sim, provider } = makeProvider();
    const { providerRef } = await provider.createPayment(req);
    const [delivery] = sim.settle(providerRef);
    const event = provider.parseEvent(delivery!.rawBody, delivery!.headers);
    expect(event.providerRef).toBe(providerRef);
    expect(event.status).toBe("settled");
    expect(event.eventId).toBeTruthy();
  });

  it("throws YellowCardError on a provider error response", async () => {
    const bad: HttpTransport = async () => ({ status: 500, body: "{}" });
    const provider = new YellowCardProvider({ apiKey: "x", webhookSecret: SECRET, transport: bad });
    await expect(provider.createPayment(req)).rejects.toBeInstanceOf(YellowCardError);
  });
});

describe("YellowCardProvider swaps into the unchanged workflow + receiver (FR-7 AC)", () => {
  it("drives a full approved -> settled lifecycle with no tool/workflow change", async () => {
    const sim = new YellowCardSimulator({ webhookSecret: SECRET });
    const provider = new YellowCardProvider({
      apiKey: "sk-test",
      webhookSecret: SECRET,
      transport: sim.transport,
    });

    // Same wiring as the MemoryProvider tests — only the provider differs.
    const store = new InMemoryIntentStore();
    const audit = new InMemoryAudit();
    const seen = new InMemoryWebhookSeen();
    const service = new PaymentService({ provider, store, audit });
    const workflow = new Mastra({
      storage: new LibSQLStore({ id: "s", url: ":memory:" }),
      workflows: { payoutWorkflow: createPayoutWorkflow({ service }) },
    }).getWorkflow("payoutWorkflow");
    const receiver = createWebhookReceiver({
      provider,
      intents: store,
      seen,
      resumer: createWorkflowResumer(workflow),
    });

    const run = await workflow.createRun();
    await run.start({ inputData: payout });
    await run.resume({ resumeData: { approved: true } });

    const intent = (await store.list())[0]!;
    expect(intent.provider).toBe("yellowcard");
    expect(intent.status).toBe("submitted");

    const [delivery] = sim.settle(intent.providerRef!);
    const res = await receiver.handle(delivery!.rawBody, delivery!.headers);
    expect(res).toMatchObject({ ok: true, outcome: "resumed", status: "success" });

    expect((await store.getById(intent.id))!.status).toBe("settled");
    expect((await audit.list(intent.id)).map((r) => r.transition)).toEqual([
      "proposed",
      "approved",
      "submitted",
      "settled",
    ]);
  });
});
