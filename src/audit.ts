import { redactMeta } from "./redact.js";

/**
 * Append-only audit trail (FR-5 / D2).
 *
 * Every lifecycle transition is written once; no row is ever updated or deleted.
 * The full lifecycle of any payout is reconstructable from the log alone. `meta`
 * is redacted on write (FR-8) — the sink never sees `destination`, secrets, or
 * raw payloads.
 *
 * M1 ships an in-memory sink; M4 backs this with Postgres, where the audit write
 * and the intent transition share one transaction.
 */

export type AuditTransition =
  | "proposed"
  | "approved"
  | "declined"
  | "submitted"
  | "settled"
  | "failed";

export interface AuditRow {
  seq: number;
  intentId: string;
  idempotencyKey: string;
  transition: AuditTransition;
  actor: string;
  at: string;
  meta: Record<string, string | number | boolean>;
}

export interface AuditInput {
  intentId: string;
  idempotencyKey: string;
  transition: AuditTransition;
  actor: string;
  /** Redacted on write — only allowlisted keys survive. */
  meta?: Record<string, unknown>;
  /** Override timestamp (tests); defaults to now. */
  at?: string;
}

export interface Audit {
  append(input: AuditInput): Promise<AuditRow>;
  list(intentId?: string): Promise<AuditRow[]>;
}

/** In-memory append-only {@link Audit}. Rows are never mutated or removed. */
export class InMemoryAudit implements Audit {
  private readonly rows: AuditRow[] = [];
  private seq = 0;

  async append(input: AuditInput): Promise<AuditRow> {
    const row: AuditRow = {
      seq: ++this.seq,
      intentId: input.intentId,
      idempotencyKey: input.idempotencyKey,
      transition: input.transition,
      actor: input.actor,
      at: input.at ?? new Date().toISOString(),
      meta: redactMeta(input.meta),
    };
    // Freeze so an accidental later mutation cannot rewrite history.
    this.rows.push(Object.freeze(row) as AuditRow);
    return { ...row, meta: { ...row.meta } };
  }

  async list(intentId?: string): Promise<AuditRow[]> {
    const rows = intentId
      ? this.rows.filter((r) => r.intentId === intentId)
      : this.rows;
    return rows.map((r) => ({ ...r, meta: { ...r.meta } }));
  }
}
