import { describe, expect, it } from "vitest";
import { MEMORY_SIGNATURE_HEADER, MemoryProvider } from "../src/providers/memory.js";

const req = {
  idempotencyKey: "k-1",
  amount: "100",
  currency: "USDC",
  destination: "vendor-x",
};

describe("MemoryProvider (FR-7)", () => {
  it("is idempotent on the key: same key -> same providerRef", async () => {
    const p = new MemoryProvider();
    const a = await p.createPayment(req);
    const b = await p.createPayment(req);
    expect(a.providerRef).toBe(b.providerRef);
    expect(a.status).toBe("pending");
  });

  it("verifies a well-signed webhook and rejects tampering", async () => {
    const p = new MemoryProvider();
    const { providerRef } = await p.createPayment(req);
    const [delivery] = p.settle(providerRef);
    expect(delivery).toBeDefined();

    expect(p.verifyWebhook(delivery!.rawBody, delivery!.headers)).toBe(true);

    // tampered body
    expect(p.verifyWebhook(`${delivery!.rawBody} `, delivery!.headers)).toBe(false);
    // missing signature
    expect(p.verifyWebhook(delivery!.rawBody, {})).toBe(false);
    // wrong-length signature
    expect(
      p.verifyWebhook(delivery!.rawBody, { [MEMORY_SIGNATURE_HEADER]: "short" }),
    ).toBe(false);
  });

  it("parses a verified event and moves provider status to settled", async () => {
    const p = new MemoryProvider();
    const { providerRef } = await p.createPayment(req);
    const [delivery] = p.settle(providerRef);
    const event = p.parseEvent(delivery!.rawBody, delivery!.headers);
    expect(event.providerRef).toBe(providerRef);
    expect(event.status).toBe("settled");
    expect(event.eventId).toBeTruthy();
    expect((await p.getPayment(providerRef)).status).toBe("settled");
  });

  it("can duplicate a webhook with the SAME event id (dedupe fixture, FR-4)", async () => {
    const p = new MemoryProvider();
    const { providerRef } = await p.createPayment(req);
    const deliveries = p.settle(providerRef, { duplicate: true });
    expect(deliveries).toHaveLength(2);
    const e1 = p.parseEvent(deliveries[0]!.rawBody, deliveries[0]!.headers);
    const e2 = p.parseEvent(deliveries[1]!.rawBody, deliveries[1]!.headers);
    expect(e1.eventId).toBe(e2.eventId);
  });

  it("can drop a webhook (reconciliation fixture, FR-6)", async () => {
    const p = new MemoryProvider();
    const { providerRef } = await p.createPayment(req);
    expect(p.settle(providerRef, { drop: true })).toHaveLength(0);
    // provider status still advanced even though nothing was delivered
    expect((await p.getPayment(providerRef)).status).toBe("settled");
  });

  it("can delay and can fail", async () => {
    const p = new MemoryProvider();
    const { providerRef } = await p.createPayment(req);
    const [delayed] = p.settle(providerRef, { delayMs: 5000 });
    expect(delayed!.deliverAfterMs).toBe(5000);

    const p2 = new MemoryProvider();
    const { providerRef: ref2 } = await p2.createPayment(req);
    const [failed] = p2.fail(ref2);
    expect(p2.parseEvent(failed!.rawBody, failed!.headers).status).toBe("failed");
  });
});
