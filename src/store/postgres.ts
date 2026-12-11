import type { Pool, PoolClient } from "pg";
import type { Audit, AuditInput, AuditRow, AuditTransition } from "../audit.js";
import { redactMeta } from "../redact.js";
import type { Transactor } from "../service.js";
import {
  DuplicateKeyError,
  type IntentStore,
  IntentNotFoundError,
} from "../store.js";
import type { PaymentIntent, PaymentStatus } from "../types.js";
import type { WebhookSeenStore } from "../webhook.js";

/**
 * Postgres reference store (FR-5 / §9 / M4).
 *
 * Backs the three seams — intents, append-only audit, webhook-dedupe — on the
 * reference tables, and supplies a {@link Transactor} so the intent transition
 * and its audit row commit in ONE transaction (D2). The module imports only
 * pg's TYPES: the caller injects a `pg.Pool`, so nothing here pulls a database
 * driver into the package at runtime.
 */

/** Something that can run a query — a Pool or a transaction-bound PoolClient. */
type Queryable = Pick<Pool | PoolClient, "query">;

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS mp_payment_intent (
  id              TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE NOT NULL,
  amount          TEXT NOT NULL,
  currency        TEXT NOT NULL,
  destination     TEXT NOT NULL,
  status          TEXT NOT NULL,
  provider        TEXT NOT NULL,
  provider_ref    TEXT,
  run_id          TEXT,
  created_at      TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS mp_audit (
  seq             BIGSERIAL PRIMARY KEY,
  intent_id       TEXT NOT NULL REFERENCES mp_payment_intent(id),
  idempotency_key TEXT NOT NULL,
  transition      TEXT NOT NULL,
  actor           TEXT NOT NULL,
  at              TIMESTAMPTZ NOT NULL,
  meta            JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE IF NOT EXISTS mp_webhook_seen (
  provider   TEXT NOT NULL,
  event_id   TEXT NOT NULL,
  seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);
`;

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined;
  if (!e) return false;
  if (e.code === "23505") return true;
  return /unique|duplicate|violat/i.test(e.message ?? "");
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  if (typeof value === "number") return new Date(value).toISOString();
  return new Date().toISOString();
}

interface IntentRow {
  id: string;
  idempotency_key: string;
  amount: string;
  currency: string;
  destination: string;
  status: string;
  provider: string;
  provider_ref: string | null;
  run_id: string | null;
  created_at: unknown;
  updated_at: unknown;
}

function rowToIntent(row: IntentRow): PaymentIntent {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    amount: row.amount,
    currency: row.currency,
    destination: row.destination,
    status: row.status as PaymentStatus,
    provider: row.provider,
    ...(row.provider_ref !== null ? { providerRef: row.provider_ref } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

class PgIntentStore implements IntentStore {
  constructor(private readonly db: Queryable) {}

  async getById(id: string): Promise<PaymentIntent | undefined> {
    const r = await this.db.query("SELECT * FROM mp_payment_intent WHERE id = $1", [id]);
    return r.rows[0] ? rowToIntent(r.rows[0] as IntentRow) : undefined;
  }

  async getByKey(idempotencyKey: string): Promise<PaymentIntent | undefined> {
    const r = await this.db.query(
      "SELECT * FROM mp_payment_intent WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    return r.rows[0] ? rowToIntent(r.rows[0] as IntentRow) : undefined;
  }

  async getByProviderRef(providerRef: string): Promise<PaymentIntent | undefined> {
    const r = await this.db.query(
      "SELECT * FROM mp_payment_intent WHERE provider_ref = $1",
      [providerRef],
    );
    return r.rows[0] ? rowToIntent(r.rows[0] as IntentRow) : undefined;
  }

  async insert(intent: PaymentIntent): Promise<PaymentIntent> {
    try {
      const r = await this.db.query(
        `INSERT INTO mp_payment_intent
           (id, idempotency_key, amount, currency, destination, status, provider, provider_ref, run_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          intent.id,
          intent.idempotencyKey,
          intent.amount,
          intent.currency,
          intent.destination,
          intent.status,
          intent.provider,
          intent.providerRef ?? null,
          intent.runId ?? null,
          intent.createdAt,
          intent.updatedAt,
        ],
      );
      return rowToIntent(r.rows[0] as IntentRow);
    } catch (err) {
      if (isUniqueViolation(err)) throw new DuplicateKeyError(intent.idempotencyKey);
      throw err;
    }
  }

  async update(
    id: string,
    patch: Partial<Omit<PaymentIntent, "id" | "idempotencyKey" | "createdAt">>,
  ): Promise<PaymentIntent> {
    const columns: Record<string, string> = {
      amount: "amount",
      currency: "currency",
      destination: "destination",
      status: "status",
      provider: "provider",
      providerRef: "provider_ref",
      runId: "run_id",
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    for (const [key, col] of Object.entries(columns)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value !== undefined) {
        sets.push(`${col} = $${i++}`);
        values.push(value);
      }
    }
    sets.push("updated_at = now()");
    values.push(id);

    const r = await this.db.query(
      `UPDATE mp_payment_intent SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`,
      values,
    );
    if (!r.rows[0]) throw new IntentNotFoundError(id);
    return rowToIntent(r.rows[0] as IntentRow);
  }

  async list(filter?: {
    status?: PaymentStatus;
    limit?: number;
  }): Promise<PaymentIntent[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    let i = 1;
    if (filter?.status) {
      where.push(`status = $${i++}`);
      values.push(filter.status);
    }
    let sql = "SELECT * FROM mp_payment_intent";
    if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
    sql += " ORDER BY created_at ASC, id ASC";
    if (typeof filter?.limit === "number") {
      sql += ` LIMIT $${i++}`;
      values.push(filter.limit);
    }
    const r = await this.db.query(sql, values);
    return (r.rows as IntentRow[]).map(rowToIntent);
  }
}

