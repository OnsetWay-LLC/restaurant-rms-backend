import Decimal from 'decimal.js';

import { backoffSeconds, maxAttemptsOf } from '../../common/ein-retry';
import {
  engineLineToNeutral,
  serviceChargeLines,
} from '../../documents/engine-lines';
import type { NeutralInvoice, NeutralLine } from '../adapter.types';

import { calcJoInvoice, calcJoLine, formatAmount } from './jo-calc';
import {
  buildJordanDocument,
  jordanTypeCode,
  parseJoConfig,
  validateJoInvoice,
} from './jo-document';
import {
  interpretJordanResponse,
  MockJofotaraClient,
} from './jofotara.adapter';
import { escapeXml } from './jo-xml';

const CONFIG = {
  taxpayer_type: 'general_sales',
  invoice_scope: 'local',
  activity_number: '9932895',
};

function line(partial: Partial<NeutralLine> = {}): NeutralLine {
  return {
    line_no: 1,
    name: 'Biscuit',
    quantity: '33',
    unit_code: 'PCE',
    unit_price: '2',
    discount_amount: '2',
    tax_category: 'standard',
    tax_rate: '7',
    special_tax_amount: '0',
    source_net_amount: '64',
    source_tax_amount: '4.48',
    is_service_charge: false,
    ...partial,
  };
}

function invoice(partial: Partial<NeutralInvoice> = {}): NeutralInvoice {
  return {
    document_kind: 'invoice',
    source_type: 'pos_invoice',
    source_id: '11111111-1111-4111-8111-111111111111',
    branch_id: '22222222-2222-4222-8222-222222222222',
    branch_code: 'BR1',
    branch_name: 'Main',
    local_number: 'EIN00090',
    uuid: '0043e15e-740b-4e1b-889d-8504afdb1d1d',
    icv: 1,
    issue_date: '2022-09-27',
    issue_datetime: '2022-09-27T10:00:00.000Z',
    currency_code: 'JOD',
    payment_method: 'cash',
    seller: {
      legal_name: 'BBBBBB',
      tax_number: '8004854',
      identification: null,
      address: null,
      phone: null,
      email: null,
    },
    buyer: null,
    lines: [line()],
    notes: null,
    reference: null,
    source_totals: { net: '64', tax: '4.48', total: '68.48' },
    ...partial,
  };
}

describe('JoFotara calculation (appendix)', () => {
  it('matches the official general tax invoice sample', () => {
    const l = calcJoLine({
      quantity: '33',
      unit_price: '2',
      discount: '2',
      percent: '7',
      category: 'S',
      special_tax: '0',
      taxed: true,
    });
    const totals = calcJoInvoice([l]);

    expect(l.line_extension.toFixed(2)).toBe('64.00');
    expect(l.tax_amount.toFixed(2)).toBe('4.48');
    expect(l.rounding_amount.toFixed(2)).toBe('68.48');
    expect(totals.tax_exclusive.toFixed(2)).toBe('66.00');
    expect(totals.allowance_total.toFixed(2)).toBe('2.00');
    expect(totals.tax_inclusive.toFixed(2)).toBe('68.48');
    expect(totals.payable.toFixed(2)).toBe('68.48');
  });

  it('adds the special tax to the base of the general tax (guide page 67)', () => {
    const l = calcJoLine({
      quantity: '10',
      unit_price: '50',
      discount: '5',
      percent: '10',
      category: 'S',
      special_tax: '10',
      taxed: true,
    });

    expect(l.line_extension.toFixed(2)).toBe('495.00');
    expect(l.tax_amount.toFixed(3)).toBe('50.500');
    expect(l.rounding_amount.toFixed(3)).toBe('555.500');
  });

  it('rounds to 9 digits and formats without exponent', () => {
    expect(formatAmount('64')).toBe('64.00');
    expect(formatAmount('4.480')).toBe('4.48');
    expect(formatAmount('0.1234567891')).toBe('0.123456789');
    expect(formatAmount(new Decimal('0.0000001'))).toBe('0.0000001');
  });

  it('groups the tax by category and percent for credit notes', () => {
    const a = calcJoLine({
      quantity: 1,
      unit_price: 100,
      discount: 0,
      percent: 16,
      category: 'S',
      special_tax: 0,
      taxed: true,
    });
    const b = calcJoLine({
      quantity: 1,
      unit_price: 50,
      discount: 0,
      percent: 16,
      category: 'S',
      special_tax: 0,
      taxed: true,
    });
    const c = calcJoLine({
      quantity: 1,
      unit_price: 10,
      discount: 0,
      percent: 0,
      category: 'Z',
      special_tax: 0,
      taxed: true,
    });
    const totals = calcJoInvoice([a, b, c]);

    expect(totals.groups).toHaveLength(2);
    expect(totals.groups[0].taxable.toFixed(2)).toBe('150.00');
    expect(totals.groups[0].tax.toFixed(2)).toBe('24.00');
  });
});

