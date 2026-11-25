# O1 - effect of branches.contract_type (wave 7)

No migration, no seed (no new tables/columns/permissions; audit goes to the existing `org_audit_events`).

## What contract_type now does
- Branch PATCH: changing contract_type on a branch with posted journal lines needs `confirm_contract_type_change=true` + non-empty `contract_type_change_reason` (409 CONTRACT_TYPE_CHANGE_NEEDS_CONFIRMATION). Linking rules re-checked against parent and children (409 CONTRACT_LINKING_RULE_VIOLATED). Audit event `branch_contract_type_changed` (org_audit_events: before/after/reason/actor). Audit is written right after the update, not in the same transaction.
- `GET /organization/branches?contract_type=` filter.
- `GET /accounting/reports/consolidated?ownership_scope=owned|all|franchise` (default owned). Franchise books are left out by default; their 1108/2105 current accounts are NOT eliminated (real receivable/payable); `entities[].contract_type` and `ownership_scope` returned. In scope `franchise` the mother contributes only its 1108 accounts of those franchisees.
- `POST /organization/consolidation-runs` (org consolidation): `ownership_scope` (default owned) applies unless an explicit `branch_ids` list is given (a `root_branch_id` sub-tree is filtered too). Scope key stays `all` when nothing was excluded.
- Invoices: `assertBranchCanIssue` (organization/ext/tax-identities/branch-legal-identity.ts) -> 422 TAX_IDENTITY_REQUIRED for a franchise branch without an active org_branch_tax_identities row on the document date. Applied in POS invoice issue, SAL invoice post, SAL credit-note post, and e-invoice seller building (all e-doc kinds). Non-franchise branches are NOT blocked (they fall back to the company profile; many existing branches have no identity row) - BR-ORG-20 is enforced for franchise only.
- E-invoice seller (ein-mapper sellerOf) now = branch active identity (legal name, tax no) instead of restaurant_profile when the identity exists.
- POS invoice get/by-order and SAL invoice/credit-note views return additive `seller {legal_name, tax_number, commercial_register, contract_type, source}`.

## Tax return / output tax ledger - nothing changed (by design)
Every branch has its own accounting book (postings split per `book_branch_id`); the tax return and output tax ledger are built per book (`book_branch_id`, optional `branch_id`). The mother's book never contains a franchise's documents, so a tenant-level aggregation of franchise sales does not exist and an ownership filter would be a no-op. A franchise return = `book_branch_id=<franchise>` (its own identity). Filtering GL-side `getTaxReturn` by branch contract was not done (invasive, no effect).

## Not done / gaps
- Royalties and management fees (module FRN) - separate phase.
- contract_type has NO effect on stock, payroll or chart of accounts.
- Create-branch does not check the linking rules against the parent (SRS acceptance 2 says 409) - not requested here.
- Receipt/print header (receipts/receipts.service.ts ctxFor) still takes name/tax number from print branding (company/branch override), not from the branch identity: NOT edited (X5 owns receipts). Suggested: after `branding.resolve`, if `findBranchLegalIdentity(db, branchId).source==='branch_tax_identity'` override `org_name` and `tax_number`. JSON invoice endpoints already expose `seller`.
- Seller `identification` (commercial register) is not sent in the e-invoice (adapter-specific scheme).
- E-invoice identity is resolved on the submission day, not the document date.
