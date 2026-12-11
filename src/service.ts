import { randomUUID } from "node:crypto";
import type { Audit } from "./audit.js";
import { resolveIdempotencyKey } from "./idempotency.js";
import type { PaymentProvider } from "./provider.js";
import { DuplicateKeyError, type IntentStore, IntentNotFoundError } from "./store.js";
import { isTerminal, type PaymentIntent, type PayoutInput } from "./types.js";

/**
 * PaymentService — the provider-agnostic core the tools delegate to (FR-1/2/5).
 *
 * It is deliberately independent of the Mastra agent/stream runtime so the
 * correctness guarantees are unit-testable with no agent and no account. The
 * tools in `tools.ts` are a thin wiring layer over this; the payout workflow
 * (M2) will drive the same methods across its suspend/resume steps.
 */
/**
 * Runs a paired intent-transition + audit-row write atomically (FR-5 / D2 / §9).
 * The default runs the two writes inline; the Postgres store supplies one that
 * wraps them in a single DB transaction so an audit row and the transition it
 * records always commit together or not at all.
 */
export type Transactor = <T>(
  fn: (scope: { store: IntentStore; audit: Audit }) => Promise<T>,
) => Promise<T>;

export interface PaymentServiceDeps {
  provider: PaymentProvider;
  store: IntentStore;
  audit: Audit;
  /** Atomic transition+audit writer. Defaults to an inline (non-transactional) pass. */
  transact?: Transactor;
  /** Injectable clock for deterministic tests. */
  now?: () => string;
  /** Injectable id factory for deterministic tests. */
  newId?: () => string;
}

export interface SubmitResult {
  intent: PaymentIntent;
  /** True when this call hit an already-submitted intent (idempotent replay). */
  duplicate: boolean;
}

export class ApprovalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalStateError";
  }
}

export class PaymentService {
  private readonly provider: PaymentProvider;
  private readonly store: IntentStore;
  private readonly audit: Audit;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly transact: Transactor;

  constructor(deps: PaymentServiceDeps) {
    this.provider = deps.provider;
    this.store = deps.store;
    this.audit = deps.audit;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.newId = deps.newId ?? (() => randomUUID());
    this.transact =
      deps.transact ?? ((fn) => fn({ store: this.store, audit: this.audit }));
  }

  /**
   * Create a `proposed` intent, idempotently. A repeat with the same key returns
   * the original intent and writes no new rows (FR-2).
   */
  async propose(
    input: PayoutInput,
    actor = "agent",
  ): Promise<{ intent: PaymentIntent; created: boolean }> {
    const key = resolveIdempotencyKey(input);

    const existing = await this.store.getByKey(key);
    if (existing) return { intent: existing, created: false };

    const ts = this.now();
    const draft: PaymentIntent = {
      id: this.newId(),
      idempotencyKey: key,
      amount: input.amount,
      currency: input.currency,
      destination: input.destination,
      status: "proposed",
      provider: this.provider.name,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      createdAt: ts,
      updatedAt: ts,
    };

    let intent: PaymentIntent;
    try {
      intent = await this.transact(async ({ store, audit }) => {
        const inserted = await store.insert(draft);
        await audit.append({
          intentId: inserted.id,
          idempotencyKey: key,
          transition: "proposed",
          actor,
          meta: {
            amount: inserted.amount,
            currency: inserted.currency,
            status: inserted.status,
          },
        });
        return inserted;
      });
    } catch (err) {
      // Lost a race on the unique key — fold into the winner (still idempotent).
      if (err instanceof DuplicateKeyError) {
        const winner = await this.store.getByKey(key);
        if (winner) return { intent: winner, created: false };
      }
      throw err;
    }

    return { intent, created: true };
  }

  /**
   * Approve (if still proposed) and submit a payout to the provider. This is the
   * post-approval action the `initiatePayout` tool runs: `requireApproval`
   * guarantees it only executes once a human has approved (FR-1).
   *
   * Idempotent on the key: a second call once submitted returns the same intent
   * and makes no second provider call (FR-2 / D2).
   */
  async approveAndSubmit(
    input: PayoutInput,
    actor = "operator",
  ): Promise<SubmitResult> {
    const { intent } = await this.propose(input, "agent");
    return this.submit(intent.id, actor);
  }

