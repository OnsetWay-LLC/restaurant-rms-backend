# LOY — loyalty points + gift cards (NOTES)

Status: written without npm / tsc / eslint / jest and without a running Nest app.
What WAS checked: the migration SQL (up + down) on a throw-away PostgreSQL 16, the report SQL
statements against that schema, and a `tsc` pass with real knex/decimal.js typings but
stubbed Nest/argon2/express typings (no errors in `src/modules/loyalty`, other than the missing
Node/jest globals of that harness). ESLint was NOT run. No endpoint was called.

## 1. Files

| Path | Purpose |
|---|---|
| `src/database/migrations/20261102100000_create_loyalty.ts` | 22 `loy_*` tables, `crm_customers` +loyalty columns, `crm_vip_tiers.earn_multiplier`, append-only triggers, backfill of the 4 system accounts (+ groups 44/4401/4499/5204 and 4499001) in every non-scratch book. Working `down()` |
| `src/database/seeds/059_loyalty_permissions.ts` | 15 permissions (7 `loy.*`, 8 `giftcard.*`) + role grants |
| `src/modules/accounting/accounting.constants.ts` | +4 mapping keys (LOY only) |
| `src/modules/accounting/default-chart.ts`, `chart-names.i18n.ts` | +accounts 2104005, 4301004, 4401005, 5204001 (+4499001) and groups, 9 languages |
| `loyalty.module.ts`, `loyalty.controllers.ts`, `loyalty.types.ts` | wiring, 5 controllers, shared types |
| `common/loyalty-math.ts` (+`.spec.ts`), `common/loyalty-util.ts` | rounding/FIFO/Luhn math, audit, events, CSV, key check |
| `settings/loyalty-settings.service.ts` | effective-dated rules in force |
| `settings/loyalty-config.service.ts` | owner settings, branches, category rates, tier multipliers |
| `accounting/loyalty-accounting.service.ts` | the entries, mapping check, revaluation |
| `ledger/points-ledger.service.ts`, `points-engine.service.ts` | append-only ledger, lots, FIFO, credit/cancel |
| `points/earn.service.ts` | earn for an invoice, refund cancel |
| `points/redeem.service.ts` | preview, identity check, redeem, restore |
| `points/rewards.service.ts`, `bonus.service.ts`, `tier.service.ts`, `account.service.ts` | catalog, fixed bonuses, effective tier + progress, customer file |
| `points/loyalty.service.ts` | the facade the POS/CRM call |
| `gift-cards/gift-cards.service.ts`, `gift-cards.controller.ts` | gift cards |
| `jobs/loyalty-jobs.service.ts` | expiry + revaluation + bonuses + gift-card expiry |
| `reports/loyalty-reports.service.ts` | 9 reports (JSON + CSV) |
| `dto/loyalty.dto.ts`, `dto/gift-card.dto.ts` | validation |

## 2. Endpoints (prefix `/api/v1`) — 73

Money-moving POSTs need an `Idempotency-Key` header (8-100 chars): marked **K**.

### Settings, branches, bonuses (`loyalty/...`)
| Method | Path | Permission | Body / query |
|---|---|---|---|
| GET | loyalty/settings | loy.view | — (current + upcoming) |
| PUT | loyalty/settings | loy.settings (OWNER only) | `reason` (req), `effective_from?`, any of `earn_rate, points_per_unit, redeem_multiple, min_redeem_points, max_redeem_pct, expiry_months, reminder_days, daily_cross_branch_cap, manager_adjust_cap, commission_on_redeemed_items, staff_participation, same_day_alert_threshold, balance_scope, accounting_method, gc_min_validity_months, gc_breakage_enabled, gc_cash_refund_threshold` |
| GET | loyalty/settings/history | loy.settings | page, limit |
| DELETE | loyalty/settings/upcoming/:id | loy.settings | cancels a scheduled change |
| GET / PUT | loyalty/branches, loyalty/branches/:branchId | loy.settings | `{enabled}` (422 `LOY_ACCOUNTS_NOT_MAPPED` + `missing[]`) |
| GET, POST, PATCH, DELETE | loyalty/category-rates[/:id] | view / settings | `{category_id, earn_rate}`; `{earn_rate?, is_active?}` |
| GET / PUT | loyalty/tiers, loyalty/tiers/:tierId/multiplier | view / settings | `{earn_multiplier}` |
| GET, POST, PATCH | loyalty/bonus-rules[/:id] | view / settings | `{bonus_type, points}`; `{points?, is_active?}` |
| GET | loyalty/adjustments | loy.adjust | status, page, limit |
| POST | loyalty/adjustments/:id/actions/approve \| reject | loy.settings | `{note?}` (no self approval) |
| POST | loyalty/lots/:lotId/actions/extend-expiry | loy.adjust | `{new_expires_at, reason}` |
| POST | loyalty/actions/recompute-all | loy.settings | `?fix=true` |
| POST | loyalty/jobs/actions/run | loy.settings | runs the jobs now |

