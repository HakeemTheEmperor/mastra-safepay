import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  PaymentEvent,
  PaymentProvider,
  ProviderPayment,
  ProviderPaymentRequest,
  ProviderStatus,
  WebhookHeaders,
} from "../provider.js";

/**
 * YellowCardProvider — the first real provider adapter (FR-7 / D4 / R4).
 *
 * EXPERIMENTAL. It wraps the companion Yellow Card kit's HTTP surface behind the
 * same {@link PaymentProvider} seam as MemoryProvider, so it swaps in with no
 * change to the tools or workflow. The exact request/response fields and the
 * inbound-HMAC byte ordering are PROVISIONAL and pending sandbox confirmation
 * (R4); both are isolated here (see {@link computeSignature} and the status map)
 * so a correction is localized.
 *
 * No SDK is imported: the adapter talks through an injectable {@link HttpTransport}
 * (default: global fetch), which is also how the simulator drives it offline.
 */

export interface HttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface HttpReply {
  status: number;
  body: string;
}

export type HttpTransport = (req: HttpRequest) => Promise<HttpReply>;

export interface YellowCardProviderOptions {
  apiKey: string;
  webhookSecret: string;
  /** Sandbox/base URL. Default is a clearly non-production placeholder. */
  baseUrl?: string;
  /** Injectable transport; defaults to a global-fetch implementation. */
  transport?: HttpTransport;
  /** Signature header the webhook carries. Provisional (R4). */
  signatureHeader?: string;
  /** Provider name stored on the intent. */
  name?: string;
}

export class YellowCardError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "YellowCardError";
  }
}

/** Provisional Yellow Card status strings → our provider status (R4). */
const SETTLED = new Set(["completed", "complete", "settled", "success", "successful"]);
const FAILED = new Set(["failed", "rejected", "cancelled", "canceled", "expired"]);

function mapStatus(raw: unknown): ProviderStatus {
  const s = String(raw ?? "").toLowerCase();
  if (SETTLED.has(s)) return "settled";
  if (FAILED.has(s)) return "failed";
  return "pending";
}

const defaultTransport: HttpTransport = async (req) => {
  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    ...(req.body !== undefined ? { body: req.body } : {}),
  });
  return { status: res.status, body: await res.text() };
};

export class YellowCardProvider implements PaymentProvider {
  /** Marks this adapter as not yet production-ready (D4). */
  readonly experimental = true;
  readonly name: string;

  private readonly apiKey: string;
  private readonly webhookSecret: string;
  private readonly baseUrl: string;
  private readonly transport: HttpTransport;
  private readonly signatureHeader: string;

  constructor(opts: YellowCardProviderOptions) {
    this.apiKey = opts.apiKey;
    this.webhookSecret = opts.webhookSecret;
    this.baseUrl = (opts.baseUrl ?? "https://sandbox.yellowcard.invalid/v1").replace(/\/$/, "");
    this.transport = opts.transport ?? defaultTransport;
    this.signatureHeader = opts.signatureHeader ?? "x-yc-signature";
    this.name = opts.name ?? "yellowcard";
  }

  async createPayment(req: ProviderPaymentRequest): Promise<ProviderPayment> {
    // Idempotency-Key makes a retried submission a no-op on Yellow Card's side (D2).
    const reply = await this.transport({
      method: "POST",
      url: `${this.baseUrl}/payments`,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Idempotency-Key": req.idempotencyKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: req.amount,
        currency: req.currency,
        destination: req.destination,
      }),
    });
    if (reply.status >= 300) {
      throw new YellowCardError(`createPayment failed (${reply.status})`, reply.status);
    }
    const data = JSON.parse(reply.body) as { id: string; status: string };
    return { providerRef: data.id, status: mapStatus(data.status) };
  }

  async getPayment(providerRef: string): Promise<ProviderPayment> {
    const reply = await this.transport({
      method: "GET",
      url: `${this.baseUrl}/payments/${encodeURIComponent(providerRef)}`,
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (reply.status >= 300) {
      throw new YellowCardError(`getPayment failed (${reply.status})`, reply.status);
    }
    const data = JSON.parse(reply.body) as { id: string; status: string };
    return { providerRef: data.id, status: mapStatus(data.status) };
  }

  verifyWebhook(rawBody: string, headers: WebhookHeaders): boolean {
    const provided = headerValue(headers, this.signatureHeader);
    if (!provided) return false;
    const expected = this.computeSignature(rawBody);
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false; // timingSafeEqual throws on length mismatch
    return timingSafeEqual(a, b);
  }

  parseEvent(rawBody: string, _headers: WebhookHeaders): PaymentEvent {
    const data = JSON.parse(rawBody) as {
      id?: string;
      eventId?: string;
      paymentId?: string;
      reference?: string;
      status: string;
    };
    const eventId = data.eventId ?? data.id ?? "";
    const providerRef = data.paymentId ?? data.reference ?? "";
    return { eventId, providerRef, status: mapStatus(data.status), raw: data };
  }

  /**
   * The inbound-HMAC byte-check (R4): base64 HMAC-SHA256 over the raw body, as
   * the companion yellowcard-webhooks kit verifies X-YC-Signature. The exact
   * preimage (e.g. whether a timestamp is prepended) is still pending sandbox
   * confirmation; keep this the single place that would change.
   */
  private computeSignature(rawBody: string): string {
    return createHmac("sha256", this.webhookSecret).update(rawBody).digest("base64");
  }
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
