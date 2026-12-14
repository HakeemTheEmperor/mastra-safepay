# mastra-safepay

Safe-by-default money-movement tool pack for [Mastra](https://mastra.ai). An agent
can propose payouts, but **no money moves without explicit human approval**,
nothing **double-spends**, and no **settlement is lost** — all provable offline
with no payment account.

> Unofficial community package. Not affiliated with or endorsed by Mastra. MIT.

## Why this exists

Mastra advertises a "Financial Services" solution, yet its docs carry no payments,
ledger, or money-movement material — and an agent that can spend money is exactly
the "destructive action" Mastra's own human-in-the-loop docs name as the case for
approval gating. This pack is the missing safe-by-default pattern: nothing moves
without explicit human approval, retries never double-spend, and asynchronous
settlement is handled with workflow suspend/resume rather than blocking a run or
returning "done" on submit. It's an unofficial community project built on Mastra's
real primitives — `createTool`'s `requireApproval` and `createWorkflow`'s
suspend/resume — not a fork or a reimplementation.

## Status

Feature-complete through **M1–M6**: tools + provider seam, the payout workflow
with approval + settlement suspend/resume, webhook intake + dedupe +
reconciliation, the append-only audit trail + Postgres reference store, the
experimental Yellow Card adapter, and the runnable reference template with CI.
See [`docs/prd.md`](docs/prd.md).

## Verification status

A clear line between what the test suite proves offline and what is still assumed
from the Yellow Card and Mastra docs.

### Proven offline (no account, enforced by the test suite)

These hold on the in-memory provider, independent of any provider account:

- **The approval gate is unconditional** — the money-moving tool is built with
  `requireApproval: true` and there is no auto-approve path; a declined payout
  makes no provider call ([`src/tools.ts`](src/tools.ts),
  [`src/workflow.ts`](src/workflow.ts)).
- **Idempotency prevents double-spend** — a repeated payout with the same key
  yields exactly one intent and one provider submission ([`src/service.ts`](src/service.ts),
  [`src/idempotency.ts`](src/idempotency.ts)).
- **Settlement is suspend/resume, not polling** — the run suspends for settlement
  and resumes on the webhook, and the snapshot survives a process restart
  ([`src/workflow.ts`](src/workflow.ts)).
- **Webhook dedupe + monotonic status** — a redelivered webhook resumes a run at
  most once, and a terminal status is never overwritten
  ([`src/webhook.ts`](src/webhook.ts)).
- **Append-only audit** — every transition is written once; the full lifecycle is
  reconstructable from the log alone, with no account number ever logged
  ([`src/audit.ts`](src/audit.ts), [`src/redact.ts`](src/redact.ts)).
- **Reconciliation recovers a dropped webhook** — a settlement whose webhook never
  arrived is driven to its terminal state exactly once
  ([`src/reconcile.ts`](src/reconcile.ts)).

The end-to-end offline demo is proven by
[`test/demo.test.ts`](test/demo.test.ts); each guarantee above has its own test
alongside it.

### Assumed from the docs, pending confirmation

- **Yellow Card inbound signature.** `X-YC-Signature` is treated as
  base64 HMAC-SHA256 over the raw request body (now pinned and tested). The rest of
  the preimage — e.g. whether a timestamp is prepended — is **provisional pending a
  sandbox run**, and is isolated to a single `computeSignature` method so a
  correction stays local ([`src/providers/yellowcard.ts`](src/providers/yellowcard.ts)).
  The adapter ships experimental for this reason.
- **Mastra surface.** The tool-approval stream-chunk contract
  (`tool-call-approval` / `approveToolCall`) and the Postgres storage export should
  be re-verified against the exact installed `@mastra/core` version; Mastra iterates
  quickly. The framework touchpoints are isolated behind the tool, workflow and
  resumer factories so a change is localized.

## Quickstart (under 10 minutes, no account)

```bash
npm install
npm run demo
```

`npm run demo` drives the payout workflow end-to-end on the in-memory provider —
propose → human approval → submit → settlement webhook → finalize — and prints the
append-only audit trail:

```text
   1  proposed   by agent
   2  approved   by ada
   3  submitted  by ada
   4  settled    by provider

  webhook outcome: resumed
  final status:    settled
```

No payment account and no LLM key required. To explore the example agent in Mastra
Studio, set `ANTHROPIC_API_KEY` and run `npm run dev` (Studio); start the webhook
server with `npm run server`.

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

## Reference template

The runnable example lives in [`examples/src`](examples/src):

- `mastra.ts` — `buildSafepay()` wires the provider, stores, payout workflow and an
  example `treasury-agent`, and exports a `mastra` instance for `npx mastra dev`.
- `demo.ts` — the deterministic, no-account lifecycle `npm run demo` runs.
- `server.ts` — an Express endpoint (`POST /webhooks/payments`) that hands the raw
  body to the webhook receiver to verify, dedupe and resume the waiting run.

### Durable Postgres variant

The demo uses the in-memory stores. For durability, swap them for the Postgres
reference store — **no change to the tools or workflow**:

```ts
import { Pool } from "pg";
import { PaymentService } from "mastra-safepay";
import { PostgresLedger } from "mastra-safepay/store/postgres";

const ledger = new PostgresLedger(new Pool({ connectionString: process.env.DATABASE_URL }));
await ledger.migrate();
const service = new PaymentService({
  provider,
  store: ledger.intents,
  audit: ledger.audit,
  transact: ledger.transact, // intent transition + audit row commit in one tx
});
```

## Develop

```bash
npm install
npm run lint        # Biome
npm run typecheck   # tsc --noEmit
npm test            # Vitest (CI also runs the Postgres suite via DATABASE_URL)
npm run build
```

Every correctness guarantee is proven on `MemoryProvider` with no account. CI
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint + typecheck +
build + tests on each push, with a Postgres service that enables the gated
atomic-rollback tests.
