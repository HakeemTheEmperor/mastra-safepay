import { describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import { MemoryProvider } from "../src/providers/memory.js";
import { InMemoryIntentStore } from "../src/store.js";
import { createPaymentTools } from "../src/tools.js";

function makeTools() {
  const provider = new MemoryProvider();
  const store = new InMemoryIntentStore();
  const audit = new InMemoryAudit();
  const tools = createPaymentTools({ provider, store, audit });
  return { tools, provider, store, audit };
}

// Helper to invoke a tool's execute without the full agent runtime.
async function run(tool: unknown, input: unknown): Promise<any> {
  const execute = (tool as { execute: (i: unknown) => Promise<unknown> }).execute;
  return execute(input);
}

describe("payment tools (FR-1 / D1)", () => {
  it("gates only the money-moving tool with requireApproval", () => {
    const { tools } = makeTools();
    expect((tools.initiatePayout as { requireApproval?: boolean }).requireApproval).toBe(true);
    expect((tools.getPaymentStatus as { requireApproval?: boolean }).requireApproval).toBeFalsy();
    expect((tools.listPayments as { requireApproval?: boolean }).requireApproval).toBeFalsy();
  });

  it("exposes the expected tool ids", () => {
    const { tools } = makeTools();
    expect((tools.initiatePayout as { id: string }).id).toBe("initiatePayout");
    expect((tools.getPaymentStatus as { id: string }).id).toBe("getPaymentStatus");
    expect((tools.listPayments as { id: string }).id).toBe("listPayments");
  });

  it("initiatePayout (post-approval) submits exactly once and is idempotent", async () => {
    const { tools, provider } = makeTools();
    const input = { amount: "100", currency: "USDC", destination: "vendor-x" };

    const first = await run(tools.initiatePayout, input);
    const second = await run(tools.initiatePayout, input);

    expect(provider.createCount).toBe(1);
    expect(first.status).toBe("submitted");
    expect(first.providerRef).toBeTruthy();
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.intentId).toBe(first.intentId);
  });

  it("read-only tool output omits the destination (FR-8)", async () => {
    const { tools } = makeTools();
    const input = { amount: "100", currency: "USDC", destination: "0xSECRET-ACCOUNT" };
    const created = await run(tools.initiatePayout, input);

    const status = await run(tools.getPaymentStatus, { intentId: created.intentId });
    expect(status).not.toHaveProperty("destination");
    expect(JSON.stringify(status)).not.toContain("0xSECRET-ACCOUNT");

    const list = await run(tools.listPayments, {});
    expect(JSON.stringify(list)).not.toContain("0xSECRET-ACCOUNT");
    expect(list.payments).toHaveLength(1);
  });
});