class PgAudit implements Audit {
  constructor(private readonly db: Queryable) {}

  async append(input: AuditInput): Promise<AuditRow> {
    const meta = redactMeta(input.meta);
    const at = input.at ?? new Date().toISOString();
    const r = await this.db.query(
      `INSERT INTO mp_audit (intent_id, idempotency_key, transition, actor, at, meta)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)
       RETURNING seq, at`,
      [
        input.intentId,
        input.idempotencyKey,
        input.transition,
        input.actor,
        at,
        JSON.stringify(meta),
      ],
    );
    const row = r.rows[0] as { seq: number | string; at: unknown };
    return {
      seq: Number(row.seq),
      intentId: input.intentId,
      idempotencyKey: input.idempotencyKey,
      transition: input.transition,
      actor: input.actor,
      at: toIso(row.at),
      meta,
    };
  }

  async list(intentId?: string): Promise<AuditRow[]> {
    const sql = intentId
      ? "SELECT * FROM mp_audit WHERE intent_id = $1 ORDER BY seq ASC"
      : "SELECT * FROM mp_audit ORDER BY seq ASC";
    const r = await this.db.query(sql, intentId ? [intentId] : []);
    return (r.rows as Array<Record<string, unknown>>).map((row) => ({
      seq: Number(row.seq),
      intentId: row.intent_id as string,
      idempotencyKey: row.idempotency_key as string,
      transition: row.transition as AuditTransition,
      actor: row.actor as string,
      at: toIso(row.at),
      meta: normalizeMeta(row.meta),
    }));
  }
}

function normalizeMeta(value: unknown): Record<string, string | number | boolean> {
  if (value && typeof value === "object") {
    return value as Record<string, string | number | boolean>;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as Record<string, string | number | boolean>;
    } catch {
      return {};
    }
  }
  return {};
}

class PgWebhookSeen implements WebhookSeenStore {
  constructor(private readonly db: Queryable) {}

  async markSeen(provider: string, eventId: string): Promise<boolean> {
    // Plain insert + catch on the primary-key violation: atomic in Postgres and
    // the one test-and-set shape that reads identically across drivers (an
    // ON CONFLICT rowCount is not reported consistently by every engine).
    try {
      await this.db.query(
        "INSERT INTO mp_webhook_seen (provider, event_id) VALUES ($1,$2)",
        [provider, eventId],
      );
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }
}

/**
 * The Postgres reference store. Construct it with a `pg.Pool`, call
 * {@link migrate} once, then wire `intents` / `audit` / `seen` / `transact`
 * into a {@link PaymentService}.
 */
export class PostgresLedger {
  readonly intents: IntentStore;
  readonly audit: Audit;
  readonly seen: WebhookSeenStore;

  constructor(private readonly pool: Pool) {
    this.intents = new PgIntentStore(pool);
    this.audit = new PgAudit(pool);
    this.seen = new PgWebhookSeen(pool);
  }

  /** Create the reference tables if they do not exist. */
  async migrate(): Promise<void> {
    await this.pool.query(MIGRATION_SQL);
  }

  /** Atomic transition+audit writer (D2): both writes share one transaction. */
  transact: Transactor = async (fn) => {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn({
        store: new PgIntentStore(client),
        audit: new PgAudit(client),
      });
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* ignore rollback error — surface the original */
      }
      throw err;
    } finally {
      client.release();
    }
  };
}
