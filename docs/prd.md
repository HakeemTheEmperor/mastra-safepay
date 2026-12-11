# PRD — `mastra-safepay` (safe money-movement tool pack for Mastra)

**Version:** v1 draft, 2026-12-11.
**Author:** Toluwalase Akinyemi.
**Status:** pre-build. Mastra framework primitives verified against the live docs
on 2026-12-11 (Appendix A). Companion to `yellowcard-webhook-kit`; the two share a
provider seam.

Scope source: `pitch/mastra-payments-kit-v1-scope.md`. Pitch target: Mastra
**Product Engineer (Remote)** role (Ashby `3b06208b`), live as of the 10 Dec 2026
refresh.

## 1. Summary

A provider-agnostic Mastra package plus a runnable reference template that lets an
agent move money **safely by default**: every money-moving tool requires explicit
human approval, carries an idempotency key, and runs inside a workflow that
suspends while the payment settles and resumes on the provider's webhook, writing
an append-only audit trail of every state change. It ships with an in-memory
provider so the whole thing is provable with no payment account, and a Yellow Card
adapter as the first real provider — the literal bridge to the companion kit.

## 2. Problem & context

Mastra's site advertises a "Financial Services" solution, but its docs index
(`llms.txt`, ~800 lines) contains no payments, ledger, or money-movement material.
Meanwhile an LLM agent wired directly to a payment API is unsafe in three
predictable ways: it can pay without a human in the loop; it can double-spend when
an agent loop or tool retry re-submits; and it mishandles asynchronous settlement
(returning "done" on submit, or blocking a run by polling). Mastra's own
human-in-the-loop docs name "processing payments" as the canonical case for
approval gating, yet there is no reference pattern for doing it end to end.

## 3. Goals / non-goals

### Goals

- A safe, _native-feeling_ way for a Mastra agent to initiate payments, built on
  the framework's own tool-approval, workflow suspend/resume, and storage
  primitives.
- Correctness guarantees — no unapproved payout, no double-spend, no lost
  settlement — demonstrable **offline, with no payment account**.
- A clean provider seam so the Yellow Card kit plugs in as one adapter.
- A sub-10-minute path from clone to a working approval-gated payout in Mastra
  Studio.

### Non-goals

