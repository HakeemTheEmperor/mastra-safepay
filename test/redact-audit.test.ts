import { describe, expect, it } from "vitest";
import { InMemoryAudit } from "../src/audit.js";
import { AUDIT_META_ALLOWLIST, redactMeta } from "../src/redact.js";

describe("redaction (FR-8)", () => {
  it("keeps only allowlisted primitive keys", () => {
    const out = redactMeta({
      amount: "100",
      currency: "USDC",
      status: "submitted",
      providerRef: "mempay_abc",
      reason: "ok",
    });
    expect(out).toEqual({
      amount: "100",
      currency: "USDC",
      status: "submitted",
      providerRef: "mempay_abc",
      reason: "ok",
    });
  });

  it("drops destination, secrets, raw payloads and nested objects", () => {
    const out = redactMeta({
      amount: "100",
      destination: "0xACCOUNT-NUMBER",
      apiKey: "sk-secret",
      raw: { foo: "bar" },
      nested: { amount: "evil" },
    } as Record<string, unknown>);
    expect(out).toEqual({ amount: "100" });
    expect(Object.keys(out)).not.toContain("destination");
    expect(Object.keys(out)).not.toContain("apiKey");
    expect(Object.keys(out)).not.toContain("raw");
  });

  it("exposes a fixed allowlist with no account/secret fields", () => {
    expect(AUDIT_META_ALLOWLIST).not.toContain("destination");
  });
});

describe("append-only audit (FR-5)", () => {
  it("assigns monotonically increasing seq and never mutates history", async () => {
    const audit = new InMemoryAudit();
    const r1 = await audit.append({
      intentId: "i1",
      idempotencyKey: "k1",
      transition: "proposed",
      actor: "agent",
      meta: { amount: "100", currency: "USDC", destination: "leak-me" },
    });
    const r2 = await audit.append({
      intentId: "i1",
      idempotencyKey: "k1",
      transition: "approved",
      actor: "operator",
    });
    expect(r2.seq).toBe(r1.seq + 1);

    // destination must never reach the audit
    expect("destination" in r1.meta).toBe(false);

    // mutating a returned row must not rewrite stored history
    (r1.meta as Record<string, unknown>).amount = "999";
    const rows = await audit.list("i1");
    expect(rows[0]?.meta.amount).toBe("100");
    expect(rows).toHaveLength(2);
  });

  it("filters by intent id", async () => {
    const audit = new InMemoryAudit();
    await audit.append({ intentId: "a", idempotencyKey: "ka", transition: "proposed", actor: "agent" });
    await audit.append({ intentId: "b", idempotencyKey: "kb", transition: "proposed", actor: "agent" });
    expect(await audit.list("a")).toHaveLength(1);
    expect(await audit.list()).toHaveLength(2);
  });
});
