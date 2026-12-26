# Phase 1 Payment Simulation

**Local mock-only preview. No provider, HubSpot, Shopify, or customer account is connected.**

## Start

Use Node 22.14 or newer from the repository root:

```sh
APP_ENV=development TAURUS_PAYMENT_MOCK_ENABLED=true npm run preview:contract
```

Open `/payment-simulation/` on the loopback URL printed by the server. The
simulation route, assets, and API exist only when both settings are present:

- `APP_ENV` must equal `development`.
- `TAURUS_PAYMENT_MOCK_ENABLED` must equal `true`.

`APP_ENV=preview` alone, including with the mock flag present, does not enable
the route. With either required setting absent, the route, assets, and API return
404. The preview server binds to `127.0.0.1`, checks the Host header, and serves
an explicit asset allowlist. Do not place this opt-in in Wrangler or deployment
configuration. The production build does not include mock assets or routes.

## Safety and State

The page is labeled **MOCK ONLY**. It uses a synthetic client, synthetic
obligation, synthetic Stripe merchant identifier, and an in-memory SQLite
database owned by the local preview process. Restarting the server clears all
state. There are no card fields, provider SDKs, credentials, external API calls,
checkout sessions, notifications, CRM writes, or persistence to deployed D1.
The Stripe candidate payment methods are labels in a simulation only; eligibility
and activation are not represented as facts.

Synthetic events include successful/pending/failed attempts, refunds linked to
receipts, disputes linked to receipts, explicitly marked mock contractual
adjustments, and a mock HubSpot sync outbox. HubSpot uses application-level names
only. No HubSpot property or association is assumed. The outbox never sends data.

Provider event shape is only a normalized target. Mock events may omit fields;
the adapter resolves amount, currency, and payment method only from a linked
synthetic attempt/receipt. Missing links, transaction IDs, or required reason
codes are stored as `review_required` with resolved/missing field names and
structured resolution codes, without creating a receipt/refund/dispute. Raw
event payloads and free-form provider reason text are not persisted.

The mock sync outbox uses leases. Completion/failure writes compare the current
lease owner, processing status, and unexpired lease. Tests cover a crashed worker,
lease expiry, recovery by a second worker, and rejection of the stale worker's
subsequent write. Approved reason codes are finite fixture enums. They are not
assertions about a provider's future reason vocabulary.

Refunds and disputes are displayed separately from the agreed obligation. Any
refund or dispute flags **Review required** and suppresses a definitive amount
due; a lost dispute never starts collection. An approved contractual credit or
cancellation is a separate synthetic adjustment. Payment state never changes
training or contract status.

## Review-Only SQL

`docs/proposals/phase1-payment-ledger.sql` is not in `migrations/` and is not
applied by database migration commands. Only the local mock store and its tests
load this schema into disposable in-memory SQLite; no hosted database is used. It uses
composite uniqueness for provider event, transaction, checkout, and dispute IDs:
processor + merchant identifier + environment + provider identifier. Refunds
reference their original successful receipt; disputes reference their affected
receipt. Composite obligation/currency constraints reject cross-obligation or
currency-mismatched financial records, and refund totals cannot exceed a receipt.

## Test

```sh
npm test
npx playwright test --grep 'local payment simulation stays synthetic'
```

Tests use only in-memory SQLite, synthetic records, and loopback HTTP. They verify
default-off behavior, preview-mode blocking, server-derived amounts, idempotency,
duplicate/out-of-order events, incomplete provider-event normalization, scoped
provider identifiers, ownership/linkage, currency matching, refund caps,
review-required balance behavior, mocked CRM retry/lease recovery and stale-owner
rejection, mobile layout, accessibility, and absence of cross-origin requests.
The mock balance formula is illustrative and has not been approved as a production
financial rule. These tests do not verify provider or
HubSpot account entitlements or live integrations.

## Deposit and Balance Walkthrough

The synthetic purchase snapshots a $500 agreed total and a $100 required deposit.
Changing its training-program catalog price does not change either snapshot.
Both checkout amounts are derived on the server, not supplied by the browser.

1. Choose **Create $100.00 mock deposit**, then **Simulate success**.
2. Verify **Deposit (satisfied)** and **Remaining balance $400.00**.
3. Choose **Create $400.00 mock remaining-balance payment**, then **Simulate success**.
4. Verify **Successful receipts $500.00** and **Remaining balance $0.00**.

Pending or failed deposits do not satisfy the deposit; balance collection remains
blocked until a successful deposit receipt exists. A pending balance does not
reduce the $400 remaining. Duplicate success events cannot create additional
receipts. Refunds retain the original receipt and its deposit/balance stage and
require review rather than automatically reopening collection.

## Blocked Until Separate Approval

Affirm is excluded from the Taurus K9 payment integration.
Cash App Pay is a future candidate only, with an existing synthetic mock label;
it is not activated or part of the cards-only Gate 2 scope.

The sanitized Breeze handoff, Stripe merchant identity, Cash App Pay
eligibility, HubSpot backend permissions, and Shopify order ownership/associations
remain unverified. Venmo, PayPal, and Square are not enabled by this simulation.
No historical imports, balance changes, real checkout, provider sandbox access,
HubSpot writes, Shopify changes, deployment, or customer communication are
authorized by Phase 1.