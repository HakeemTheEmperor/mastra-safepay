# mastra-safepay

Safe-by-default money-movement tool pack for [Mastra](https://mastra.ai). An agent
can propose payouts, but **no money moves without explicit human approval**,
nothing **double-spends**, and no **settlement is lost** — all provable offline
with no payment account.

> Unofficial community package. Not affiliated with or endorsed by Mastra. MIT.

## Status

Milestone **M1** — tools + provider seam. Later milestones (payout workflow,
webhook intake, audit/Postgres store, Yellow Card adapter, reference template)
build on these. See [`docs/prd.md`](docs/prd.md).

## What's in M1

- `PaymentProvider` seam and the deterministic `MemoryProvider` (settle / fail /
  duplicate / delay / drop a webhook on command — no account needed).
- `PaymentService`: idempotent intent creation, approval-gated submission, decline
  path, append-only audit, redaction on by default.
- `createPaymentTools({ provider, store, audit })` → an approval-gated
  `initiatePayout` (`requireApproval: true`) plus read-only `getPaymentStatus` and
  `listPayments`.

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