### Redemption, rewards
| Method | Path | Permission | Body / query |
|---|---|---|---|
| POST | loyalty/actions/preview-redemption | loy.redeem | `{customer_id, branch_id, order_id?, eligible_amount?, bill_remaining?, requested_points?, offers_stackable?}` |
| GET, GET/:id | loyalty/rewards | loy.view | active, page, limit |
| POST, PATCH/:id, DELETE/:id | loyalty/rewards | loy.reward.manage | `{name, points_cost, reward_type: menu_item\|discount_amount\|discount_percent, menu_item_id?/discount_value?, branch_ids?, min_tier_id?, valid_from?, valid_to?}` |
| POST **K** | loyalty/rewards/:id/actions/redeem | loy.redeem | `{customer_id, branch_id, order_id?, pin?, phone_last4?}` |
| GET | loyalty/reward-redemptions | loy.view | customer_id, branch_id |
| POST | loyalty/reward-redemptions/:id/actions/cancel | loy.reward.manage | `{reason}` |

### Customer file (`customers/:customerId/loyalty/...`)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `` (summary) | loy.view | role-aware: waiter = tier only, anyone with redeem/adjust/reports/settings = full balance |
| GET | progress | loy.view | to next tier |
| GET | rewards?branch_id | loy.redeem | what the customer can afford |
| GET | transactions, lots | loy.redeem | page, limit, type, from, to |
| GET | statement | loy.view | from, to, `format=csv` |
| POST | actions/enroll | loy.redeem | `{consent:true, channel?, branch_id?}` |
| POST | actions/unenroll | loy.adjust | `{reason}` |
| POST **K** | adjustments | loy.adjust | `{branch_id, points (+/-), reason}`; above `manager_adjust_cap` = pending owner approval |
| PUT / DELETE | pin | loy.redeem / loy.adjust | `{pin 4-6 digits, current_pin?}` |
| POST | actions/recompute | loy.adjust | `?fix=true` |
| GET, POST | tier-grants | view / loy.tier.grant | `{tier_id, valid_until?, reason}` |
| DELETE | loyalty/tier-grants/:grantId | loy.tier.grant | |

### Reports (`loyalty/reports/...`, loy.reports, `?from&to&branch_id&format=json|csv`)
movement, reconciliation, exceptions, expiring-by-month, expiring-customers (`within_days`), members-vs-non-members, tier-distribution, absentees.

### Gift cards (`gift-cards/...`)
| Method | Path | Permission | Notes |
|---|---|---|---|
| GET, POST, PATCH/:id | gift-cards/types | giftcard.view / giftcard.batch.manage | `validity_months` below `gc_min_validity_months` = 422 `COUNTRY_RULE_VIOLATION` |
| GET, POST | gift-cards/batches | giftcard.batch.manage | `{type_id, quantity<=5000}` -> cards in status `issued`, no PIN |
| GET | gift-cards/batches/:id/export | giftcard.batch.manage | CSV: number + barcode value (CODE128), never a PIN |
| POST **K** | gift-cards | giftcard.issue | `{type_id, amount, method: cash\|card\|bank_transfer\|promo, branch_id, terminal_id (cash), buyer/recipient_customer_id?, reason (promo)}` -> PIN shown once. `promo` needs giftcard.promo |
| GET | gift-cards, /:id, /:id/transactions | giftcard.view | numbers masked (`**** **** **** 1234`) |
| POST | gift-cards/actions/balance | giftcard.redeem | `{card_number, pin}` |
| GET | gift-cards/scan/:code | giftcard.redeem | `?pin` |
| POST **K** | :id/actions/activate | giftcard.issue | a batch card is sold: `{amount, method, branch_id, ...}` |
| POST **K** | :id/actions/reload | giftcard.reload | type must be reloadable |
| POST | :id/actions/block \| unblock | giftcard.block | `{reason}` |
| POST | :id/actions/void | giftcard.block | unused card only; reverses the sale entry |
| POST | :id/actions/replace | giftcard.block | blocks old, new card gets the balance (PIN once) |
| POST **K** | :id/actions/cash-refund | giftcard.cash_refund | only if `gc_cash_refund_threshold` > 0 and balance <= it |
| POST | :id/actions/extend | giftcard.block | `{new_expires_at, reason}` |

