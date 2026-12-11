import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import { MemoryProvider } from "../src/providers/memory.js";
import { ApprovalStateError, PaymentService } from "../src/service.js";
import { InMemoryIntentStore } from "../src/store.js";
import type { PayoutInput } from "../src/types.js";

const payout: PayoutInput = { amount: "100", currency: "USDC", destination: "vendor-x" };

function makeService() {
  const provider = new MemoryProvider();
  const store = new InMemoryIntentStore();
  const audit = new InMemoryAudit();
  let n = 0;
  const service = new PaymentService({
    provider,
    store,
    audit,
    now: () => "2026-12-11T00:00:00.000Z",
    newId: () => `id_${++n}`,
  });
  return { service, provider, store, audit };
}

describe("PaymentService", () => {
  let ctx: ReturnType<typeof makeService>;
  beforeEach(() => {
    ctx = makeService();
  });

  it("proposes idempotently: same key -> one intent, one audit row (FR-2)", async () => {
    const a = await ctx.service.propose(payout);
    const b = await ctx.service.propose(payout);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(a.intent.id).toBe(b.intent.id);
    expect(await ctx.store.list()).toHaveLength(1);
    expect(await ctx.audit.list()).toHaveLength(1);
  });

  it("approveAndSubmit twice with same key submits exactly once (FR-2 AC)", async () => {
    const first = await ctx.service.approveAndSubmit(payout);
    const second = await ctx.service.approveAndSubmit(payout);

    expect(ctx.provider.createCount).toBe(1); // exactly one provider submission
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true); // idempotent replay
    expect(first.intent.id).toBe(second.intent.id);
    expect(first.intent.providerRef).toBe(second.intent.providerRef);
    expect(await ctx.store.list()).toHaveLength(1);
  });

  it("records the full chain proposed -> approved -> submitted (FR-5)", async () => {
    await ctx.service.approveAndSubmit(payout);
    const rows = await ctx.audit.list();
    expect(rows.map((r) => r.transition)).toEqual(["proposed", "approved", "submitted"]);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    // destination never leaks into any audit row
    for (const r of rows) expect("destination" in r.meta).toBe(false);
  });

  it("declines without any provider call and records declined state (FR-1 AC)", async () => {
    const { intent } = await ctx.service.propose(payout);
    const declined = await ctx.service.decline({ intentId: intent.id }, "operator", "not now");
    expect(declined.status).toBe("declined");
    expect(ctx.provider.createCount).toBe(0); // no provider call on a decline
    const rows = await ctx.audit.list();
    expect(rows.map((r) => r.transition)).toEqual(["proposed", "declined"]);
    expect(rows[1]?.meta.reason).toBe("not now");
  });

  it("decline is idempotent once terminal", async () => {
    const { intent } = await ctx.service.propose(payout);
    await ctx.service.decline({ intentId: intent.id });
    const again = await ctx.service.decline({ intentId: intent.id });
    expect(again.status).toBe("declined");
    // no extra declined row written
    expect((await ctx.audit.list()).filter((r) => r.transition === "declined")).toHaveLength(1);
  });

  it("refuses to submit a declined intent", async () => {
    const { intent } = await ctx.service.propose(payout);
    await ctx.service.decline({ intentId: intent.id });
    await expect(ctx.service.submit(intent.id)).rejects.toBeInstanceOf(ApprovalStateError);
  });

  it("refuses to decline an already-submitted intent", async () => {
    const { intent } = await ctx.service.approveAndSubmit(payout);
    await expect(ctx.service.decline({ intentId: intent.id })).rejects.toBeInstanceOf(
      ApprovalStateError,
    );
  });

  it("looks up status by idempotency key and lists", async () => {
    const { intent } = await ctx.service.approveAndSubmit(payout);
    const byKey = await ctx.service.getStatus({ idempotencyKey: intent.idempotencyKey });
    expect(byKey.id).toBe(intent.id);
    expect(byKey.status).toBe("submitted");
    expect(await ctx.service.list({ status: "submitted" })).toHaveLength(1);
    expect(await ctx.service.list({ status: "declined" })).toHaveLength(0);
  });
});
