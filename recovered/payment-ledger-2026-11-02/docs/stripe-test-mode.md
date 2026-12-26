# Stripe Worker Integration: Gate 1 Only

Implemented offline; NOT connected, deployed, or approved for account access.
The accepted Node payment simulation remains separate and unchanged. No actual
purchase, business price, deposit policy, or contract term is established here.
The sole fixture is a synthetic USD 500.00 purchase, USD 100.00 deposit, then
USD 400.00 balance. Cards only; no other payment-method activation is included.

Affirm is excluded from the Taurus K9 payment integration.
Cash App Pay remains a future candidate only; Venmo/PayPal remain disabled and
outside Gate 2. The [Gate 2 operator runbook](stripe-gate2-runbook.md) contains
future operator instructions, not connection or initialization approval.

## Implemented Surfaces

| Surface | Behavior |
| --- | --- |
| `GET /api/payments` | List synthetic purchases owned by the current user and household membership |
| `GET /api/payments/:id` | Read owned status and receipt/refund/dispute links |
| `POST /api/payments/:id/checkout` | Body `{ "stage": "deposit" }` or `balance`; required `Idempotency-Key` header |
| `POST /api/stripe/webhook` | Raw-body Stripe signature authentication, not session or CSRF authentication |
| `POST /api/admin/payments/:id/reconcile` | Existing administrator role, valid session, exact Origin and CSRF; empty JSON body |
| `/portal/#/payments/:id` | Test-only status, hosted Checkout navigation, explicit status refresh |

The Worker retains its normal session, account activation, household ownership,
CSRF, rate-limit and origin checks. Administrators cannot use client Checkout on
another user's behalf. Reviewers cannot invoke reconciliation. Only the exact
webhook route bypasses session/CSRF; it instead requires a recent valid signature,
expected API version, test event, and verified configured Stripe account.

Official dependency: `stripe` 23.0.1, pinned API version
`2026-09-30.endive`. Fetch HTTP and Web Crypto signature verification are explicit;
Stripe exports a Worker implementation. This version uses
`allowed_payment_method_types: ['card']`. Adaptive pricing, promotions, and
automatic tax are disabled. Returned Session and PaymentIntent method, amount,
currency, mode, identifiers, and metadata are checked. No browser Stripe SDK or
publishable key is needed. Checkout URLs must have origin
`https://checkout.stripe.com`; return URLs derive from `APP_ORIGIN`.

## Default-Off Configuration

No Wrangler configuration, environment targets, bindings, origins, database IDs,
Auth0 values, DNS, or triggers were changed.

| Name | Requirement |
| --- | --- |
| `STRIPE_TEST_ENABLED` | Exactly `true` to allow integration processing; absent means disabled |
| `STRIPE_CHECKOUT_ENABLED` | Exactly `true` to create/resume Checkout; independent drain control |
| `STRIPE_ACCOUNT_ID` | Approved expected account identifier; not a secret; must match authenticated API account |
| `STRIPE_SECRET_KEY` | Server-side test API credential only; live-key configuration rejected |
| `STRIPE_WEBHOOK_SECRET` | Endpoint-specific signature secret, distinct from API credential |
| `APP_ENV` | Only existing `development` or `preview`; production always rejected |
| `APP_ORIGIN` | Existing exact validated origin, never browser input |

Existing `AUTH_CLIENT_SECRET` remains an authentication prerequisite, not a
payment credential. No secrets are currently provisioned. After separate approval,
an operator must enter secrets directly through approved secret-manager/terminal
prompts: ignored access-restricted local secret storage for local work, explicitly
approved environment-scoped Worker secret storage for hosting. Never put values
in chat, command arguments/history, source, logs, fixtures, screenshots, or Git.
CLI forwarding and registered hosted endpoints have different signing secrets.
Do not reuse either endpoint's secret for another endpoint/environment.

## Review-Only Schema and Isolation

`docs/proposals/stripe-test-payments.sql` has no migration number and is outside
`migrations/`. It is applied only to nonpersistent Miniflare D1 instances in tests.
It deliberately constrains records to synthetic test-mode USD 500/100 terms;
it is not a general production ledger. Never apply it to existing local preview
storage, a developer customer database, or hosted D1. Actual schema history,
numbering, production financial invariants, deployment, and migration application
remain separately blocked.

Tables use consistent `(processor, account_id, environment)` scoping for provider
Session, PaymentIntent, event, refund, and dispute identifiers. Foreign keys bind
attempts, receipts, refunds, and disputes to the same scoped purchase. Refunds
and disputes reference original receipt IDs. Application processing checks amounts,
currency, immutable links, and cumulative successful refunds. No refund execution,
manual balance correction, purchase-seeding API, notifications, CRM outbox,
Shopify mutation, or training/contract-status mutation exists.

## Exact Transaction and Recovery Boundaries

There is no transaction spanning Stripe HTTP and D1, and no `BEGIN` transaction
held across external requests. Each scoped obligation has a 120-second lease.
Lease acquisition is an atomic conditional update. Every financial mutation batch
starts by inserting a commit marker whose SQL trigger verifies current lease owner
and unexpired database time. A stale owner aborts the entire atomic `DB.batch`.
Release is conditional on the same owner; stale releases cannot clear a new lease.

Checkout uses these boundaries:

