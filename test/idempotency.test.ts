import { describe, expect, it } from "vitest";
import {
  DERIVED_KEY_PREFIX,
  deriveIdempotencyKey,
  resolveIdempotencyKey,
} from "../src/idempotency.js";

describe("idempotency keys (FR-2)", () => {
  const base = { amount: "100", currency: "USDC", destination: "vendor-x" };

  it("derives a stable, prefixed key from the intent fields", () => {
    const a = deriveIdempotencyKey(base);
    const b = deriveIdempotencyKey({ ...base });
    expect(a).toBe(b);
    expect(a.startsWith(DERIVED_KEY_PREFIX)).toBe(true);
  });

  it("normalizes amount so 100 and 100.00 collapse", () => {
    expect(deriveIdempotencyKey({ ...base, amount: "100" })).toBe(
      deriveIdempotencyKey({ ...base, amount: "100.00" }),
    );
  });

  it("treats currency case-insensitively and trims destination", () => {
    expect(deriveIdempotencyKey({ ...base, currency: "usdc" })).toBe(
      deriveIdempotencyKey({ ...base, currency: "USDC" }),
    );
    expect(deriveIdempotencyKey({ ...base, destination: "  vendor-x  " })).toBe(
      deriveIdempotencyKey(base),
    );
  });

  it("distinguishes different destinations", () => {
    expect(deriveIdempotencyKey(base)).not.toBe(
      deriveIdempotencyKey({ ...base, destination: "vendor-y" }),
    );
  });

  it("prefers a caller-supplied key over the derived one", () => {
    expect(resolveIdempotencyKey({ ...base, idempotencyKey: "caller-key" })).toBe(
      "caller-key",
    );
    expect(resolveIdempotencyKey({ ...base, idempotencyKey: "  " })).toBe(
      deriveIdempotencyKey(base),
    );
  });
});