  /** Submit an existing intent by id. Separated so the workflow (M2) can call it. */
  async submit(intentId: string, actor = "operator"): Promise<SubmitResult> {
    let intent = await this.requireIntent(intentId);

    // Already submitted (or beyond): idempotent replay, no second provider call.
    if (intent.providerRef) return { intent, duplicate: true };
    if (intent.status === "declined") {
      throw new ApprovalStateError("cannot submit a declined intent");
    }

    if (intent.status === "proposed") {
      intent = await this.transact(async ({ store, audit }) => {
        const up = await store.update(intent.id, { status: "approved" });
        await audit.append({
          intentId: up.id,
          idempotencyKey: up.idempotencyKey,
          transition: "approved",
          actor,
          meta: { status: up.status },
        });
        return up;
      });
    }

    // The provider call sits BETWEEN transactions on purpose: it is an external
    // side effect and must not hold a DB transaction open. Idempotency on the
    // key (provider + unique constraint) keeps this exactly-once.
    const payment = await this.provider.createPayment({
      idempotencyKey: intent.idempotencyKey,
      amount: intent.amount,
      currency: intent.currency,
      destination: intent.destination,
    });

    intent = await this.transact(async ({ store, audit }) => {
      const up = await store.update(intent.id, {
        providerRef: payment.providerRef,
        status: "submitted",
      });
      await audit.append({
        intentId: up.id,
        idempotencyKey: up.idempotencyKey,
        transition: "submitted",
        actor,
        meta: { status: up.status, providerRef: payment.providerRef },
      });
      return up;
    });
    return { intent, duplicate: false };
  }

  /**
   * Apply a settlement outcome to a submitted intent (FR-3 finalize, FR-4
   * monotonic status). Terminal states are never overwritten, so a replayed or
   * late event is a no-op (`applied: false`). Event-id dedupe across deliveries
   * is the webhook receiver's job (M3); this is the state-transition guard.
   */
  async applySettlement(
    intentId: string,
    event: { status: "settled" | "failed"; providerRef?: string; eventId?: string },
    actor = "provider",
  ): Promise<{ intent: PaymentIntent; applied: boolean }> {
    let intent = await this.requireIntent(intentId);

    // Monotonic: a terminal intent is never re-transitioned (handles late/replayed events).
    if (isTerminal(intent.status)) return { intent, applied: false };

    if (intent.status !== "submitted") {
      throw new ApprovalStateError(
        `can only settle a submitted intent, not one that is ${intent.status}`,
      );
    }

    intent = await this.transact(async ({ store, audit }) => {
      const up = await store.update(intent.id, { status: event.status });
      await audit.append({
        intentId: up.id,
        idempotencyKey: up.idempotencyKey,
        transition: event.status,
        actor,
        meta: event.providerRef
          ? { status: up.status, providerRef: event.providerRef }
          : { status: up.status },
      });
      return up;
    });
    return { intent, applied: true };
  }

  /**
   * Record a declined approval (FR-1). No provider call is made and the intent
   * moves to a terminal `declined` state. Wired to `agent.declineToolCall` at
   * the agent/workflow layer; exposed here so the mechanism is unit-testable.
   */
  async decline(
    ref: { intentId?: string; idempotencyKey?: string },
    actor = "operator",
    reason?: string,
  ): Promise<PaymentIntent> {
    let intent = await this.resolve(ref);
    if (intent.providerRef) {
      throw new ApprovalStateError("cannot decline an already-submitted intent");
    }
    if (isTerminal(intent.status)) return intent;

    intent = await this.transact(async ({ store, audit }) => {
      const up = await store.update(intent.id, { status: "declined" });
      await audit.append({
        intentId: up.id,
        idempotencyKey: up.idempotencyKey,
        transition: "declined",
        actor,
        meta: reason ? { status: up.status, reason } : { status: up.status },
      });
      return up;
    });
    return intent;
  }

  async getStatus(ref: {
    intentId?: string;
    idempotencyKey?: string;
  }): Promise<PaymentIntent> {
    return this.resolve(ref);
  }

  async list(filter?: {
    status?: PaymentIntent["status"];
    limit?: number;
  }): Promise<PaymentIntent[]> {
    return this.store.list(filter);
  }

  private async resolve(ref: {
    intentId?: string;
    idempotencyKey?: string;
  }): Promise<PaymentIntent> {
    if (ref.intentId) return this.requireIntent(ref.intentId);
    if (ref.idempotencyKey) {
      const found = await this.store.getByKey(ref.idempotencyKey);
      if (found) return found;
      throw new IntentNotFoundError(ref.idempotencyKey);
    }
    throw new IntentNotFoundError("<no intentId or idempotencyKey given>");
  }

  private async requireIntent(id: string): Promise<PaymentIntent> {
    const intent = await this.store.getById(id);
    if (!intent) throw new IntentNotFoundError(id);
    return intent;
  }
}