describe('JoFotara XML', () => {
  it('builds the general tax invoice like the official sample', () => {
    const built = buildJordanDocument(invoice(), CONFIG);
    const xml = built.content;

    expect(xml).toContain('<cbc:ProfileID>reporting:1.0</cbc:ProfileID>');
    expect(xml).toContain('<cbc:ID>EIN00090</cbc:ID>');
    expect(xml).toContain(
      '<cbc:UUID>0043e15e-740b-4e1b-889d-8504afdb1d1d</cbc:UUID>',
    );
    expect(xml).toContain(
      '<cbc:InvoiceTypeCode name="012">388</cbc:InvoiceTypeCode>',
    );
    expect(xml).toContain('<cbc:UUID>1</cbc:UUID>');
    expect(xml).toContain('<cbc:CompanyID>8004854</cbc:CompanyID>');
    expect(xml).toContain('<cbc:ID>9932895</cbc:ID>');
    expect(xml).toContain(
      '<cbc:TaxAmount currencyID="JO">4.48</cbc:TaxAmount>',
    );
    expect(xml).toContain(
      '<cbc:RoundingAmount currencyID="JO">68.48</cbc:RoundingAmount>',
    );
    expect(xml).toContain(
      '<cbc:TaxExclusiveAmount currencyID="JO">66.00</cbc:TaxExclusiveAmount>',
    );
    expect(xml).toContain(
      '<cbc:PayableAmount currencyID="JO">68.48</cbc:PayableAmount>',
    );
    expect(xml).toContain('<cbc:Percent>7.00</cbc:Percent>');
    expect(xml).toContain(
      '<cbc:InvoicedQuantity unitCode="PCE">33.00</cbc:InvoicedQuantity>',
    );
    expect(xml).not.toContain('BillingReference');
    expect(built.totals.total).toBe('68.48');
  });

  it('builds a credit note with the original invoice and the reason', () => {
    const built = buildJordanDocument(
      invoice({
        document_kind: 'credit_note',
        local_number: 'RF-1',
        icv: 2,
        reference: {
          local_number: 'EIN00090',
          uuid: '0043e15e-740b-4e1b-889d-8504afdb1d1d',
          issue_date: '2022-09-27',
          total_amount: '68.48',
          reason: 'Damaged & returned',
        },
      }),
      CONFIG,
    );
    const xml = built.content;

    expect(xml).toContain(
      '<cbc:InvoiceTypeCode name="012">381</cbc:InvoiceTypeCode>',
    );
    expect(xml).toContain('<cac:BillingReference>');
    expect(xml).toContain(
      '<cbc:DocumentDescription>68.48</cbc:DocumentDescription>',
    );
    expect(xml).toContain(
      '<cbc:InstructionNote>Damaged &amp; returned</cbc:InstructionNote>',
    );
    expect(xml).toContain(
      '<cbc:PaymentMeansCode listID="UN/ECE 4461">10</cbc:PaymentMeansCode>',
    );
    expect(xml).toContain(
      '<cbc:PrepaidAmount currencyID="JO">0</cbc:PrepaidAmount>',
    );
    expect(xml).toContain(
      '<cbc:TaxableAmount currencyID="JO">64.00</cbc:TaxableAmount>',
    );
  });

  it('builds an income invoice without any tax element', () => {
    const built = buildJordanDocument(
      invoice({
        lines: [
          line({
            tax_category: 'zero_rated',
            tax_rate: '0',
            discount_amount: '2',
          }),
        ],
      }),
      { ...CONFIG, taxpayer_type: 'income' },
    );

    expect(built.content).toContain('name="011"');
    expect(built.content).not.toContain('TaxTotal');
    expect(built.content).toContain(
      '<cbc:PayableAmount currencyID="JO">64.00</cbc:PayableAmount>',
    );
  });

  it('escapes XML characters and drops forbidden ones', () => {
    expect(escapeXml('A & B <"x">')).toBe('A &amp; B &lt;&quot;x&quot;&gt;');
    expect(escapeXml('a\u0001b')).toBe('ab');
    expect(escapeXml('مرحبا')).toBe('مرحبا');
  });

  it('uses the document type code: scope, payment, taxpayer', () => {
    const cfg = parseJoConfig(CONFIG);

    expect(jordanTypeCode(cfg, 'cash')).toBe('012');
    expect(jordanTypeCode(cfg, 'credit')).toBe('022');
    expect(
      jordanTypeCode(
        parseJoConfig({
          ...CONFIG,
          taxpayer_type: 'special_sales',
          invoice_scope: 'export',
        }),
        'credit',
      ),
    ).toBe('123');
    expect(
      jordanTypeCode(
        parseJoConfig({ ...CONFIG, taxpayer_type: 'income' }),
        'cash',
      ),
    ).toBe('011');
  });
});

