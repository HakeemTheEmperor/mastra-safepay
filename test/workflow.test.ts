import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mastra } from "@mastra/core";
import { LibSQLStore } from "@mastra/libsql";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import { MemoryProvider } from "../src/providers/memory.js";
import { PaymentService } from "../src/service.js";
import { InMemoryIntentStore } from "../src/store.js";
import { createPayoutWorkflow } from "../src/workflow.js";

const payout = { amount: "100", currency: "USDC", destination: "vendor-x" };

/**
 * Build a PaymentService on in-memory intent store/audit (Postgres is M4). The
 * `provider` and the stores are returned so tests can inspect them.
 */
function makeService() {
  const provider = new MemoryProvider();
  const store = new InMemoryIntentStore();
  const audit = new InMemoryAudit();
  const service = new PaymentService({ provider, store, audit });
  return { service, provider, store, audit };
}

/** Register the payout workflow on a Mastra instance with LibSQL snapshots. */
function makeMastra(service: PaymentService, url: string) {
  const workflow = createPayoutWorkflow({ service });
  const storage = new LibSQLStore({ id: "mastra-storage", url });
  const mastra = new Mastra({ storage, workflows: { payoutWorkflow: workflow } });
  return mastra.getWorkflow("payoutWorkflow");
}

describe("payout workflow (FR-3)", () => {
  const tempFiles: string[] = [];
  afterEach(() => {
    tempFiles.length = 0;
  });

  it("propose -> approve -> submit -> settle -> complete; audit shows the full chain", async () => {
    const { service, provider, audit } = makeService();
    const workflow = makeMastra(service, ":memory:");

    const run = await workflow.createRun();
    const started = await run.start({ inputData: payout });
    expect(started.status).toBe("suspended");
    expect(provider.createCount).toBe(0); // nothing submitted before approval

    const approved = await run.resume({ resumeData: { approved: true, actor: "ada" } });
    expect(approved.status).toBe("suspended"); // now waiting for settlement
    expect(provider.createCount).toBe(1); // submitted exactly once

    const settled = await run.resume({ resumeData: { eventStatus: "settled" } });
    if (settled.status !== "success") throw new Error(`expected success, got ${settled.status}`);
    expect(settled.result).toMatchObject({ status: "settled" });

    const transitions = (await audit.list()).map((r) => r.transition);
    expect(transitions).toEqual(["proposed", "approved", "submitted", "settled"]);
  });

  it("declined approval finalizes without any provider call (FR-1)", async () => {
    const { service, provider, audit } = makeService();
    const workflow = makeMastra(service, ":memory:");

    const run = await workflow.createRun();
    expect((await run.start({ inputData: payout })).status).toBe("suspended");

    const result = await run.resume({ resumeData: { approved: false, reason: "over budget" } });
    if (result.status !== "success") throw new Error(`expected success, got ${result.status}`);
    expect(result.result).toMatchObject({ status: "declined" });
    expect(provider.createCount).toBe(0);
    expect((await audit.list()).map((r) => r.transition)).toEqual(["proposed", "declined"]);
  });

  it("a failed settlement finalizes the run as failed", async () => {
    const { service } = makeService();
    const workflow = makeMastra(service, ":memory:");

    const run = await workflow.createRun();
    await run.start({ inputData: payout });
    await run.resume({ resumeData: { approved: true } });
    const result = await run.resume({ resumeData: { eventStatus: "failed" } });
    if (result.status !== "success") throw new Error(`expected success, got ${result.status}`);
    expect(result.result).toMatchObject({ status: "failed" });
  });

  it("resumes correctly after a simulated restart (snapshot persistence, FR-3 AC#5)", async () => {
    // Shared service survives the "restart"; its Postgres-backed durability is
    // M4. Here we prove the WORKFLOW SNAPSHOT survives via a file-backed store.
    const { service, provider } = makeService();
    const dbFile = `file:${join(tmpdir(), `safepay-${randomUUID()}.db`)}`;

    // First "process": start and suspend at settlement, then discard the instance.
    const wf1 = makeMastra(service, dbFile);
    const run1 = await wf1.createRun();
    const runId = run1.runId;
    await run1.start({ inputData: payout });
    const afterApprove = await run1.resume({ resumeData: { approved: true } });
    expect(afterApprove.status).toBe("suspended");
    expect(provider.createCount).toBe(1);

    // Second "process": a brand-new Mastra instance on the SAME db file.
    const wf2 = makeMastra(service, dbFile);
    const run2 = await wf2.createRun({ runId });
    const settled = await run2.resume({ resumeData: { eventStatus: "settled" } });

    if (settled.status !== "success") throw new Error(`expected success, got ${settled.status}`);
    expect(settled.result).toMatchObject({ intentId: expect.any(String), status: "settled" });
    expect(provider.createCount).toBe(1); // still exactly one submission across the restart
  });
});