## 3. Error codes
`{code,message}`; 422 business, 404, 409.
Program: LOY_NOT_ENROLLED, LOY_CONSENT_REQUIRED, LOY_BRANCH_DISABLED, LOY_ACCOUNTS_NOT_MAPPED, LOY_SETTING_LOCKED, LOY_SETTINGS_CHANGE_PENDING, LOY_EFFECTIVE_DATE_PAST, LOY_EARN_RATE_OUT_OF_RANGE, LOY_NEGATIVE_BALANCE, LOY_INSUFFICIENT_POINTS, REDEEM_BELOW_MINIMUM, REDEEM_NOT_MULTIPLE, REDEEM_ABOVE_LIMIT, LOY_OFFER_NOT_STACKABLE, LOY_IDENTITY_REQUIRED, LOY_IDENTITY_FAILED, LOY_ORDER_BLOCKED (3 wrong attempts), LOY_SELF_APPROVAL, LOY_LOT_NOT_EXTENDABLE, LOY_REWARD_* , LOY_RESTORE_REFERENCE_REQUIRED, IDEMPOTENCY_KEY_INVALID / _REUSED, REFUND_EXCEEDS_PAID_AMOUNT.
Gift card: GIFTCARD_NOT_FOUND, GIFTCARD_NUMBER_INVALID, GIFTCARD_NOT_ACTIVATED, GIFTCARD_BLOCKED, GIFTCARD_EXPIRED, GIFTCARD_INVALID_PIN, GIFTCARD_LOCKED, INSUFFICIENT_BALANCE, INVALID_FACE_VALUE, GIFTCARD_RELOAD_NOT_ALLOWED, GIFTCARD_VOID_NOT_ALLOWED, GIFTCARD_REPLACE_NOT_ALLOWED, CASH_REFUND_THRESHOLD_NOT_MET, FEATURE_PROHIBITED_IN_COUNTRY, COUNTRY_RULE_VIOLATION, GIFTCARD_PROMO_*.

## 4. Jobs (`LoyaltyJobsService`, plain timers)
Runs 20 s after start (so missed days are caught up) and every 15 min, with an overlap guard:
1. `revalueIfDue` — point-value change -> one entry per branch, lots get the new unit value.
2. Point expiry — per customer: lock customer, then lots; one `expire` ledger row + one entry; a failing customer is skipped for the rest of the tick.
3. Gift-card expiry (breakage entry only when `gc_breakage_enabled`).
4. Daily: birthday bonus (last 7 days), profile-completion bonus.
Manual: `POST loyalty/jobs/actions/run`.

## 5. Wiring the lead must do (I did not touch pos/crm/app.module)

0. `app.module.ts`: import `LoyaltyModule`. POS module: import `LoyaltyModule` and inject `LoyaltyService`.
1. **Earn** — in `InvoicesService.issue` (same trx, after the invoice row exists):
   `await loyalty.earnForInvoice(trx, { invoiceId, userId, deviceId?, excludedLineIds? })`. It reads the invoice snapshot + customer, skips (returns `skipped`) when there is no/ineligible customer, never throws for "no points". Pass `excludedLineIds` for gift-card lines.
