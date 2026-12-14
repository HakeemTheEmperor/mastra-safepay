import { createHash, createHmac } from "node:crypto";
import type { HttpRequest, HttpReply, HttpTransport } from "../../src/providers/yellowcard.js";

/**
 * A local stand-in for the companion Yellow Card kit's simulator (§11).
 *
 * Implements just enough of the provisional HTTP surface the adapter calls
 * (POST /payments with Idempotency-Key, GET /payments/:id) and signs webhooks
 * with the same HMAC scheme the adapter verifies — so the whole suite runs
 * offline with no account. Also exposes settle/fail/duplicate/drop controls that
 * mirror MemoryProvider's, to drive the workflow's settlement step.
 */

export interface SimWebhookDelivery {
  rawBody: string;
  headers: Record<string, string>;
}

export interface EmitOptions {
  duplicate?: boolean;
  drop?: boolean;
  eventId?: string;
}

type SimStatus = "pending" | "completed" | "failed";

interface SimPayment {
  id: string;
  idempotencyKey: string;
  status: SimStatus;
}

export class YellowCardSimulator {
  private readonly webhookSecret: string;
  private readonly signatureHeader: string;
  private readonly byId = new Map<string, SimPayment>();
  private readonly idByKey = new Map<string, string>();
  private eventSeq = 0;

  constructor(opts: { webhookSecret: string; signatureHeader?: string }) {
    this.webhookSecret = opts.webhookSecret;
    this.signatureHeader = opts.signatureHeader ?? "x-yc-signature";
  }

  /** The transport to hand to `new YellowCardProvider({ transport })`. */
  readonly transport: HttpTransport = async (req: HttpRequest): Promise<HttpReply> => {
    const path = req.url.replace(/^.*\/v1/, "").replace(/^.*yellowcard\.invalid\/v1/, "");

    if (req.method === "POST" && path === "/payments") {
      const key = req.headers["Idempotency-Key"] ?? req.headers["idempotency-key"];
      if (!key) return { status: 400, body: JSON.stringify({ error: "missing idempotency key" }) };

      const existingId = this.idByKey.get(key);
      if (existingId) {
        const p = this.byId.get(existingId)!;
        return { status: 200, body: JSON.stringify({ id: p.id, status: p.status }) };
      }
      const id = `yc_${createHash("sha256").update(key).digest("hex").slice(0, 20)}`;
      const payment: SimPayment = { id, idempotencyKey: key, status: "pending" };
      this.byId.set(id, payment);
      this.idByKey.set(key, id);
      return { status: 201, body: JSON.stringify({ id, status: payment.status }) };
    }

    if (req.method === "GET" && path.startsWith("/payments/")) {
      const id = decodeURIComponent(path.slice("/payments/".length));
      const p = this.byId.get(id);
      if (!p) return { status: 404, body: JSON.stringify({ error: "not found" }) };
      return { status: 200, body: JSON.stringify({ id: p.id, status: p.status }) };
    }

    return { status: 404, body: JSON.stringify({ error: "unknown route" }) };
  };

  settle(providerRef: string, opts: EmitOptions = {}): SimWebhookDelivery[] {
    return this.emit(providerRef, "completed", opts);
  }

  fail(providerRef: string, opts: EmitOptions = {}): SimWebhookDelivery[] {
    return this.emit(providerRef, "failed", opts);
  }

  private emit(providerRef: string, status: SimStatus, opts: EmitOptions): SimWebhookDelivery[] {
    const p = this.byId.get(providerRef);
    if (!p) throw new Error(`unknown payment: ${providerRef}`);
    p.status = status;
    if (opts.drop) return [];

    const eventId = opts.eventId ?? `ycevt_${++this.eventSeq}_${providerRef}`;
    const rawBody = JSON.stringify({ eventId, paymentId: providerRef, status });
    const delivery: SimWebhookDelivery = {
      rawBody,
      headers: { [this.signatureHeader]: this.sign(rawBody) },
    };
    return opts.duplicate ? [delivery, { ...delivery }] : [delivery];
  }

  private sign(rawBody: string): string {
    // Base64 HMAC-SHA256, matching the adapter and the yellowcard-webhooks kit.
    return createHmac("sha256", this.webhookSecret).update(rawBody).digest("base64");
  }
}
