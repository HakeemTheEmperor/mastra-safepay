import type { Pool } from "pg";
import { newDb } from "pg-mem";
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/providers/memory.js";
import { PaymentService } from "../src/service.js";
import { PostgresLedger } from "../src/store/postgres.js";

const payout = { amount: "100", currency: "USDC", destination: "vendor-x" };

function newLedger(): PostgresLedger {
  const db = newDb();
  const { Pool } = db.adapters.createPg();
  return new PostgresLedger(new Pool() as unknown as Pool);
}

/** A fake pool that records the transaction control statements it is asked to run. */
function recordingLedger(): { ledger: PostgresLedger; calls: string[] } {
  const calls: string[] = [];
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      return { rows: [], rowCount: 0 };
    },
    release: () => {
      calls.push("RELEASE");
    },
  };
  const pool = {
    connect: async () => client,
    query: async (sql: string) => {
      calls.push(sql);
      return { rows: [], rowCount: 0 };
    },
  };
  return { ledger: new PostgresLedger(pool as unknown as Pool), calls };
}

describe("Postgres reference store (FR-5 / §9)", () => {
  let ledger: PostgresLedger;
  let provider: MemoryProvider;
  let service: PaymentService;

  beforeEach(async () => {
    ledger = newLedger();
    await ledger.migrate();
    provider = new MemoryProvider();
    service = new PaymentService({
      provider,
      store: ledger.intents,
      audit: ledger.audit,
      transact: ledger.transact,
    });
  });

  it("persists the intent and a reconstructable append-only audit chain", async () => {
    const { intent } = await service.approveAndSubmit(payout);
    await service.applySettlement(intent.id, {
      status: "settled",
      providerRef: intent.providerRef!,
    });

    const persisted = await ledger.intents.getById(intent.id);
    expect(persisted?.status).toBe("settled");
    expect(persisted?.providerRef).toBe(intent.providerRef);

    const rows = await ledger.audit.list(intent.id);
    expect(rows.map((r) => r.transition)).toEqual([
      "proposed",
      "approved",
      "submitted",
      "settled",
    ]);
    // seq strictly increasing
    expect(rows.map((r) => r.seq)).toEqual([...rows.map((r) => r.seq)].sort((a, b) => a - b));
    expect(new Set(rows.map((r) => r.seq)).size).toBe(rows.length);
    // destination never written to the audit (FR-8)
    for (const r of rows) expect("destination" in r.meta).toBe(false);
  });

  it("enforces one intent per idempotency key (unique constraint)", async () => {
    await service.approveAndSubmit(payout);
    await service.approveAndSubmit(payout);
    expect(provider.createCount).toBe(1);
    expect(await ledger.intents.list()).toHaveLength(1);
  });

  // The transactor's control flow is asserted deterministically with a recording
  // fake pool: pg-mem cannot emulate ROLLBACK, so true atomic rollback is proven
  // against a real database in postgres-integration.test.ts (gated on DATABASE_URL).
  it("wraps the transition+audit pair in BEGIN/COMMIT, and ROLLBACKs on error (D2)", async () => {
    const commit = recordingLedger();
    const out = await commit.ledger.transact(async () => 42);
    expect(out).toBe(42);
    expect(commit.calls).toEqual(["BEGIN", "COMMIT", "RELEASE"]);

    const rollback = recordingLedger();
    await expect(
      rollback.ledger.transact(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(rollback.calls).toEqual(["BEGIN", "ROLLBACK", "RELEASE"]);
  });

  it("dedupes webhook events on (provider, event_id)", async () => {
    expect(await ledger.seen.markSeen("memory", "evt-1")).toBe(true);
    expect(await ledger.seen.markSeen("memory", "evt-1")).toBe(false);
    expect(await ledger.seen.markSeen("memory", "evt-2")).toBe(true);
    expect(await ledger.seen.markSeen("other", "evt-1")).toBe(true);
  });

  it("records a declined payout with no provider submission", async () => {
    const { intent } = await service.propose(payout);
    await service.decline({ intentId: intent.id }, "operator", "over budget");
    expect(provider.createCount).toBe(0);
    const rows = await ledger.audit.list(intent.id);
    expect(rows.map((r) => r.transition)).toEqual(["proposed", "declined"]);
    expect(rows[1]?.meta.reason).toBe("over budget");
    expect((await ledger.intents.getById(intent.id))?.status).toBe("declined");
  });
});