2. **Refund** — in the refund flow, same trx: `loyalty.reverseForRefund(trx, { invoiceId, refundId, cumulativeRatio, userId })` where `cumulativeRatio` = all refunded so far / invoice total (string). If the invoice was paid with points: `loyalty.restoreRedemption(trx, { paymentId, ratio, refundId, userId })`; with a gift card: `loyalty.restoreGiftCardRedemption(trx, { paymentId, amount, refundId, userId })` (same card, or a replacement card in its result when the card is blocked/expired - never cash).
3. **Payment methods** — add `'loyalty_points'` and `'gift_card'` to the `pos_payments.method` CHECK (new POS migration) and to the DTO/enum.
   - `loyalty_points`: `loyalty.previewRedemption(...)` for the UI, then `loyalty.redeemPoints(trx, { customerId, points, orderId, branchId, userId, idempotencyKey, paymentId, pin|phoneLast4, eligibleAmount, billRemaining, offersStackable })`. Returns `value`, `parts[{branch_id, amount}]`, `settlement_key`.
   - `gift_card`: `loyalty.redeemGiftCard(trx, { cardNumber, pin, amount, branchId, orderId, paymentId, userId, idempotencyKey })`. Pays `min(amount, balance)`; `remaining_to_pay` must be paid another way. Returns `parts` and `settlement_key: 'gift_cards'`.
4. **Sale / refund journal entry** — the tender line of those two methods debits the mapping key `settlement_key` (`loyalty_liability` deferred, `loyalty_rewards_cost` simple, `gift_cards` for cards) in the book of each `parts[i].branch_id` (the branch whose liability is used), amount `parts[i].amount`, instead of cash/card clearing. On refund, credit the same keys with `restored_parts`; `forfeited_parts` (points whose lot expired meanwhile) are credited to `loyalty_expired_income` (they stay expired, the liability was already released at expiry).
   A branch whose books lack these accounts: scratch books get NO loyalty accounts from the backfill (by design) — the program cannot be enabled there (`LOY_ACCOUNTS_NOT_MAPPED`); the same applies to gift cards sold from such a branch (resolveAccountId fails with a clear error).
5. **Rewards**: `loyalty.redeemReward(trx, {...})` returns the reward (`menu_item_id` to add at price 0, or the discount) — the POS applies it. Commission on redeemed items is a setting only (`commission_on_redeemed_items`); payroll must read it.
6. **Customer card**: `loyalty.getCustomerLoyalty(customerId, 'full' | 'tier_only')`.
7. **Gift-card sale from the POS** (a card sold on an order) is NOT wired: use `POST /gift-cards`; the order line must be passed in `excludedLineIds` so it earns nothing.

## 6. Decisions / deviations
- **Settlement accounts**: the brief asked for two inter-branch settlement accounts. Not created: each part of an entry is posted inside the book of its own branch and PostingService settles between books itself (2105/1108), exactly as wallet does. Four accounts only (as listed).
- Account layout: new groups 44 (`4401`, `4499`) and `5204`; 2104005 sits under the existing 2104 customer-liability group (unverified against the real chart on a live DB: the backfill falls back to the next free code if the template code is taken).
- Route prefix: `loyalty/...` and `customers/:id/loyalty/...`, `gift-cards/...`. Static routes are declared before `:id` (module controller order).
- Owner-only settings: `loy.settings` is granted to OWNER only (GM does not have it).
- Deferred accounting is the default and locks with the balance scope after the first point transaction.
- The reward release and the standalone redeem (`redeemRewardStandalone`) post their own entries; no separate "manual redeem".
- Gift-card PIN and identity check use argon2id; failed attempts are written on a separate connection so they survive a rolled-back payment (card: 5 wrong in 15 min = 30 min lock; points: 3 wrong per order).

## 7. Known gaps
- Nothing was executed against Nest/Postgres together: expect compile/lint fixes on first `npm run build` / `npm run lint`.
- `loyalty-math.spec.ts` was not run (no Decimal runtime in my sandbox).
- Not built: QR/token rotation for cards, country packs / dormancy fee, loyalty-card barcode scan (cards-of-customers), sending reminders (only the list), realtime cross-branch balance, family wallet, referrals, stamps, challenges, double-points days, rating points, LOY-E-05.
- Reconciliation compares GL (base currency) with lots (branch currency): a branch in another currency can differ by the exchange rate.
- Revaluation runs after a settings change and in the job; a redemption racing the very second of a value change is valued with the old unit value (the delta entry corrects the book).
- A refund of a gift-card payment onto a replacement card records a zero-amount `restore` row on the old card; two partial refunds against such a card could over-restore (not guarded).
- Gift card number uniqueness collision is retried 3 times only.
