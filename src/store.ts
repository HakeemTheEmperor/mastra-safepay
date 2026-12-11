import type { PaymentIntent } from "./types.js";

/**
 * Intent store seam.
 *
 * The reference template backs this with Postgres (M4); M1 ships an in-memory
 * implementation that is enough to prove idempotency and the tool contract with
 * no database. The unique constraint on `idempotencyKey` is what makes
 * "exactly one intent per key" true (FR-2).
 */
export interface IntentStore {
  getById(id: string): Promise<PaymentIntent | undefined>;
  getByKey(idempotencyKey: string): Promise<PaymentIntent | undefined>;
  /** Look up by provider reference — the webhook/reconcile mapping key (FR-4/6). */
  getByProviderRef(providerRef: string): Promise<PaymentIntent | undefined>;
  /**
   * Insert a new intent. Rejects with {@link DuplicateKeyError} if the
   * idempotency key is already present — callers treat that as "already exists".
   */
  insert(intent: PaymentIntent): Promise<PaymentIntent>;
  /** Apply a partial update and return the new row. */
  update(
    id: string,
    patch: Partial<Omit<PaymentIntent, "id" | "idempotencyKey" | "createdAt">>,
  ): Promise<PaymentIntent>;
  list(filter?: { status?: PaymentIntent["status"]; limit?: number }): Promise<PaymentIntent[]>;
}

export class DuplicateKeyError extends Error {
  constructor(public readonly idempotencyKey: string) {
    super(`intent with idempotency key already exists: ${idempotencyKey}`);
    this.name = "DuplicateKeyError";
  }
}

export class IntentNotFoundError extends Error {
  constructor(public readonly ref: string) {
    super(`payment intent not found: ${ref}`);
    this.name = "IntentNotFoundError";
  }
}

/** In-memory {@link IntentStore} for tests and the zero-setup demo. */
export class InMemoryIntentStore implements IntentStore {
  private readonly byId = new Map<string, PaymentIntent>();
  private readonly idByKey = new Map<string, string>();

  async getById(id: string): Promise<PaymentIntent | undefined> {
    const row = this.byId.get(id);
    return row ? { ...row } : undefined;
  }

  async getByKey(idempotencyKey: string): Promise<PaymentIntent | undefined> {
    const id = this.idByKey.get(idempotencyKey);
    return id ? this.getById(id) : undefined;
  }

  async getByProviderRef(providerRef: string): Promise<PaymentIntent | undefined> {
    for (const row of this.byId.values()) {
      if (row.providerRef === providerRef) return { ...row };
    }
    return undefined;
  }

  async insert(intent: PaymentIntent): Promise<PaymentIntent> {
    if (this.idByKey.has(intent.idempotencyKey)) {
      throw new DuplicateKeyError(intent.idempotencyKey);
    }
    const row = { ...intent };
    this.byId.set(row.id, row);
    this.idByKey.set(row.idempotencyKey, row.id);
    return { ...row };
  }

  async update(
    id: string,
    patch: Partial<Omit<PaymentIntent, "id" | "idempotencyKey" | "createdAt">>,
  ): Promise<PaymentIntent> {
    const existing = this.byId.get(id);
    if (!existing) throw new IntentNotFoundError(id);
    const next: PaymentIntent = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.byId.set(id, next);
    return { ...next };
  }

  async list(filter?: {
    status?: PaymentIntent["status"];
    limit?: number;
  }): Promise<PaymentIntent[]> {
    let rows = [...this.byId.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    if (filter?.status) rows = rows.filter((r) => r.status === filter.status);
    if (typeof filter?.limit === "number") rows = rows.slice(0, filter.limit);
    return rows.map((r) => ({ ...r }));
  }
}
