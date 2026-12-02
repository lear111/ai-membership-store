# Current Project Status

**Verified implementation snapshot** — application code merged into `main` at [`34bb01927dd04ed07b40603af1832e513945638e`](https://github.com/lear111/ai-membership-store/commit/34bb01927dd04ed07b40603af1832e513945638e) ([PR #62](https://github.com/lear111/ai-membership-store/pull/62), T28.1; reviewed head `f574fb529fa9ed6e247891c02f3e557801aadbb6`). The latest documented production release remains T27 at `79e61bd1cd9a453f89cb8f9cb117d4c4ba3d9e04`; this documentation reconciliation did not inspect the live server.

This index distinguishes merged capabilities from reported production deployment and acceptance. The [T27 release record](36-t27-batch-release.md) contains the deployment evidence and the scope of the checks already performed.

## How to read the documentation

- Use this index and the [development roadmap](07-development-roadmap.md) for implementation status. Use the linked task contracts and [API contract](05-api-contract.md) for behavior, permissions and validation.
- Earlier milestone reports retain their original scope and test results. Statements such as “no order API in this stage” describe that stage; they do not remove capabilities merged later.
- The [contributor instructions](../AGENTS.md) retain the security, privacy, data-preservation and task-scope rules. An unresolved business-rule conflict still requires a decision; this status reconciliation changes no product rules.
- Product requirements and architecture describe some future capabilities. In particular, planned email, supplier and payment-provider flows are not evidence that those integrations exist.

The current main includes the customer order detail and product description links, T23.1 production application profile and T23.2 infrastructure. [T23.3 backup and monitoring](33-production-backup-and-monitoring.md) is also merged.

## Current work priority

**T28.1 — on-demand renewal orders and 24-hour payment expiry (merged; not deployed).** [PR #62](https://github.com/lear111/ai-membership-store/pull/62) implements the internal create/reuse service, migration 16 and existing timeout Worker extension under D113–D116. See [contract and implementation evidence](39-renewal-order-creation-timeout.md). Next decision: how the server determines and freezes the renewal quote. Renewal pricing policy, service period, eligibility, form handling, full payment/refund/fulfillment and customer/admin entry points are not yet approved or implemented as a complete renewal flow. Do not connect this internal service to real checkout until those rules and acceptance gates are satisfied.

[T23.5-8 storefront launch polish](30-storefront-launch-preparation.md) is merged in PR #53. The public name API, shared branding and demonstration label are implemented.

**T25 customer records and invitation registration are deployed to production.** [PR #54](https://github.com/lear111/ai-membership-store/pull/54) enables ADMIN to create a label-only customer record and lets the customer claim the original User ID through an invitation using their own email and password. Production Migration 15 makes `loginEmail` nullable, preserves the unique index, and permits nullable order contact snapshots. The release check verified rejection of an invalid invitation. See the [T25 contract](34-customer-claim-registration.md).

**T26 product form long text is deployed to production.** [PR #55](https://github.com/lear111/ai-membership-store/pull/55) allows 10,000 UTF-16 code units per dynamic `textarea` input or default. The `text` and `email` limits remain 500 and 254. Serialized schema and order `formData` each allow 64 KiB UTF-8, and the Express JSON body limit is 128 KiB. T26 adds no migration. Acceptance for these boundaries used the [isolated T26 regression results](35-product-form-long-text.md).

**T27 batch release is complete.** Production opened at `2026-11-27T03:00:57Z` on `79e61bd1cd9a453f89cb8f9cb117d4c4ba3d9e04`, with MySQL 8.4.13, 15/15 successful migrations, and a healthy API and both workers. The initial Restic SFTP attempt failed. A later encrypted GPG backup and isolated restore succeeded, and Migration 15 passed the rehearsal before it was applied in production. The 10-minute production observation recorded 31 server-side and 20 public probes, with zero HTTP 5xx responses, restarts, OOM events or worker failures. See the [T27 release record](36-t27-batch-release.md).

**Production acceptance still pending**

- A real customer claiming their account through a valid invitation link.
- Product management and purchase-form access after administrator sign-in.

**Batch release policy.** Production batches require a separately approved window, a recoverable backup verified by restore, and a compatible migration and application release. Development and isolated validation continue against `main`. Production preflight, backup, migration and deployment remain separately approved operations.

## Product and technical baseline

The application is a single-merchant storefront and administrator console for subscription and one-time digital services. The implemented order flow uses offline customer payment, administrator verification and manual fulfillment. Money is stored in integer CNY fen; timestamps are stored in UTC and displayed using the configured business timezone.

The repository uses Vue 3, TypeScript, Vite and Element Plus, with Node.js 24, Express, Prisma and MySQL 8.4. It remains a modular monolith. See [README](../README.md), [architecture](03-system-architecture.md) and the [production design](28-production-deployment-design.md) for the distinction between local development and the proposed server layout.

## Merged capabilities

| Area | Current implementation | Evidence and detailed contract |
| --- | --- | --- |
| Administrative foundations | Persisted authentication, customers/invitations, products, dynamic forms, settings and compatibility subscription management | [Authentication](12-authentication-customers-invitations.md), [products/settings](13-products-settings-forms.md), [Phase 2 subscriptions](14-user-subscription-core.md) |
| Order lifecycle | Read/create/edit/cancel, 24-hour timeout, manual payment verification, full-refund records and manual fulfillment; optimistic versions, immutable revisions and idempotent writes | [Order reads](16-order-read-api.md), [creation](19-order-creation-api.md), [edits](20-order-edit-api.md), [cancellation](21-order-cancellation-timeout.md), [payments](22-offline-payment-api.md), [refunds](23-offline-refund-api.md), [fulfillment](24-manual-fulfillment-api.md) |
| T20/T21 order centers | Real administrator order operations and customer-facing own-order list/detail/edit/cancel; later ADMIN self-service uses the same ownership boundary | [PR #29](https://github.com/lear111/ai-membership-store/pull/29), [PR #31](https://github.com/lear111/ai-membership-store/pull/31), [administrator center](25-admin-order-center.md), [customer center](26-customer-order-center.md) |
| T22 storefront ordering | Guest catalog/detail, protected purchase form after the buy action, login continuation, product-version guard, confirmation and idempotent submission into order history | [PR #33](https://github.com/lear111/ai-membership-store/pull/33), [#34](https://github.com/lear111/ai-membership-store/pull/34), [#35](https://github.com/lear111/ai-membership-store/pull/35), [#36](https://github.com/lear111/ai-membership-store/pull/36), [storefront contract](27-customer-storefront-and-order-placement.md) |
| T23.0 production design | Deployment design and historical Seoul VPS readiness audit are merged; runtime rollout is a separate status | [PR #37](https://github.com/lear111/ai-membership-store/pull/37), [production design](28-production-deployment-design.md) |
| T23.1 production application readiness | HTTPS profile, isolated credential contexts, explicit one-time ADMIN bootstrap and graceful API/worker drain | [PR #50](https://github.com/lear111/ai-membership-store/pull/50), [Clean Install guide](31-production-clean-install.md) |
| Customer subscription history | Paginated own-subscription list/detail with safe frozen fields and visible source-order links | [PR #38](https://github.com/lear111/ai-membership-store/pull/38), [API contract](05-api-contract.md) |
| Storefront administrator navigation | Console entry is shown only for ADMIN sessions, with session revalidation | [PR #39](https://github.com/lear111/ai-membership-store/pull/39), [interface specification](08-interface-specification.md) |
| T24.0 order numbers | New orders use nine-digit numbers with grouped display, raw copying and historical search compatibility; routes retain UUID identity | [PR #40](https://github.com/lear111/ai-membership-store/pull/40), [creation contract](19-order-creation-api.md) |
| T24.1 WeChat settings | Administrator upload/replacement/preview and enable/disable of the private collection QR; merchant remarks remain plain text | [PR #41](https://github.com/lear111/ai-membership-store/pull/41), [products/settings](13-products-settings-forms.md) |
| T24.2 payment claims | Eligible own-order QR reads and “I have paid” claims move UNPAID to PENDING_VERIFICATION; claims create no payment fact or entitlement | [PR #42](https://github.com/lear111/ai-membership-store/pull/42), [customer center](26-customer-order-center.md) |
| T24.4B.1 ADMIN storefront self-service | ACTIVE administrators can buy, claim payment, manage their own storefront orders and view their own subscriptions; source and audit actors remain server-derived ADMIN | [PR #43](https://github.com/lear111/ai-membership-store/pull/43), [API contract](05-api-contract.md) |
| T24.4B.2 self-registration | Email/password registration creates an ACTIVE CUSTOMER and Session; safe continuation returns the user to the purchase flow | [PR #44](https://github.com/lear111/ai-membership-store/pull/44), [API contract](05-api-contract.md) |
| T24.5A storefront design | Storefront navigation, visual tokens, catalog cards and desktop/mobile product detail layout | [PR #45](https://github.com/lear111/ai-membership-store/pull/45), [interface specification](08-interface-specification.md) |
| T24.5B product covers | One optional cover per product, administrator upload/replace/remove, normalized WebP storage, protected current-image reads, 4:3 display and a two-column mobile catalog | [PR #46](https://github.com/lear111/ai-membership-store/pull/46), [cover implementation and operation guide](29-product-cover-images.md) |
| T25 customer records and invitation registration (deployed) | ADMIN creates label-only pending customer records; existing invite links register a customer-chosen email/password and atomically claim the original User ID, preserving orders/subscriptions | [PR #54](https://github.com/lear111/ai-membership-store/pull/54), [T25 contract and implementation evidence](34-customer-claim-registration.md) |
| Customer order detail polish | Redesigned offline payment section, prominent order number and merchant remarks, and safe HTTP/HTTPS links in product descriptions | [PR #49](https://github.com/lear111/ai-membership-store/pull/49) |
| T26 dynamic form long text (deployed) | Textarea values/defaults up to 10,000 UTF-16 code units; 64 KiB UTF-8 schema/formData limits; 128 KiB JSON request limit; text/email limits unchanged | [PR #55](https://github.com/lear111/ai-membership-store/pull/55), [T26 contract](35-product-form-long-text.md) |
| T28.1 internal renewal-order foundation (merged, not deployed) | Visible USER/RENEWAL creation/reuse against an explicit subscription; row locks, exact idempotency, frozen trusted terms, atomic history, 24-hour SYSTEM timeout; no renewal checkout or entitlement extension | [PR #62](https://github.com/lear111/ai-membership-store/pull/62), [T28.1 contract and evidence](39-renewal-order-creation-timeout.md) |

## Current boundaries and unfinished work

| Area | Boundary at this snapshot |
| --- | --- |
| Operating overview | The dashboard remains Mock. Real products, customers, settings, order centers and subscription reads must not be reverted to Mock. |
| Renewals | T28.1 internal creation/reuse and SYSTEM timeout are implemented; public renewal checkout, customer/admin renewal mutations, complete payment/refund/fulfillment, renewal pricing/eligibility policy and subscription extension remain unfinished. Historical SYSTEM_RENEWAL execution is not implemented; legacy ADMIN direct renewal remains a compatibility API. [T28.1](39-renewal-order-creation-timeout.md), [lifecycle design](17-order-creation-and-lifecycle-design.md), [Phase 2](14-user-subscription-core.md). |
| Payment providers | No provider checkout, payment webhook, automatic refund or money movement. The WeChat QR and customer claim support manual verification only. |
| Customer payment/refund evidence | No proof upload or customer refund-request workflow. Customer order responses do not expose administrator payment/refund attempt evidence. |
| Registration and email ownership | Ordinary and invitation registration are implemented. Email ownership remains unverified: invitation possession authorizes claiming the pre-created record but does not prove control of the mailbox. Duplicate-email behavior and the per-process connection-IP limiter retain their documented limits. |
| Email and supplier integration | No SMTP/outbox worker, supplier API, automatic supplier transfer or automated third-party activation. Planned supplier/customer email and expiry reminders remain future work. |
| Other planned APIs | Notification, verification-code and API-key APIs remain absent. |
| Production acceptance | T25/T26 are live. A real customer claim using a valid invitation and the signed-in administrator checks for product management and purchase forms are still pending. [T27 release record](36-t27-batch-release.md) |

## Migrations, storage and release evidence

- The merged repository contains 16 migrations; the last documented production release applied 15. Migration 16 `20261201000000_customer_renewal_order_creator` replaces only `Order_creator_check` in one ALTER, adding visible USER/RENEWAL with explicit subscription/creator identity. No historical migration, existing SYSTEM_RENEWAL protection or data is rewritten. Production Migration 16 has not been authorized or applied as part of T28.1.
- Release blockers: deployment-package and backup tooling still assume the 15-migration chain; the generic historical-upgrade fixture reads `Product.coverImageKey` before the column exists. Dedicated isolated 15→16 verification passed at the reported review revisions. Repair and verify these outstanding paths before a separately approved rollout; do not treat them as solved by the merge.
- `WECHAT_QR_STORAGE_DIR` and `PRODUCT_COVER_STORAGE_DIR` must be separate, private persistent storage. Include the database and both image directories in coordinated backups. Superseded/unpublished image files are intentionally retained; use the maintenance procedures in the [WeChat settings guide](13-products-settings-forms.md) and [cover guide](29-product-cover-images.md) before cleanup.
- T25 migration 15 makes `User.loginEmail` and `Order.contactEmailSnapshot` nullable, adds an ACTIVE-credential CHECK and extends the OrderRevision V1 JSON whitelist only to permit a NULL contact snapshot. Its targeted cleanup affects only never-activated ADMIN-created CUSTOMER profiles. The production preflight found zero eligible profiles, and business-table row counts were unchanged after migration.
- Test results in implementation reports belong to the runs recorded there. Do not treat an earlier commit's report as evidence that a later commit was rerun. A new validation report should identify the tested commit and commands, including the explicit database/E2E suite selectors where applicable.
- A successful merge is not evidence that a server is deployed, a database is migrated or production acceptance is complete. Record those operations and their verification separately when they are performed.

## Maintaining this index

After an implementation merges, update the verified snapshot and affected capability/boundary rows, then reconcile the roadmap and relevant contract status notes. Preserve historical decisions and test records with their original scope. Select the next task from the owner's current request and verified outstanding work; a historical “not started” statement is not sufficient to select or repeat a task.
