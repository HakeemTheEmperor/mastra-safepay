# mastra-safepay

Safe-by-default money-movement tool pack for [Mastra](https://mastra.ai). An agent
can propose payouts, but **no money moves without explicit human approval**,
nothing **double-spends**, and no **settlement is lost** — all provable offline
with no payment account.

> Unofficial community package. Not affiliated with or endorsed by Mastra. MIT.

## Status

Milestones **M1–M5** — tools + provider seam, the payout workflow with approval +
settlement suspend/resume, webhook intake + dedupe + reconciliation, the
append-only audit trail + Postgres reference store, and the experimental Yellow
Card adapter. The remaining milestone (M6) is the reference template + example
agent/server + README quickstart + CI. See [`docs/prd.md`](docs/prd.md).

## What's in M1

- `PaymentProvider` seam and the deterministic `MemoryProvider` (settle / fail /
  duplicate / delay / drop a webhook on command — no account needed).
- `PaymentService`: idempotent intent creation, approval-gated submission, decline
  path, settlement finalize, append-only audit, redaction on by default.
- `createPaymentTools({ provider, store, audit })` → an approval-gated
  `initiatePayout` (`requireApproval: true`) plus read-only `getPaymentStatus` and
  `listPayments`.

## What's in M2

- `createPayoutWorkflow({ service })` → a committed Mastra workflow:
  create intent (idempotent) → **suspend for approval** → submit → **suspend for
  settlement** → finalize. The run resumes from the settlement event and never
  polls.
- Snapshots persist to the configured storage provider (file-backed LibSQL in the
  tests), so a run **survives a process restart** and resumes correctly — proven
  end-to-end against the real Mastra engine.

## What's in M3

- `createWebhookReceiver({ provider, intents, seen, resumer })` → `handle(rawBody,
  headers)`: verifies the webhook **before** parsing, dedupes on the provider event
  id, maps it to the waiting run and resumes it **at most once**. Non-terminal
  events never drive settlement; status is monotonic. Framework-free (takes a
  `resumer` callback).
- `createWorkflowResumer(workflow)` — the Mastra-backed resumer; treats an
  already-resolved/claimed run as a no-op.
- `reconcilePayments(...)` (and `createReconcileStep`) — finds payouts whose
  settlement webhook never arrived and drives them to terminal **exactly once**; a
  late real webhook afterwards changes nothing.

## What's in M4

- `PostgresLedger` (at `mastra-safepay/store/postgres`) — the reference tables
  `mp_payment_intent`, `mp_audit` (append-only), `mp_webhook_seen`, over an
  injected `pg.Pool` (the module imports only pg's types; `pg` is an optional
  peer).
- A `Transactor` seam on `PaymentService`: the intent transition and its audit row
  commit in **one transaction** (D2). The in-memory default runs inline; the
  Postgres ledger wraps them in `BEGIN/COMMIT`, rolling both back on failure.
- Proven with `pg-mem` (schema, unique-key idempotency, append-only chain, dedupe,
  redaction) plus a real-Postgres suite gated on `DATABASE_URL` for true atomic
  rollback.

## What's in M5 (experimental)

- `YellowCardProvider` (at `mastra-safepay/providers/yellowcard`) — the first real
  provider adapter, behind the same seam as `MemoryProvider`. It talks through an
  injectable HTTP transport (default: global `fetch`), sends an `Idempotency-Key`,
  and verifies inbound webhooks with a constant-time HMAC check.
- **Experimental**: the exact Yellow Card payload fields and HMAC byte ordering are
  provisional, pending sandbox confirmation (PRD R4); both are isolated so a
  correction stays local.
- Exercised offline against a local simulator standing in for the companion kit's
  sandbox — including a full approved → settled lifecycle driven through the
  **unchanged** workflow and webhook receiver, proving the seam swap (FR-7 AC).

```ts
import {
  createPaymentTools,
  MemoryProvider,
  InMemoryIntentStore,
  InMemoryAudit,
} from "mastra-safepay";

const tools = createPaymentTools({
  provider: new MemoryProvider(),
  store: new InMemoryIntentStore(),
  audit: new InMemoryAudit(),
});
// attach to an Agent: tools: { ...tools }
```

## Develop

```bash
npm install
npm run typecheck
npm test
```

All M1 correctness guarantees are proven on `MemoryProvider` with no account.