1. Under the lease, an atomic batch persists the immutable stage/amount,
   client request key, provider idempotency key, reservation, and actor audit.
   A partial unique index permits only one active checkout per obligation.
2. Stripe account verification and Session creation happen outside a DB transaction,
   with the persisted provider idempotency key and unchanged request parameters.
3. A second fenced batch records the validated Session ID. Lost responses leave
   `creating`, not an unlocked purchase. The same client key or admin recovery
   retries the same provider key. An uncertain reservation at least 23 hours old
   cannot be automatically recreated; it requires operator investigation. Recovery
   cannot create a missing Session when new Checkout is disabled.

Webhook uses these boundaries:

1. Verify raw bytes/signature within 300 seconds, reject live/wrong-account/version
   events, verify the API account, then insert a scoped event inbox row containing
   only IDs/type/hash/state. Raw customer-bearing payloads are not persisted.
2. Retrieve current Stripe objects rather than infer money from browser redirects
   or event ordering. Resolve the durable attempt/receipt and acquire its lease.
3. One fenced atomic batch inserts the receipt or linked exception, updates the
   attempt/review flag, and marks the event processed. PaymentIntent and attempt
   receipt uniqueness prevent duplicate financial effects across event types.
4. Only after commit is a success response sent. A crash after inbox insertion or
   failed ledger batch leaves `pending` and returns/fails with non-success. A crash
   after ledger commit but before acknowledgment is safe to redeliver. Processing
   a pending event never returns success merely because it was stored.

Unsupported events are durably marked ignored. Unmatched/conflicting evidence is
durably marked review without guessed receipts. An unlinked review blocks new
Checkout account-wide until investigation; a linked review blocks its purchase.
Review is not a retry queue, and no automatic clearing of contractual review is
implemented. Refunds/disputes suppress definitive remaining balance; lost disputes
never initiate collection. A verified late success is recorded, with collection
frozen for review if terminal/replaced/overpaying. A card decline does not itself
prove the hosted Session cannot later succeed, so it does not unlock replacement.

Recovery relies on provider redelivery or the tested administrator route. The
route rereads at most 10 attempts and 20 pending/review events per invocation;
it does not promise a complete backlog drain, pagination, or unattended recovery.
Leases expire after process interruption. No scheduler, queue, hosted consumer,
automatic pending-inbox scan, or operational alert delivery is implemented. Those
resources and a reliable backlog/alerting policy are prerequisites to any later
unattended deployment, not hidden assumptions. Operator investigation remains
necessary for old uncertain attempts, review states, and missing provider evidence.

## Offline Verification

```sh
npm run check
npm run test:payments
npx playwright test
```

Worker tests use real disposable D1, synthetic sessions, real signature verification,
and a strict mocked Stripe HTTP transport. Unknown transport calls fail tests;
there is no fallback to real fetch. Browser tests run a disposable loopback Worker
harness at port 4181, seed a synthetic session only in test storage, and fulfill
hosted Checkout locally. Unknown external browser traffic fails tests. Existing
mock tests continue using their independent preview at port 4179 during Playwright.
The fixture harness/control endpoints are not Worker routes or packaged assets.
Do not use them as authentication, provider evidence, or a deployable service.

Tests cover ownership/session/CSRF/admin isolation, default-off and test/live
separation, server prices, pending/failed cards, concurrency/idempotency, signatures,
duplicates/out-of-order events, atomic interruption/replay, lease recovery/stale
owners, late successes, exception linkage, disable/drain, and responsive/a11y UI.
They do not establish merchant eligibility, actual Checkout compatibility,
Auth0 account correctness, deployed database state, or provider retry operations.

## Disable and Rollback

After separate configuration approval, disable new Checkout first while keeping
test integration processing enabled to drain authenticated webhooks and allow
administrator reconciliation. The implementation does not expire provider Sessions
or execute refunds; eligible open Sessions require separately approved operator
action. Retain the ledger, inbox, scoped IDs and credentials while draining.
Full disable rejects all integration requests; emergency disable therefore requires
a documented later replay/reconciliation window. Remove endpoints/credentials only
after investigation and drain. Do not delete ledger rows or downgrade schema as
code rollback. Do not deploy an older build that cannot receive outstanding events
without a separately approved recovery plan.

## Gates Still Closed

- Gate 2: no Stripe credentials, CLI forwarding, Checkout Sessions, webhooks, Auth0
  connections, or other account/API access. Approve dedicated local persistence,
  synthetic identities, account eligibility, pinned API compatibility, and operator
  recovery procedure before any local test-mode connection.
- Hosted resources/schema: independently verify actual Worker/account names,
  repository-versus-deployment revision, exact origins/routes, D1 binding/UUID/name,
  migration history, data/backup ownership, Auth0 callbacks and secret scope. Current
  placeholders are not permission to replace values or reuse existing preview D1.
- Deployment: separate dedicated nonproduction resources, schema approval, migration
  approval, retry/monitoring design and deployment approval are still required.
- Production: actual prices, deposit/refund policy, due dates, tax/fees, rounding,
  partial payments, overpayments, credits/cancellations, disputes and collectible
  balance decisions are unresolved. No business policy is silently selected.
- Cash App Pay, Venmo/PayPal, HubSpot synchronization, Shopify changes,
  production payments and customer notifications remain excluded.