- Not a payment provider, a ledger of record, or a compliance product.
- Not KYC / travel-rule origination (that is the Yellow Card kit's job).
- Not FX, refunds, partial captures, holds, or multi-provider routing in v1.
- Not an official Mastra integration — ships as an unofficial community package.

## 4. Users & use cases

- **A Mastra developer building a financial-services agent** who needs their agent
  to initiate payouts without handing it unsupervised spend authority.
- **An operator** who must approve or decline each payout and later answer "what
  did the agent do with money?" from a durable record.
- **The Yellow Card integrator** who wants the companion kit's reliability wired
  into an agent workflow rather than a bare HTTP handler.

Primary flow: agent proposes a payout → human approves → payout submits → run
suspends until the settlement webhook → run finalizes and the audit trail records
each step.

## 5. Functional requirements

### FR-1 — Approval-gated money tools

Every money-moving tool is built with `requireApproval: true`. A proposed payout
surfaces as a `tool-call-approval` chunk and does not reach a provider until a
human calls `approveToolCall`. Read-only tools (`getPaymentStatus`,
`listPayments`) carry no gate.
**AC:** a payout tool invoked by an agent never calls the provider until approval;
a declined approval yields no provider call and a recorded `declined` state; there
is no config flag that auto-approves.

### FR-2 — Idempotency on every money tool

Each payout carries an idempotency key (caller-supplied, else derived
deterministically from intent fields). A repeat with the same key returns the
original intent.
**AC:** two tool calls with the same key create exactly one payment intent and one
provider submission.

### FR-3 — Payout workflow with suspend/resume settlement

A `createWorkflow` pipeline: create intent (idempotent) → suspend for approval
(`resumeSchema: { approved }`) → submit → **suspend for settlement** → finalize.
The run resumes from the provider's webhook; it never polls, and survives a
process restart via storage-backed snapshots. Restart durability requires a
**persistent** store (file-backed LibSQL or Postgres), not the default in-memory
store, which drops snapshots on process exit (Appendix A5).
**AC:** a run suspended for settlement resumes to `complete`/`failed` only on the
matching webhook; after a simulated restart — backed by a persistent store — the
suspended run still resumes correctly.

### FR-4 — Webhook intake, dedupe & run resumption

A thin receiver verifies the provider webhook, maps it to the waiting run, and
resumes it. Settlement events dedupe on the provider event id; status is monotonic
(a late non-terminal event never overwrites a terminal one).
**AC:** a redelivered/replayed webhook resumes a run at most once; a `processing`
event arriving after `complete` is ignored.

### FR-5 — Append-only audit trail

Every transition (`proposed → approved|declined → submitted → settled|failed`) is
written to a durable append-only log keyed by intent id + idempotency key, with
timestamp and actor. No row is updated or deleted.
**AC:** the full lifecycle of any payout is reconstructable from the log alone;
no transition overwrites a prior row.

### FR-6 — Reconciliation

A workflow step and a standalone function list provider payments in a window and
resume any intent whose settlement webhook never arrived.
**AC:** a deliberately dropped webhook leaves a run suspended; the reconcile pass
detects it and drives the run to its terminal state exactly once.

### FR-7 — Provider seam

A `PaymentProvider` interface (`createPayment`, `getPayment`, `verifyWebhook`,
`parseEvent`) with two implementations: `MemoryProvider` (deterministic; can
settle, fail, duplicate, delay, or drop a webhook on command) and
`YellowCardProvider` (wraps the Yellow Card kit; experimental, pending sandbox).
**AC:** the entire test/demo suite runs on `MemoryProvider` with no account;
swapping in `YellowCardProvider` requires no change to the tools or workflow.

### FR-8 — Observability & redaction

Logs and audit rows carry ids, amounts, currency, status, and idempotency key
only — never full account numbers, secrets, or raw provider payloads. Tracing uses
Mastra's own spans.
**AC:** no secret or account identifier appears in logs/audit by default; the
redaction default cannot be disabled by accident.

### FR-9 — Reference template & example agent

A runnable template: an example agent with the payout tools, the payout workflow,
a Postgres store, and an Express webhook endpoint (reusing the Yellow Card kit's
example server), plus a **file-backed LibSQL** variant for zero-setup demos —
durable across restarts with no external account (not the default in-memory store,
which would fail the restart-recovery demo; Appendix A5).
**AC:** `npx mastra dev` + the README gets a developer to an approved, settled
demo payout in under 10 minutes with no external account.

## 6. Technical requirements & constraints

- **Language/runtime:** TypeScript; Node per Mastra's supported baseline; ESM.
- **Framework:** built on `@mastra/core` (`/tools`, `/workflows`, `/agent`);
  schemas via Zod (Standard Schema compatible).
- **Storage:** Mastra's Postgres storage provider for snapshots and the audit
  trail; **file-backed LibSQL** for zero-setup demos and any test that asserts
  restart durability; the default in-memory store only for unit tests that never
  cross a process restart (Appendix A5).
- **Dependencies:** no payment SDK in core; providers are adapters. Core depends
  only on `@mastra/core` and a schema lib.
- **No account to build:** every correctness guarantee provable via `MemoryProvider`.

## 7. Architecture

```text
agent
  │  proposes payout (tool call; requireApproval)
  ▼
mastra-safepay tools ────────► PaymentProvider (Memory | YellowCard)
  │  approved by human                           ▲
  ▼                                              │ settlement webhook
payoutWorkflow (createWorkflow / createStep)     │
  create(idempotent)                             │
    → [suspend: approval]  (resumeSchema)        │
    → submit ──────────────────────────────────►│
    → [suspend: settlement] ◄── resume(event) ───┘
    → finalize (complete|failed)
  │
  ▼
audit log (append-only) + snapshots  →  storage (Postgres | LibSQL-file)
```

Tools and workflow are framework-level and storage-agnostic through Mastra's
storage provider. The reference template wires Postgres + an Express webhook
endpoint; the demo variant wires file-backed LibSQL + the same webhook endpoint,
with `MemoryProvider` as the payment provider in both.

## 8. Public API sketch (indicative)

```ts
import { createPaymentTools, payoutWorkflow } from "mastra-safepay";
import { MemoryProvider } from "mastra-safepay/providers/memory";
// import { YellowCardProvider } from 'mastra-safepay/providers/yellowcard'  // experimental

const provider = new MemoryProvider();
const payments = createPaymentTools({ provider, audit, store });
// payments.initiatePayout  -> createTool({ requireApproval: true, ... })
// payments.getPaymentStatus -> createTool({ ... })  // read-only, no gate

const agent = new Agent({
  id: "treasury-agent",
  instructions: "...propose payouts; a human approves before anything is sent.",
  model: "anthropic/...",
  tools: { ...payments },
});

// Approval (native HITL)
const stream = await agent.stream("Pay vendor X 100 USDC");
for await (const c of stream.fullStream) {
  if (c.type === "tool-call-approval")
    await agent.approveToolCall({ runId: stream.runId });
}

// Settlement resumption: provider webhook -> resume the suspended run
await paymentWebhook.handle(rawBody, headers); // verify -> parse -> resume(runId, event)
```

Exact exported symbols are finalized at M1 against the current `@mastra/core` API.

## 9. Data model (Postgres reference store)

- `mp_payment_intent(id PK, idempotency_key UNIQUE, amount, currency, destination, status, provider, provider_ref NULL, run_id, created_at, updated_at)`.
- `mp_audit(seq PK, intent_id FK, idempotency_key, transition, actor, at, meta JSONB)` — append-only; no updates/deletes.
- `mp_webhook_seen(provider, event_id, PRIMARY KEY(provider,event_id), seen_at)` — settlement-event dedupe.
- Workflow snapshots live in Mastra's own storage tables (not hand-rolled).
- The audit write and the intent transition share a DB transaction where the same
  Postgres store backs both.

## 10. Security requirements

- No payout reaches a provider without an explicit human approval (FR-1); no
  auto-approve path exists.
- Verify every provider webhook before trusting, parsing, or logging it; dedupe on
  event id (FR-4).
- Constant-time signature checks delegated to the provider adapter (the Yellow
  Card adapter reuses that kit's verified path).
- Redaction on by default: no account numbers, secrets, or raw payloads in
  logs/audit (FR-8).
- Secrets from env/secret-manager, never hardcoded (README guidance).

## 11. Testing & acceptance

- **Unit (no account):** idempotency-key dedupe; approval-declined blocks the
  payout; monotonic status; audit append-only invariant; redaction.
- **Workflow/contract (MemoryProvider):**
  1. Propose → approve → submit → settlement webhook → `complete`; audit shows the
     full chain.
  2. Approve → decline path → no provider call.
  3. Duplicate settlement webhook → run resumes once.
  4. Dropped settlement webhook → reconcile pass recovers the run.
  5. Simulated restart mid-suspension → run still resumes from snapshot.
- **Yellow Card adapter:** exercised against the companion kit's simulator, not a
  live account.
- **CI:** Vitest + lint + typecheck green on GitHub Actions.

## 12. Milestones

- **M1 — Tools + provider seam:** `PaymentProvider`, `MemoryProvider`, the payout
  and read-only tools with `requireApproval`; unit-testable, no account.
- **M2 — Workflow:** payout `createWorkflow` with approval + settlement suspend/
  resume; snapshot persistence.
- **M3 — Webhook intake + dedupe + reconcile.**
- **M4 — Audit trail + Postgres store.**
- **M5 — Yellow Card adapter** (experimental) against the companion simulator.
- **M6 — Reference template + example agent/server + README (<10-min) + CI.**

## 13. Success metrics / definition of done

- All FR acceptance criteria pass.
- No unapproved payout, no double-spend, no lost settlement — all demonstrated on
  `MemoryProvider`, including dropped-webhook recovery and restart-mid-suspension.
- A developer reaches an approved, settled demo payout from the README in under 10
  minutes with no external account.
- No secret/account identifier in logs or audit by default; CI green.

## 14. Risks & open questions

- R1. **Mastra API currency** — `requireApproval` / `tool-call-approval` /
  `approveToolCall` and `suspend`/`resume` + `resumeSchema` verified 2026-12-11
  (Appendix A). Mastra iterates quickly; re-verify these pages at M1 and pin the
  versions. (Medium confidence; fast-moving surface.)
- R2. **Exact storage import/symbols** — resolved: `PostgresStore` from `@mastra/pg`
  and `LibSQLStore` from `@mastra/libsql`, confirmed against live docs 2026-12-11
  (Appendix A5). Re-pin versions at M4.
- R3. **Overlap with Mastra's roadmap** — they may add a payments primitive;
  position as a reference pattern + community package, not an official integration.
- R4. **Yellow Card adapter depends on that kit's open item** — ships experimental
  until Yellow Card sandbox confirms the inbound-HMAC byte-check.
- R5. **Stream-shape assumptions** — the approval flow reads the `tool-call-approval`
  chunk (payload `toolCallId`/`toolName`/`args`), confirmed against live docs
  2026-12-11. Still isolate it behind the tool factory so a future change is
  localized.

## 15. Out of scope / future

- KYC / travel-rule origination — defer to the Yellow Card kit.
- FX, refunds, partial captures, holds, multi-provider routing — natural v2.
- Non-Postgres stores (Redis, Dynamo) — the storage seam allows them later.
- Additional provider adapters (Stripe, etc.) beyond Memory + Yellow Card.
- A standalone approval UI — v1 relies on Mastra Studio and the example.

---

## 16. Build decisions (locked 2026-12-11)

- **D1 — Approval mechanism.** Money tools use **pre-execution approval**
  (`requireApproval: true` → `tool-call-approval` → `approveToolCall`), not runtime
  self-suspension, so the gate is unconditional and cannot be reasoned around by
  the model. (FR-1)
- **D2 — Exactly-once contract.** Default **at-least-once** tool execution +
  **idempotency-key dedupe**; the audit transition and intent update commit in one
  Postgres transaction where the same store backs both. The handler/provider
  submission must be idempotent on the key. (FR-2, FR-5)
- **D3 — Settlement resumption key.** Runs resume on the **provider event id**,
  deduped via `mp_webhook_seen`; status treated as monotonic. (FR-4)
- **D4 — Provider seam default.** `MemoryProvider` is the default and powers all
  demos/tests; `YellowCardProvider` ships **experimental**. No provider SDK in
  core. (FR-7)
- **D5 — Package layout.** A **single npm package** with subpath entry points
  (`/providers/memory`, `/providers/yellowcard`, the Express webhook helper). Not a
  monorepo in v1.
- **Trivial defaults:** package name `mastra-safepay` (a scoped `@owner/...` name
  is an acceptable substitute; **not** under `@mastra/*`); MIT; README carries the
  unofficial disclaimer.

### Owner-confirmed prerequisite (not a design decision)

- **Mastra remote eligibility.** The role is "Remote, AMER or EMEA time zones" with
  no country list; WAT fits EMEA, Nigeria is not named. Confirming contractor terms
  for Nigeria is the builder's to do. It gates the **application**, not the build —
  the pack is fully buildable and provable regardless.

## Appendix A — Verified Mastra facts (source of truth)

Sources, read live 2026-12-11 (append `.md` to any page for markdown; index at
`https://mastra.ai/llms.txt`): `/docs/agents/tools`,
`/docs/agents/human-in-the-loop`, `/docs/workflows/overview`,
`/docs/workflows/suspend-and-resume`, `/docs/storage`,
`/integrations/databases/postgresql`.

**A1. Tools.** `createTool({ id, description, inputSchema, outputSchema, execute })`
from `@mastra/core/tools`. `execute(inputData, context)` — exactly one signature;
`inputData` is validated against `inputSchema`; `context` carries `requestContext`,
`tracingContext`, `abortSignal`. Schemas are Zod / Standard Schema. Tools attach to
an `Agent` via its `tools` property.

**A2. Human-in-the-loop (tool approval).** Mark a tool `requireApproval: true`
(an agent-level `requireToolApproval: true` passed to `stream()`/`generate()` also
exists; the two combine with OR). The agent stream emits a `tool-call-approval`
chunk whose payload carries `toolCallId`, `toolName`, and `args`; the call is held
until `agent.approveToolCall({ runId, toolCallId? })` or
`agent.declineToolCall({ runId, toolCallId?, reason? })` — the `reason` on a
decline is returned to the model. (`generate()` variants:
`approveToolCallGenerate` / `declineToolCallGenerate`.) HITL **requires a
configured storage provider** (snapshots) or it errors "snapshot not found". Two
mechanisms exist: pre-execution approval and runtime suspension — this pack uses
pre-execution approval for money tools. Re-verified against live docs 2026-12-11.

**A3. Workflows.** `createStep({ id, inputSchema, outputSchema, execute })` and
`createWorkflow({ id, inputSchema, outputSchema })` from `@mastra/core/workflows`,
composed with `.then(step).commit()`. Built-in engine by default; managed runners
(e.g. Inngest) optional.

**A4. Suspend & resume.** Inside a step's `execute`, `suspend` is destructured from
the single argument (`execute: async ({ inputData, resumeData, suspend }) => …`)
and `await suspend({})` snapshots execution state. **Resume takes an options object
on a run object, not a positional `resume(resumeData)`:** reattach to a suspended
run by its known id with `const run = await workflow.createRun({ runId })`, then
`await run.resume({ step?, resumeData })` (`step` omittable when only one step is
suspended; `run.resumeStream(...)` is the streaming variant). `resumeData` is
validated against the step's `resumeSchema`. Resume may be called "from anywhere …
such as an HTTP endpoint or event handler" — the basis for webhook-driven
settlement resumption. A suspended run can be recovered from storage with
`workflow.getWorkflowRunById(runId)` (the reconcile path, FR-6). Run statuses:
`success | failed | suspended | tripwire | paused`. Snapshots persist to the
configured storage provider and **survive restarts and redeployments**.
Re-verified against live docs 2026-12-11.

**A5. Storage.** A persistent storage adapter is needed when state must survive
restarts or be shared across processes; snapshots/HITL depend on it. Postgres is
confirmed: `import { PostgresStore } from '@mastra/pg'`, wired as
`new Mastra({ storage: new PostgresStore({ id, connectionString, pipeline: true }) })`
(Neon and ClickHouse-managed Postgres are listed too). **Caveat on "in-memory for
tests":** a default in-memory store exists but the docs give it no import/package
name and it **loses snapshots when the process exits** — so it cannot back the
restart-mid-suspension test (FR-3 AC). For zero-setup-but-durable dev the docs
recommend **file-backed LibSQL** (`import { LibSQLStore } from '@mastra/libsql'`,
`url: 'file:./mastra.db'`). This is the Mastra _storage_ layer, orthogonal to the
payment `MemoryProvider` (FR-7), which stays a pure in-memory fake payment API.
Re-verified against live docs 2026-12-11.

**A6. Execution context & budgets.** `execute` receives `abortSignal` for
cancellation/timeout budgets, `tracingContext` for spans, `requestContext` for
per-request data — used for the settlement time budget and observability.

**A7. Tooling.** Local dev server via `npx mastra dev`; tools and workflows can be
invoked directly with `npx mastra api tool execute ...` / `npx mastra api workflow
run start ...` (requires a running server) — the basis for the README quickstart
and CI smoke checks.
