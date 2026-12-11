import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  PaymentEvent,
  PaymentProvider,
  ProviderPayment,
  ProviderPaymentRequest,
  ProviderStatus,
  WebhookHeaders,
} from "../provider.js";

/**
 * MemoryProvider — the default provider (FR-7 / D4).
 *
 * A deterministic, in-memory fake payment API that needs no account and no
 * network. It can settle, fail, duplicate, delay, or drop a settlement webhook
 * on command, so the whole correctness suite (idempotency, dedupe, monotonic
 * status, reconciliation, restart recovery) is provable offline.
 *
 * This is the *payment* provider, not the Mastra storage layer: it holds no
 * snapshots and nothing here needs to survive a restart.
 */

export const MEMORY_SIGNATURE_HEADER = "x-memory-signature";

export interface MemoryProviderOptions {
  /** Webhook signing secret. A fixed default keeps tests deterministic. */
  secret?: string;
}

/** A ready-to-post webhook delivery (what a real provider would send you). */
export interface WebhookDelivery {
  rawBody: string;
  headers: WebhookHeaders;
  /** Hint for a delayed delivery (D: "delay a webhook"); consumer may honour it. */
  deliverAfterMs?: number;
}

/** Controls for how a settlement/failure event is emitted. */
export interface EmitOptions {
  /** Emit the same event twice (same eventId) to exercise dedupe (FR-4). */
  duplicate?: boolean;
  /** Emit nothing — simulates a dropped webhook for reconciliation (FR-6). */
  drop?: boolean;
  /** Attach a delay hint to the delivery. */
  delayMs?: number;
  /** Override the event id (otherwise deterministic). */
  eventId?: string;
}

interface Record {
  providerRef: string;
  idempotencyKey: string;
  amount: string;
  currency: string;
  destination: string;
  status: ProviderStatus;
}

export class MemoryProvider implements PaymentProvider {
  readonly name = "memory";

  /** Number of createPayment calls — lets tests assert "exactly one submission". */
  createCount = 0;

  private readonly secret: string;
  private readonly byRef = new Map<string, Record>();
  private readonly refByKey = new Map<string, string>();
  private eventSeq = 0;

  constructor(opts: MemoryProviderOptions = {}) {
    this.secret = opts.secret ?? "memory-test-secret";
  }

  async createPayment(req: ProviderPaymentRequest): Promise<ProviderPayment> {
    this.createCount += 1;

    // Provider-side idempotency: same key always yields the same payment.
    const existingRef = this.refByKey.get(req.idempotencyKey);
    if (existingRef) {
      const rec = this.byRef.get(existingRef)!;
      return { providerRef: rec.providerRef, status: rec.status };
    }

    const providerRef = `mempay_${sha256(req.idempotencyKey).slice(0, 24)}`;
    const rec: Record = {
      providerRef,
      idempotencyKey: req.idempotencyKey,
      amount: req.amount,
      currency: req.currency,
      destination: req.destination,
      status: "pending",
    };
    this.byRef.set(providerRef, rec);
    this.refByKey.set(req.idempotencyKey, providerRef);
    return { providerRef, status: "pending" };
  }

  async getPayment(providerRef: string): Promise<ProviderPayment> {
    const rec = this.byRef.get(providerRef);
    if (!rec) throw new Error(`unknown providerRef: ${providerRef}`);
    return { providerRef: rec.providerRef, status: rec.status };
  }

  verifyWebhook(rawBody: string, headers: WebhookHeaders): boolean {
    const provided = headerValue(headers, MEMORY_SIGNATURE_HEADER);
    if (!provided) return false;
    const expected = this.sign(rawBody);
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    // Length check first: timingSafeEqual throws on unequal lengths.
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  parseEvent(rawBody: string, _headers: WebhookHeaders): PaymentEvent {
    const obj = JSON.parse(rawBody) as {
      eventId: string;
      providerRef: string;
      status: ProviderStatus;
    };
    return {
      eventId: obj.eventId,
      providerRef: obj.providerRef,
      status: obj.status,
      raw: obj,
    };
  }

  // -- Test/demo controls (deterministic settlement; back M3 webhook tests) -----

  /** Settle a payment and return the webhook delivery(ies) a provider would send. */
  settle(providerRef: string, opts: EmitOptions = {}): WebhookDelivery[] {
    return this.emit(providerRef, "settled", opts);
  }

  /** Fail a payment and return the webhook delivery(ies). */
  fail(providerRef: string, opts: EmitOptions = {}): WebhookDelivery[] {
    return this.emit(providerRef, "failed", opts);
  }

  private emit(
    providerRef: string,
    status: Exclude<ProviderStatus, "pending">,
    opts: EmitOptions,
  ): WebhookDelivery[] {
    const rec = this.byRef.get(providerRef);
    if (!rec) throw new Error(`unknown providerRef: ${providerRef}`);
    rec.status = status;

    if (opts.drop) return [];

    const eventId = opts.eventId ?? `evt_${++this.eventSeq}_${providerRef}`;
    const delivery = this.buildDelivery({ eventId, providerRef, status }, opts.delayMs);
    return opts.duplicate ? [delivery, { ...delivery }] : [delivery];
  }

  /** Build a signed delivery for an arbitrary event — a fixture for edge cases
   * the settle/fail helpers don't cover (e.g. a non-terminal "pending" event). */
  signedWebhook(event: {
    eventId: string;
    providerRef: string;
    status: ProviderStatus;
  }): WebhookDelivery {
    return this.buildDelivery(event);
  }

  private buildDelivery(
    event: { eventId: string; providerRef: string; status: ProviderStatus },
    delayMs?: number,
  ): WebhookDelivery {
    const rawBody = JSON.stringify(event);
    const delivery: WebhookDelivery = {
      rawBody,
      headers: { [MEMORY_SIGNATURE_HEADER]: this.sign(rawBody) },
    };
    if (typeof delayMs === "number") delivery.deliverAfterMs = delayMs;
    return delivery;
  }

  private sign(rawBody: string): string {
    return createHmac("sha256", this.secret).update(rawBody).digest("hex");
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function headerValue(headers: WebhookHeaders, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}
