import { randomUUID } from 'crypto';

import type { NeutralInvoice } from '../adapter.types';

import { buildSaInvoice } from './sa-document';
import type { SaIdentity, SaMode, SaTypeCode } from './sa-document';
import type { SaConfig, SaInvoiceTypeMask } from './sa-config';

/*
 * The documents of the mandatory compliance check: before ZATCA issues the
 * production CSID the unit must submit a signed sample of every document type
 * it declared in the CSR (title 1000 = standard, 0100 = simplified, 1100 =
 * both): invoice, credit note and debit note of each. They are real, signed
 * documents on their own ICV / PIH chain (the compliance chain), built with the
 * same code as production documents. Pure apart from randomUUID.
 */

export interface ComplianceSample {
  label: string;
  mode: SaMode;
  type_code: SaTypeCode;
  xml: string;
  hash: string;
  uuid: string;
  icv: number;
}

interface SamplePlan {
  label: string;
  mode: SaMode;
  type_code: SaTypeCode;
}

export function samplePlan(mask: SaInvoiceTypeMask): SamplePlan[] {
  const standard: SamplePlan[] = [
    { label: 'standard invoice', mode: 'standard', type_code: '388' },
    { label: 'standard credit note', mode: 'standard', type_code: '381' },
    { label: 'standard debit note', mode: 'standard', type_code: '383' },
  ];
  const simplified: SamplePlan[] = [
    { label: 'simplified invoice', mode: 'simplified', type_code: '388' },
    { label: 'simplified credit note', mode: 'simplified', type_code: '381' },
    { label: 'simplified debit note', mode: 'simplified', type_code: '383' },
  ];

  if (mask === '1000') return standard;
  if (mask === '0100') return simplified;

  return [...standard, ...simplified];
}

function sampleInvoice(
  plan: SamplePlan,
  cfg: SaConfig,
  icv: number,
  uuid: string,
  now: Date,
): NeutralInvoice {
  const isNote = plan.type_code !== '388';

  return {
    document_kind: plan.type_code === '381' ? 'credit_note' : 'invoice',
    source_type: 'pos_invoice',
    source_id: uuid,
    branch_id: uuid,
    branch_code: 'COMPLIANCE',
    branch_name: 'Compliance check',
    local_number: `CMP-${String(icv).padStart(5, '0')}`,
    uuid,
    icv,
    issue_date: now.toISOString().slice(0, 10),
    issue_datetime: now.toISOString(),
    currency_code: 'SAR',
    payment_method: 'cash',
    seller: {
      legal_name: cfg.seller_name,
      tax_number: cfg.seller_vat_number,
      identification: null,
      address: null,
      phone: null,
      email: null,
    },
    buyer:
      plan.mode === 'standard'
        ? {
            legal_name: 'Compliance Check Customer',
            tax_number: '399999999800003',
            identification: null,
            address: {
              line1: 'Test Street',
              city: 'Riyadh',
              region_code: null,
              postal_code: '12345',
              country_code: 'SA',
              building_number: '1234',
              district: 'Test District',
            },
            phone: null,
            email: null,
          }
        : null,
    lines: [
      {
        line_no: 1,
        name: 'Compliance test meal',
        quantity: '2',
        unit_code: 'PCE',
        unit_price: '50.00',
        discount_amount: '0',
        tax_category: 'standard',
        tax_rate: '15',
        special_tax_amount: '0',
        source_net_amount: '100.00',
        source_tax_amount: '15.00',
        is_service_charge: false,
      },
      {
        line_no: 2,
        name: 'Compliance test drink',
        quantity: '3',
        unit_code: 'PCE',
        unit_price: '10.00',
        discount_amount: '5.00',
        tax_category: 'standard',
        tax_rate: '15',
        special_tax_amount: '0',
        source_net_amount: '25.00',
        source_tax_amount: '3.75',
        is_service_charge: false,
      },
    ],
    notes: null,
    reference: isNote
      ? {
          local_number: 'CMP-00000',
          uuid: randomUUID(),
          issue_date: null,
          total_amount: '143.75',
          reason: 'Compliance check',
        }
      : null,
    source_totals: { net: '125.00', tax: '18.75', total: '143.75' },
  };
}

/*
 * Builds the signed samples in chain order, starting after (icv, pih).
 * Returns them together with the new chain state.
 */
export function buildComplianceSamples(
  cfg: SaConfig,
  identity: SaIdentity,
  start: { icv: number; pih: string },
  now: Date = new Date(),
): { samples: ComplianceSample[]; icv: number; pih: string } {
  const samples: ComplianceSample[] = [];
  let icv = start.icv;
  let pih = start.pih;

  for (const plan of samplePlan(cfg.invoice_type_mask)) {
    icv += 1;

    const uuid = randomUUID();
    const input = sampleInvoice(plan, cfg, icv, uuid, now);
    const built = buildSaInvoice(input, cfg, identity, {
      previous_hash: pih,
      mode: plan.mode,
      type_code: plan.type_code,
      signing_time: now,
    });

    samples.push({
      label: plan.label,
      mode: plan.mode,
      type_code: plan.type_code,
      xml: built.xml,
      hash: built.hash,
      uuid,
      icv,
    });
    pih = built.hash;
  }

  return { samples, icv, pih };
}
