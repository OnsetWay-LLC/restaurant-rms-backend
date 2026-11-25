# P1 - POS fixes (wave 7)

Source: e2e/F1_RESULTS.md (B1..B7 + low items). Migration `20261111100000_p1_pos_fixes.ts`. No seed (no new permissions; seed 101 unused).

## Changes
| Bug | Fix | Files |
|---|---|---|
| B1 pay/close with unsent lines | `OrderKitchenService.sendPendingInTrx()` (the body of `send`, extracted, behaviour of `send` unchanged). `PaymentsService.pay` calls it inside the payment transaction when the order has `active` + `kitchen_status='pending'` lines (held lines included). Any failure (409 INSUFFICIENT_STOCK ...) rolls back everything: no payment. After commit `qr.confirmed`. `close` -> 422 `POS_UNSENT_LINES` if a pending line is left. | order-kitchen.service.ts, payments.service.ts |
| B2 discount >100% | `POS_DISCOUNT_PERCENT_INVALID` (percent > 100) and `POS_DISCOUNT_EXCEEDS_TOTAL` (amount > gross value of the discounted lines/order), both 422, checked after the permission check and before any insert (the 500 was the DB check `value <= 100`). | discounts.service.ts |
| B3 merge / move-lines with auto promotion | Only `manual`/`comp` discount allocations on the moved lines block (`POS_LINE_HAS_DISCOUNT`). Promotion rows pointing at moved lines are set `removed` on the source order; promotions/VIP are recomputed on both orders (`recalcDiscounts`). | order-ops.service.ts |
| B4 wrong phone_last4 -> 500 | Root cause: `loy_redeem_attempts.method` is varchar(10), `'phone_last4'` has 11 chars. Migration widens to varchar(20). Now 422 `LOY_IDENTITY_FAILED` + `attempts_left`, attempts are counted (3 -> `LOY_ORDER_BLOCKED`). | migration |
| B5 refund_to=original on split payment | `RefundsService.createOriginal()` (called by `ReturnsOrdersService.createReturn` when `refund_to='original'`). Refund total is spread over the original tenders in proportion to what each can still give back (cash+cheque -> cash up to cash paid minus earlier cash refunds; card; wallet; bank; credit; on_account; points / gift card per payment via `restored_amount`). One `pos_refunds` row per tender (so drawer, Z report, customer account keep working), all in ONE transaction. Points restored + loyalty liability reversed and gift card restored by the existing `restoreTender`. Card leg goes last (provider call). 1 tender -> exactly the old behaviour. Line refunds: line quantities are split by the same ratio (last leg takes the remainder), stock/disposition effects run per leg. | refunds.service.ts, returns-orders.service.ts |
| B6 cash refund without cash payment | `createCore` -> 422 `POS_REFUND_NO_CASH_PAYMENT` when method=cash and the order has no completed cash/cheque payment. | refunds.service.ts |
| B7 link-deposit | 422 `SES_BANK_DEPOSIT_NOT_FOUND` / `SES_BANK_DEPOSIT_VOIDED` (table `bnk_cash_deposits`). | ses-handover.service.ts |
| Low | POS_MODIFIER_INVALID message now says "or is not active". | orders.service.ts, line-ops.service.ts |

`RefundsService.create` was split into `create` (wrapper: e-invoice + return effects after commit) and private `createCore(..., outer)` (the transaction body, unchanged logic) so several refunds can share one transaction.

## Behaviour notes / decisions
- pay with held (fire-later) lines: they are fired by the payment (no pending line may survive).
- Each tender leg of a split refund produces its own credit note (EIN) - one per `pos_refunds` row.
- `refund_method` in the return response is `"split"` when more than one tender was used; `split_refunds[]` lists `{id, refund_no, method, amount}`.
- `client_generated_id` for legs 2..n is `<id>~<n>`; a retry with the same id returns the existing refunds.
- Explicit `refund_to=cash|card|...` (not original) is unchanged except B6.
- Drawer check (`block_cash_over_drawer`) in "original" mode now checks only the cash share.

## Known gaps / not done
- Not type-checked with tsc (no deps offline): syntax-checked only. Please run build+lint.
- Low items of F1 not touched (design questions): blacklist customer link, KDS skip statuses, X/Z wallet top-up line, tax rounding plug, owner PIN on manual discount with promotion.
- Partial-point refunds: restore ratio is value based (LOY existing behaviour).