describe('JoFotara validation', () => {
  it('needs the buyer name for a receivable invoice', () => {
    const errors = validateJoInvoice(
      invoice({ payment_method: 'credit' }),
      parseJoConfig(CONFIG),
      '8004854',
      'BBBBBB',
    );

    expect(errors.map((e) => e.code)).toContain('JO_BUYER_NAME');
  });

  it('refuses a tax percent that is not in the list', () => {
    const errors = validateJoInvoice(
      invoice({ lines: [line({ tax_rate: '12' })] }),
      parseJoConfig(CONFIG),
      '8004854',
      'BBBBBB',
    );

    expect(errors.map((e) => e.code)).toContain('JO_TAX_PERCENT');
  });

  it('throws EIN_VALIDATION_FAILED when the activity number is missing', () => {
    expect(() =>
      buildJordanDocument(invoice(), { taxpayer_type: 'general_sales' }),
    ).toThrow();
  });
});

describe('JoFotara response', () => {
  it('accepts a PASS answer and keeps the QR', () => {
    const result = interpretJordanResponse(
      200,
      JSON.stringify({
        EINV_RESULTS: { status: 'PASS', ERRORS: [], WARNINGS: [], INFO: [] },
        EINV_QR: 'QRDATA',
        EINV_NUM: 'N-1',
      }),
    );

    expect(result.outcome).toBe('accepted');
    expect(result.qr_payload).toBe('QRDATA');
    expect(result.authority_reference).toBe('N-1');
  });

  it('rejects with the error list', () => {
    const result = interpretJordanResponse(
      400,
      JSON.stringify({
        EINV_RESULTS: {
          status: 'ERROR',
          ERRORS: [
            {
              EINV_CATEGORY: 'tax',
              EINV_CODE: 'X1',
              EINV_MESSAGE: 'bad total',
            },
          ],
        },
      }),
    );

    expect(result.outcome).toBe('rejected');
    expect(result.messages[0].code).toBe('X1');
  });

  it('treats auth problems and server errors as retryable', () => {
    expect(interpretJordanResponse(401, '{}').outcome).toBe('transient_error');
    expect(interpretJordanResponse(503, 'down').outcome).toBe(
      'transient_error',
    );
    expect(interpretJordanResponse(429, '{}').outcome).toBe('transient_error');
  });

  it('answers like JoFotara in test mode', async () => {
    const xml =
      '<Invoice><cbc:UUID>abcdef12-0000-4000-8000-000000000000</cbc:UUID></Invoice>';
    const response = await new MockJofotaraClient(false).request({
      method: 'POST',
      url: 'x',
      headers: {},
      body: JSON.stringify({ invoice: Buffer.from(xml).toString('base64') }),
      timeout_ms: 1000,
    });
    const parsed = interpretJordanResponse(response.status, response.body);

    expect(parsed.outcome).toBe('accepted');
    expect(parsed.authority_reference).toBe('MOCK-ABCDEF12');

    const rejected = await new MockJofotaraClient(true).request({
      method: 'POST',
      url: 'x',
      headers: {},
      body: JSON.stringify({ invoice: Buffer.from(xml).toString('base64') }),
      timeout_ms: 1000,
    });

    expect(
      interpretJordanResponse(rejected.status, rejected.body).outcome,
    ).toBe('rejected');
  });
});

