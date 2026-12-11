import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/providers/memory.js";
import { PaymentService } from "../src/service.js";
import { PostgresLedger } from "../src/store/postgres.js";

/**
 * Real-Postgres integration (gated on DATABASE_URL).
 *
 * pg-mem (postgres.test.ts) cannot emulate transaction ROLLBACK, so the true
 * atomic-commit guarantee (D2) and real dedupe are proven here against an actual
 * database. Skipped when DATABASE_URL is unset; CI provides a Postgres service.
 * NOTE: beforeAll drops the mp_* tables — point it at a throwaway database.
 */

const url = process.env.DATABASE_URL;
const payout = { amount: "100", currency: "USDC", destination: "vendor-x" };

describe.skipIf(!url)("Postgres reference store — real database (FR-5 / §9 / D2)", () => {
  let pool: pg.Pool;
  let ledger: PostgresLedger;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query(
      "DROP TABLE IF EXISTS mp_audit, mp_webhook_seen, mp_payment_intent CASCADE",
    );
    ledger = new PostgresLedger(pool);
    await ledger.migrate();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("persists the full lifecycle with an append-only audit chain", async () => {
    const provider = new MemoryProvider();
    const service = new PaymentService({
      provider,
      store: ledger.intents,
      audit: ledger.audit,
      transact: ledger.transact,
    });

    const { intent } = await service.approveAndSubmit(payout);
    await service.applySettlement(intent.id, {
      status: "settled",
      providerRef: intent.providerRef!,
    });

    expect((await ledger.intents.getById(intent.id))?.status).toBe("settled");
    const rows = await ledger.audit.list(intent.id);
    expect(rows.map((r) => r.transition)).toEqual([
      "proposed",
      "approved",
      "submitted",
      "settled",
    ]);
    for (const r of rows) expect("destination" in r.meta).toBe(false);
  });

  it("rolls BOTH writes back when the transaction fails (true atomicity, D2)", async () => {
    const service = new PaymentService({
      provider: new MemoryProvider(),
      store: ledger.intents,
      audit: ledger.audit,
      transact: ledger.transact,
    });
    const { intent } = await service.propose({
      ...payout,
      idempotencyKey: "rollback-key",
    });

    await expect(
      ledger.transact(async ({ store, audit }) => {
        await store.update(intent.id, { status: "approved" });
        await audit.append({
          intentId: intent.id,
          idempotencyKey: intent.idempotencyKey,
          transition: "approved",
          actor: "operator",
        });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect((await ledger.intents.getById(intent.id))?.status).toBe("proposed");
    expect((await ledger.audit.list(intent.id)).map((r) => r.transition)).toEqual([
      "proposed",
    ]);
  });

  it("dedupes webhook events atomically on (provider, event_id)", async () => {
    expect(await ledger.seen.markSeen("memory", "evt-real")).toBe(true);
    expect(await ledger.seen.markSeen("memory", "evt-real")).toBe(false);
  });
});
