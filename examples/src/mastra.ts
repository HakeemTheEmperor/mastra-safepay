import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core";
import { LibSQLStore } from "@mastra/libsql";
import {
  createPaymentTools,
  createPayoutWorkflow,
  createWebhookReceiver,
  createWorkflowResumer,
  InMemoryAudit,
  InMemoryIntentStore,
  InMemoryWebhookSeen,
  MemoryProvider,
  PaymentService,
  type WebhookReceiver,
} from "../../src/index.js";

/**
 * Reference wiring for the zero-setup demo (FR-9).
 *
 * The payment provider is the in-memory `MemoryProvider`, and the Mastra storage
 * is a FILE-BACKED LibSQL db so workflow snapshots survive a restart (per the
 * PRD A5 caveat — pure in-memory storage would not). Intent/audit/dedupe use the
 * in-memory stores; for the durable Postgres variant, swap them for
 * `PostgresLedger` (see README) with no change to the tools or workflow.
 *
 * The `model` is only exercised through the agent in Mastra Studio and needs an
 * ANTHROPIC_API_KEY; the deterministic demo (demo.ts) drives the workflow
 * directly and needs no key and no payment account.
 */

export interface SafepayApp {
  mastra: Mastra;
  workflow: ReturnType<Mastra["getWorkflow"]>;
  provider: MemoryProvider;
  store: InMemoryIntentStore;
  audit: InMemoryAudit;
  seen: InMemoryWebhookSeen;
  service: PaymentService;
  receiver: WebhookReceiver;
  agent: Agent;
}

export interface BuildOptions {
  /** LibSQL url for Mastra snapshots. Defaults to a file-backed demo db. */
  url?: string;
}

export function buildSafepay(opts: BuildOptions = {}): SafepayApp {
  const provider = new MemoryProvider();
  const store = new InMemoryIntentStore();
  const audit = new InMemoryAudit();
  const seen = new InMemoryWebhookSeen();
  const service = new PaymentService({ provider, store, audit });

  const payoutWorkflow = createPayoutWorkflow({ service });
  const { initiatePayout, getPaymentStatus, listPayments } = createPaymentTools({
    provider,
    store,
    audit,
    service,
  });

  const treasuryAgent = new Agent({
    id: "treasury-agent",
    name: "treasury-agent",
    instructions:
      "You help an operator move money safely. Propose payouts with initiatePayout; a human must approve before anything is sent. Use getPaymentStatus and listPayments to report on payouts. Never claim a payout settled until its status says so.",
    model: process.env.SAFEPAY_MODEL ?? "anthropic/claude-sonnet-4-5",
    tools: { initiatePayout, getPaymentStatus, listPayments },
  });

  const mastra = new Mastra({
    storage: new LibSQLStore({
      id: "safepay",
      url: opts.url ?? "file:./safepay-demo.db",
    }),
    workflows: { payoutWorkflow },
    agents: { treasuryAgent },
  });

  const workflow = mastra.getWorkflow("payoutWorkflow");
  const receiver = createWebhookReceiver({
    provider,
    intents: store,
    seen,
    resumer: createWorkflowResumer(workflow),
  });

  return { mastra, workflow, provider, store, audit, seen, service, receiver, agent: treasuryAgent };
}

/** Default instance for `npx mastra dev` (Mastra Studio). */
export const mastra = buildSafepay().mastra;
