import { UnprocessableEntityException } from '@nestjs/common';

import { APP, restaurantToday } from '../common/org.util';
import type { Db } from '../common/org.util';

/*
 * O1 (FR-ORG-022 / BR-ORG-20) - the legal + tax identity a sales document
 * of a branch is issued with.
 *
 * A branch (above all a franchise) is its own legal entity: the invoice
 * and the e-invoice carry the legal name, tax number and commercial
 * register of the BRANCH identity valid on the document date, never the
 * head office's. Plain functions over a knex handle so that POS, SAL,
 * EIV and the receipt builder can use them without module wiring.
 */
export interface BranchLegalIdentity {
  branch_id: string;
  contract_type: string;
  legal_name: string | null;
  tax_number: string | null;
  commercial_register: string | null;
  country_code: string | null;
  /* branch_tax_identity = org_branch_tax_identities; restaurant_profile = fallback of non-franchise branches */
  source: 'branch_tax_identity' | 'restaurant_profile' | 'missing';
}

interface IdentityRow {
  legal_name: string;
  tax_registration_no: string;
  commercial_registration_no: string | null;
  country_code: string;
}

interface ProfileRow {
  name: string;
  legal_name: string | null;
  tax_number: string | null;
}

export async function findBranchLegalIdentity(
  db: Db,
  branchId: string,
  onDate?: string,
): Promise<BranchLegalIdentity> {
  const day = onDate ?? (await restaurantToday(db));
  const branch = await db('branches')
    .withSchema(APP)
    .select<{ contract_type: string }[]>('contract_type')
    .where({ id: branchId })
    .first();
  const contractType = branch?.contract_type ?? 'company_owned';
  const identity = await db('org_branch_tax_identities')
    .withSchema(APP)
    .select<IdentityRow[]>(
      'legal_name',
      'tax_registration_no',
      'commercial_registration_no',
      'country_code',
    )
    .where({ branch_id: branchId })
    .where('valid_from', '<=', day)
    .where((inner) => {
      void inner.whereNull('valid_to').orWhere('valid_to', '>=', day);
    })
    .first();

  if (identity) {
    return {
      branch_id: branchId,
      contract_type: contractType,
      legal_name: identity.legal_name,
      tax_number: identity.tax_registration_no,
      commercial_register: identity.commercial_registration_no,
      country_code: identity.country_code,
      source: 'branch_tax_identity',
    };
  }

  /* a franchisee never borrows the head office's identity */
  if (contractType === 'franchise') {
    return {
      branch_id: branchId,
      contract_type: contractType,
      legal_name: null,
      tax_number: null,
      commercial_register: null,
      country_code: null,
      source: 'missing',
    };
  }

  const profile = await db('restaurant_profile')
    .withSchema(APP)
    .select<ProfileRow[]>('name', 'legal_name', 'tax_number')
    .first();

  return {
    branch_id: branchId,
    contract_type: contractType,
    legal_name: profile?.legal_name ?? profile?.name ?? null,
    tax_number: profile?.tax_number ?? null,
    commercial_register: null,
    country_code: null,
    source: 'restaurant_profile',
  };
}

/*
 * BR-ORG-20: a franchise branch without an active tax identity on the
 * document date may not issue an invoice / credit note / e-invoice.
 * Returns the identity so that the caller can use it.
 */
export async function assertBranchCanIssue(
  db: Db,
  branchId: string,
  onDate?: string,
): Promise<BranchLegalIdentity> {
  const identity = await findBranchLegalIdentity(db, branchId, onDate);

  if (identity.source === 'missing') {
    throw new UnprocessableEntityException({
      code: 'TAX_IDENTITY_REQUIRED',
      message:
        'This franchise branch has no active tax identity on the document date. Enter its legal name and tax number first.',
      branch_id: branchId,
      contract_type: identity.contract_type,
      date: onDate ?? null,
    });
  }

  return identity;
}
