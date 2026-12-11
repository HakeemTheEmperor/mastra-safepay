import { describe, expect, it } from "vitest";
import { runDemo } from "../examples/src/demo.js";

describe("reference demo (FR-9)", () => {
  it("reaches an approved, settled payout with no account", async () => {
    const { status, trail, outcome } = await runDemo();
    expect(outcome).toBe("resumed");
    expect(status).toBe("settled");
    expect(trail.map((r) => r.transition)).toEqual([
      "proposed",
      "approved",
      "submitted",
      "settled",
    ]);
    // the audit trail alone reconstructs the lifecycle, with no leaked destination
    for (const row of trail) expect("destination" in row.meta).toBe(false);
  });

  it("builds the Mastra app (agent + workflow) without an LLM key", async () => {
    const { buildSafepay } = await import("../examples/src/mastra.js");
    const app = buildSafepay({ url: ":memory:" });
    expect(app.agent.name).toBe("treasury-agent");
    expect(app.workflow).toBeDefined();
  });
});
