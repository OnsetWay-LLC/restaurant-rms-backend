# CRM NOTES (C2 review, 2026-11-09)

Docs-only note; no code changed. Full contract: /mnt/user-data/outputs/contracts/C2_CRM_Complete_Frontend_Contract_AR.md

## Gaps found in code
Closed by X1_REMAINING (2026-11-10, see glue/NOTES_X1.md): 1 (GET /crm/consent, permission crm.consent.view), 2 (POS blacklist guard, glue setting `crm_blacklist_mode`, error POS_CUSTOMER_BLACKLISTED), 3 (GET /customers/:id/audit and GET /crm/audit, permission crm.audit.view), 4 (PATCH /customers/:id/preferences/:preferenceId), 8 (wallet shown/entered with the currency decimals).
1. ~~Consent text/version readable only via GET /crm/settings~~ fixed.
2. ~~is_blacklisted is enforced nowhere in POS~~ fixed (default mode `block`).
3. ~~No endpoint to read the CRM audit trail~~ fixed.
4. ~~No PATCH for preferences~~ fixed.
5. No segment export / campaign hand-off; members paged read only.
6. GET /customers has no VIP-tier/branch filter; returns anonymized rows too.
7. Blacklisting uses crm.customer.update (no dedicated permission).
8. ~~Wallet money is 4 decimals vs JOD 3 decimals~~ fixed: stored with 4, returned with the restaurant currency decimals (`currency_decimals` in the answer), top-up/adjust refuse more decimals (422 CRM_WALLET_AMOUNT_PRECISION).
9. Monthly auto-anonymize job (auto_anonymize=true) is silent; no result log/notification.
10. Not live-tested (no npm/curl in this session).