describe('sale to neutral lines', () => {
  it('splits the service charge and its tax from the item', () => {
    const result = engineLineToNeutral(
      {
        name: 'Burger',
        quantity: '2',
        unit_price: '10',
        discount_amount: '0',
        gross_amount: '20',
        net_amount: '20',
        exempted_tax_amount: '0',
        tax_treatment: 'standard',
        rate: '16',
      },
      { quantity: '2', net: '20', tax: '3.52', service_charge: '2' },
      'PCE',
    );

    expect(result.line.tax_category).toBe('standard');
    expect(result.line.unit_price).toBe('10.000000000');
    expect(result.line.source_tax_amount).toBe('3.2000');
    expect(result.service?.tax.toFixed(4)).toBe('0.3200');

    const lines = serviceChargeLines(
      result.service ? [result.service] : [],
      'Service charge',
      2,
      'PCE',
    );

    expect(lines).toHaveLength(1);
    expect(lines[0].unit_price).toBe('2.000000000');
    expect(lines[0].tax_rate).toBe('16.0000');
  });

  it('converts a tax inclusive discount to net', () => {
    const result = engineLineToNeutral(
      {
        name: 'Soup',
        quantity: '1',
        unit_price: '11.6',
        discount_amount: '1.16',
        gross_amount: '10.44',
        net_amount: '9',
        exempted_tax_amount: '0',
        tax_treatment: 'standard',
        rate: '16',
      },
      { quantity: '1', net: '9', tax: '1.44', service_charge: '0' },
      'PCE',
    );

    expect(result.line.discount_amount).toBe('1.000000000');
    expect(result.line.unit_price).toBe('10.000000000');
    expect(result.service).toBeNull();
  });

  it('marks an exempted sale as exempt', () => {
    const result = engineLineToNeutral(
      {
        name: 'Tea',
        quantity: '1',
        unit_price: '5',
        discount_amount: '0',
        gross_amount: '5',
        net_amount: '5',
        exempted_tax_amount: '0.8',
        tax_treatment: 'standard',
        rate: '16',
      },
      { quantity: '1', net: '5', tax: '0', service_charge: '0' },
      'PCE',
    );

    expect(result.line.tax_category).toBe('exempt');
    expect(result.line.tax_rate).toBe('0');
  });
});

describe('retry policy', () => {
  it('backs off exponentially from 30 s up to 30 min (BR-EIV-05)', () => {
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(60);
    expect(backoffSeconds(3)).toBe(120);
    expect(backoffSeconds(30)).toBe(1800);
  });

  it('honours a custom policy', () => {
    expect(backoffSeconds(1, { base_seconds: 10, max_seconds: 50 })).toBe(10);
    expect(backoffSeconds(4, { base_seconds: 10, max_seconds: 50 })).toBe(50);
  });

  it('reads max_attempts from the config', () => {
    expect(maxAttemptsOf({})).toBe(8);
    expect(maxAttemptsOf({ max_attempts: 3 })).toBe(3);
    expect(maxAttemptsOf({ max_attempts: 999 })).toBe(50);
  });
});
